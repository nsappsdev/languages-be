import { Prisma, TextContentRevision, WordOccurrence } from '@prisma/client';
import { retainedRanges, retainedWordMap, SentenceSpan, splitSentences } from './sentenceSegmentation';
import { sentenceTakes } from './sentenceTakes';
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

// A phrase must keep the same consecutive tokens, including its interior.
// An edited phrase cannot borrow a translation from just its first word.
export function mappedSelection(old: WordOccurrence, end: WordOccurrence | undefined,
  byStart: Map<number, WordOccurrence>, offsets: Map<number, number> | null, oldByOrdinal: Map<number, WordOccurrence>) {
  if (!end) return;
  const move = (pos: number) => byStart.get(offsets ? offsets.get(pos) ?? -1 : pos);
  const first = move(old.charStart), last = move(end.charStart);
  if (!first || !last || first.ordinal > last.ordinal || first.ordinal - last.ordinal !== old.ordinal - end.ordinal) return;
  for (let i = old.ordinal; i <= end.ordinal; i++) {
    const from = oldByOrdinal.get(i);
    const to = from && move(from.charStart);
    const normalize = (s: string) => s.replace(/’/g, "'").toLowerCase();
    if (!to || to.ordinal !== first.ordinal + i - old.ordinal || normalize(from.surfaceText) !== normalize(to.surfaceText)) return;
  }
  return { first, last };
}

type SavedEntry = Prisma.TextVocabularyEntryGetPayload<{ include: { translations: true; wordClips: true } }>;
type Bounds = { startSample: number; endSample: number };

/** Preserve the original recording bytes. Retiming affects the narration
 * handoff only. A previously saved cut is no longer a cut of a changed take. */
export async function copyVocabularyEntry(tx: Prisma.TransactionClient, entry: SavedEntry,
  first: WordOccurrence, last: WordOccurrence, narrationId: string | null,
  sourceAssetId?: string | null, bounds?: Bounds, sameCut = false): Promise<Prisma.WordClipCreateManyInput | undefined> {
  const { textId } = entry;
  const alignmentId = first.alignmentId;
  const saved = await tx.textVocabularyEntry.create({ data: {
    textId, alignmentId, occurrenceId: first.id, originId: entry.originId ?? entry.id,
    endOccurrenceId: first.id === last.id ? null : last.id, selected: entry.selected, recordingId: entry.recordingId,
    translations: { create: entry.translations.map(t => ({ languageCode: t.languageCode, translation: t.translation, usageExample: t.usageExample })) },
  } });
  const clip = entry.wordClips[0];
  if (!clip) return;
  if (clip.textId !== textId || clip.alignmentId !== entry.alignmentId || clip.occurrenceId !== entry.occurrenceId)
    throw new ReaderReleaseError(422, 'Check the saved recording for “' + first.surfaceText + '” before editing.');
  let edit = clip.edit as Prisma.JsonObject | null;
  if (bounds && sourceAssetId) {
    await tx.wordOccurrence.update({ where: { id: first.id }, data: { cutStartSample: bounds.startSample, cutEndSample: bounds.endSample } });
    if (edit?.mode === 'speech' && edit.assetId === clip.assetId)
      edit = { ...edit, sourceAssetId, independent: true };
    else if (!sameCut || (edit && edit.sourceAssetId !== sourceAssetId))
      edit = { mode: 'retained', assetId: clip.assetId, sourceAssetId };
  }
  return { textId, narrationId: bounds && narrationId ? narrationId : clip.narrationId,
    alignmentId, occurrenceId: first.id, entryId: saved.id, assetId: clip.assetId,
    startSample: bounds?.startSample ?? clip.startSample, endSample: bounds?.endSample ?? clip.endSample,
    edit: edit ?? Prisma.DbNull };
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
  const takes = sentenceTakes(previous?.contentRevision.text, previous?.sentences as unknown as SentenceSpan[] | undefined,
    revision.text, mapping.sentences, revision.sourceLanguage);
  const sentences = mapping.sentences.map((sentence, index) => {
    const audio = sentenceAudio[index];
    return { ...sentence, id: `sentence-${index}`, take: takes[index], ...(audio && { startSample: audio.startSample, endSample: audio.endSample }) };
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
  if (previous && previous.contentRevision.sourceLanguage.toLowerCase() !== revision.sourceLanguage.toLowerCase() &&
    previous.entries.some(entry => entry.selected))
    throw new ReaderReleaseError(422, 'Remove saved vocabulary explicitly before changing the source language.');
  if (previous && previous.contentRevision.sourceLanguage.toLowerCase() === revision.sourceLanguage.toLowerCase()) {
    const sameRevision = previous.contentRevisionId === revision.id;
    const oldByOrdinal = new Map(previous.occurrences.map(word => [word.ordinal, word]));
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
    const wordMap = sameRevision ? null : retainedWordMap(previous.contentRevision.text, revision.text, revision.sourceLanguage,
      { before: oldSentences, after: sentences }, ranges);
    const skipped: string[] = [];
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
      const original = oldWords.get(entry.occurrenceId);
      const oldLast = oldWords.get(entry.endOccurrenceId ?? entry.occurrenceId);
      const target = original && mappedSelection(original, oldLast, byStart, wordMap, oldByOrdinal);
      if (!target) {
        if (entry.selected) skipped.push(original && oldLast
          ? previous.contentRevision.text.slice(original.charStart, oldLast.charEnd) : entry.id);
        continue;
      }
      const { first, last } = target;
      if (first.sentenceId !== last.sentenceId) {
        if (entry.selected) throw new ReaderReleaseError(422,
          'A sentence break divides a selected learning phrase: “' + revision.text.slice(first.charStart, last.charEnd) + '”. Join those sentences or remove the phrase first.');
        continue;
      }
      const index = mapping.occurrences[first.ordinal].sentenceIndex;
      const audio = sentenceAudio[index];
      const clip = entry.wordClips[0];
      const source = clip && sources.get(clip.narrationId)?.find(s => s.startSample <= clip.startSample && s.endSample >= clip.endSample);
      const sameTake = !!audio?.assetId && source?.assetId === audio.assetId;
      const end = sameTake ? clip.endSample + audio.startSample - source!.startSample : null;
      const bounds = fullTrack?.cuts[first.ordinal] && fullTrack.cuts[last.ordinal]
        ? { startSample: fullTrack.cuts[first.ordinal].startSample, endSample: fullTrack.cuts[last.ordinal].endSample }
        : audio?.assetId ? sentenceClipBounds(audio, mapping.occurrences, first.ordinal, last.ordinal, end) : undefined;
      const copied = await copyVocabularyEntry(tx, entry, first, last, narrationId, fullTrack?.assetId ?? audio?.assetId, bounds,
        sameTake && bounds?.endSample === end && bounds?.startSample === clip.startSample + audio.startSample - source!.startSample);
      if (copied) retainedClips.push(copied);
    }
    if (skipped.length) throw new ReaderReleaseError(422,
      'This edit would remove saved vocabulary: ' + skipped.slice(0, 8).join(', ') +
      (skipped.length > 8 ? ' and ' + (skipped.length - 8) + ' more' : '') +
      '. Keep these words in the text or explicitly remove the selections first.',
      { code: 'VOCABULARY_AT_RISK', affectedWords: skipped });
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
