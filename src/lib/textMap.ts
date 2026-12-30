import { Prisma, TextContentRevision } from '@prisma/client';
import { retainedRanges, SentenceSpan, splitSentences } from './sentenceSegmentation';
import { TextAlignmentResult } from './textOccurrenceAlignment';
import { ReaderReleaseError } from './readerRelease';
import { TIMING_ALGORITHM_VERSION } from './audioTiming';
import type { SentenceRecording } from './sentenceNarration';
import { CutBoundary, sentenceClipBounds } from './wordClipExtraction';

/** Text identities exist before speech. Missing timings never hide selectable words. */
export function mapSourceText(text: string, spans: SentenceSpan[]): TextAlignmentResult {
  const sentences = spans.map((span, index) => ({ ...span, index, occurrenceIds: [] as number[] }));
  let cursor = 0;
  const occurrences = [...text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)].map((match, ordinal) => {
    const charStart = match.index!, charEnd = charStart + match[0].length;
    while (cursor < spans.length && spans[cursor].charEnd <= charStart) cursor++;
    const span = spans[cursor];
    const sentenceIndex = span && charStart >= span.charStart && charEnd <= span.charEnd ? cursor : -1;
    if (sentenceIndex >= 0) sentences[sentenceIndex].occurrenceIds.push(ordinal);
    return { ordinal, charStart, charEnd, sentenceIndex,
      surfaceText: match[0], normalizedText: match[0].replace(/['’]/g, '').toLowerCase(),
      speechStartSample: null, speechEndSample: null, mappingStatus: 'UNMAPPED' as const };
  });
  return { status: 'NEEDS_REVIEW', diagnostics: [], occurrences, sentences };
}

export async function persistTextMap(tx: Prisma.TransactionClient, revision: TextContentRevision,
  mapping: TextAlignmentResult, narrationId: string | null = null,
  sentenceAudio: SentenceRecording[] = [], fullTrack?: { assetId: string; cuts: CutBoundary[] }) {
  const workspace = await tx.textWorkspace.findUniqueOrThrow({ where: { textId: revision.textId } });
  // A late recording for a superseded revision is history only. Never map
  // the active draft's vocabulary or explanations back into that revision.
  const previous = workspace.currentContentRevisionId === revision.id && workspace.currentAlignmentId ? await tx.textAlignment.findUnique({
    where: { id: workspace.currentAlignmentId }, include: {
      contentRevision: { select: { text: true, sourceLanguage: true, sentenceExplanations: true } },
      occurrences: true, entries: { where: { archivedAt: null }, include: {
        translations: true, wordClips: { where: { extractionVersion: 1 } },
      } } },
  }) : null;
  const sentences = mapping.sentences.map((sentence, index) => {
    const audio = sentenceAudio[index];
    return { ...sentence, id: `sentence-${index}`, ...(audio && { startSample: audio.startSample, endSample: audio.endSample }) };
  });
  const alignment = await tx.textAlignment.create({ data: {
    textId: revision.textId, contentRevisionId: revision.id, narrationId, algorithmVersion: narrationId ? TIMING_ALGORITHM_VERSION : 2,
    status: mapping.status, sentences: sentences as unknown as Prisma.InputJsonValue,
    diagnostics: mapping.diagnostics as unknown as Prisma.InputJsonValue,
  } });
  await tx.wordOccurrence.createMany({ data: mapping.occurrences.map(word => ({
    alignmentId: alignment.id, ordinal: word.ordinal, sentenceId: sentences[word.sentenceIndex]?.id ?? 'unassigned',
    charStart: word.charStart, charEnd: word.charEnd, surfaceText: word.surfaceText, normalizedText: word.normalizedText,
    speechStartSample: word.speechStartSample, speechEndSample: word.speechEndSample, mappingStatus: word.mappingStatus,
  })) });
  if (previous && previous.contentRevision.sourceLanguage === revision.sourceLanguage) {
    const sameRevision = previous.contentRevisionId === revision.id;
    const oldWords = new Map(previous.occurrences.map(word => [word.id, word]));
    const protectedSpans = previous.entries.flatMap(entry => {
      const start = oldWords.get(entry.occurrenceId);
      const end = oldWords.get(entry.endOccurrenceId ?? entry.occurrenceId);
      return start && end ? [{ charStart: start.charStart, charEnd: end.charEnd }] : [];
    });
    const oldSentences = previous.sentences as unknown as SentenceSpan[];
    const ranges = sameRevision ? [] : retainedRanges(previous.contentRevision.text, revision.text, revision.sourceLanguage,
      [...protectedSpans, ...previous.contentRevision.sentenceExplanations], { before: oldSentences, after: sentences });
    if (!ranges && (previous.entries.length || previous.contentRevision.sentenceExplanations.length))
      throw new ReaderReleaseError(422, 'Too many changes to safely match vocabulary and explanations. Save smaller edits.');
    // Never attach a translation to a different occurrence just because it has the same spelling.
    const shiftFor = (start: number, end: number) => sameRevision ? 0
      : ranges?.find(run => run.start <= start && end <= run.end)?.shift;
    if (!sameRevision && previous.contentRevision.sentenceExplanations.length) {
      const notes = previous.contentRevision.sentenceExplanations.flatMap(note => {
        const shift = shiftFor(note.charStart, note.charEnd);
        if (shift === undefined) return [];
        const charStart = note.charStart + shift, charEnd = note.charEnd + shift;
        if (!sentences.some(s => s.charStart === charStart && s.charEnd === charEnd)) return [];
        return [{ contentRevisionId: revision.id, charStart, charEnd,
          explanation: note.explanation, showToLearners: note.showToLearners }];
      });
      if (notes.length) await tx.sentenceExplanation.createMany({ data: notes });
    }
    const words = await tx.wordOccurrence.findMany({ where: { alignmentId: alignment.id } });
    const byStart = new Map(words.map(word => [word.charStart, word]));
    const byEnd = new Map(words.map(word => [word.charEnd, word]));
    const sourceIds = new Set(previous.entries.flatMap(entry => entry.wordClips.map(clip => clip.narrationId)));
    const sources = new Map<string, SentenceRecording[]>();
    if (sourceIds.size) {
      const narrations = await tx.textNarration.findMany({ where: { textId: revision.textId, id: { in: [...sourceIds] } },
        select: { id: true, requestSettings: true } });
      for (const source of narrations) {
        const settings = source.requestSettings as { generationMode?: string; sentences?: SentenceRecording[] };
        if (settings?.generationMode === 'sentence-assets' && settings.sentences) sources.set(source.id, settings.sentences);
      }
    }
    const retainedClips: Prisma.WordClipCreateManyInput[] = [];
    for (const entry of previous.entries) {
      const start = oldWords.get(entry.occurrenceId)?.charStart;
      const end = oldWords.get(entry.endOccurrenceId ?? entry.occurrenceId)?.charEnd;
      if (start === undefined || end === undefined) continue;
      const shift = shiftFor(start, end);
      if (shift === undefined) continue;
      const first = byStart.get(start + shift);
      const last = byEnd.get(end + shift);
      if (!first || !last) continue;
      if (first.sentenceId !== last.sentenceId) {
        if (entry.selected) throw new ReaderReleaseError(422, 'A sentence break divides a selected learning phrase. Join those sentences or remove the phrase first.');
        continue;
      }
      const saved = await tx.textVocabularyEntry.create({ data: {
        textId: revision.textId, alignmentId: alignment.id, occurrenceId: first.id,
        endOccurrenceId: first.id === last.id ? null : last.id, selected: entry.selected, recordingId: entry.recordingId,
        translations: { create: entry.translations.map(t => ({ languageCode: t.languageCode, translation: t.translation, usageExample: t.usageExample })) },
      } });
      const clip = entry.wordClips[0];
      if (!clip || clip.textId !== revision.textId || clip.alignmentId !== previous.id || clip.occurrenceId !== entry.occurrenceId) continue;
      const index = mapping.occurrences[first.ordinal].sentenceIndex;
      const sentence = sentences[index];
      // A separate pronunciation belongs to the retained word range, even
      // after changing its surrounding sentence. Only the timeline is rebased.
      const edit = clip.edit as Prisma.JsonObject | null;
      if (edit?.mode === 'speech' && edit.independent === true && edit.assetId === clip.assetId) {
        const audio = sentenceAudio[index];
        const bounds = fullTrack?.cuts[first.ordinal] && fullTrack.cuts[last.ordinal]
          ? { startSample: fullTrack.cuts[first.ordinal].startSample, endSample: fullTrack.cuts[last.ordinal].endSample }
          : audio?.assetId && sentenceClipBounds(audio, mapping.occurrences, first.ordinal, last.ordinal, null);
        if (bounds) {
          await tx.wordOccurrence.update({ where: { id: first.id }, data: { cutStartSample: bounds.startSample, cutEndSample: bounds.endSample } });
        }
        retainedClips.push({ textId: revision.textId, narrationId: narrationId ?? clip.narrationId,
          alignmentId: alignment.id, occurrenceId: first.id, entryId: saved.id, assetId: clip.assetId,
          startSample: bounds ? bounds.startSample : clip.startSample, endSample: bounds ? bounds.endSample : clip.endSample,
          edit: bounds ? { ...edit, sourceAssetId: fullTrack?.assetId ?? audio.assetId! } : edit });
        continue;
      }
      const old = oldSentences.find(s => s.charStart <= start && end <= s.charEnd);
      if (!old || !sentence || old.text !== sentence.text || old.charStart + shift !== sentence.charStart) continue;
      const source = sources.get(clip.narrationId)?.find(s => s.startSample <= clip.startSample && s.endSample >= clip.endSample);
      if (!source?.assetId || source.text !== sentence.text) continue;

      // Text-only saves have no timeline yet. Keep the original recording
      // and coordinates until we can verify the take and rebase the cut.
      let { startSample, endSample } = clip;
      if (narrationId) {
        const audio = sentenceAudio[index];
        if (audio?.assetId !== source.assetId) continue;
        const offset = audio.startSample - source.startSample;
        startSample += offset;
        endSample += offset;
        const bounds = sentenceClipBounds(audio, mapping.occurrences, first.ordinal, last.ordinal, endSample);
        if (!bounds || bounds.startSample !== startSample || bounds.endSample !== endSample) continue;
        await tx.wordOccurrence.update({ where: { id: first.id }, data: { cutStartSample: startSample, cutEndSample: endSample } });
      }
      retainedClips.push({ textId: revision.textId, narrationId: narrationId ?? clip.narrationId,
        alignmentId: alignment.id, occurrenceId: first.id, entryId: saved.id, assetId: clip.assetId, startSample, endSample,
        edit: clip.edit ?? Prisma.DbNull });
    }
    if (retainedClips.length) await tx.wordClip.createMany({ data: retainedClips });
  }
  await tx.textWorkspace.updateMany({ where: { textId: revision.textId, currentContentRevisionId: revision.id }, data: { currentAlignmentId: alignment.id, approvedTextReleaseId: null } });
  return alignment;
}

export async function ensureTextMap(tx: Prisma.TransactionClient, textId: string) {
  const workspace = await tx.textWorkspace.findUniqueOrThrow({ where: { textId } });
  if (!workspace.currentContentRevisionId) return workspace;
  const alignment = workspace.currentAlignmentId ? await tx.textAlignment.findUnique({ where: { id: workspace.currentAlignmentId }, include: { _count: { select: { occurrences: true } } } }) : null;
  if (alignment?.contentRevisionId === workspace.currentContentRevisionId && alignment._count.occurrences) return workspace;
  const revision = await tx.textContentRevision.findUniqueOrThrow({ where: { id: workspace.currentContentRevisionId } });
  const ends = workspace.sentenceEndOffsets as number[] | null;
  await persistTextMap(tx, revision, mapSourceText(revision.text, splitSentences(revision.text, revision.sourceLanguage, ends ?? undefined)));
  return tx.textWorkspace.findUniqueOrThrow({ where: { textId } });
}

export async function saveSentencePlan(tx: Prisma.TransactionClient, revision: TextContentRevision, ends: number[]) {
  let spans: SentenceSpan[];
  try { spans = splitSentences(revision.text, revision.sourceLanguage, ends); }
  catch (error) { throw new ReaderReleaseError(422, (error as Error).message); }
  const workspace = await ensureTextMap(tx, revision.textId);
  const alignment = await tx.textAlignment.findUniqueOrThrow({ where: { id: workspace.currentAlignmentId! }, include: {
    occurrences: true, entries: { where: { selected: true, archivedAt: null } },
  } });
  for (const entry of alignment.entries) {
    const first = alignment.occurrences.find(word => word.id === entry.occurrenceId);
    const last = alignment.occurrences.find(word => word.id === (entry.endOccurrenceId ?? entry.occurrenceId));
    if (first && last && !spans.some(span => first.charStart >= span.charStart && last.charEnd <= span.charEnd))
      throw new ReaderReleaseError(422, 'A sentence break divides a selected learning phrase. Join those sentences or remove the phrase first.');
  }
  const previous = alignment.sentences as unknown as SentenceSpan[];
  const changed = JSON.stringify(previous.map(s => [s.charStart, s.charEnd])) !== JSON.stringify(spans.map(s => [s.charStart, s.charEnd]));
  if (changed) await persistTextMap(tx, revision, mapSourceText(revision.text, spans));
  await tx.textWorkspace.update({ where: { textId: revision.textId }, data: {
    sentenceEndOffsets: ends, ...(changed ? { currentNarrationId: null, approvedTextReleaseId: null, draftVersion: { increment: 1 } } : {}),
  } });
  return spans;
}
