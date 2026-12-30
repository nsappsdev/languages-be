import crypto from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { lockLesson } from './authoringTransaction';
import { inspectReaderDraft, ReaderReleaseError, readerAssetIds } from './readerRelease';
import { computeRequestHash } from './audioJobs';
import { decodeWav, encodeWav } from './pcmWav';
import { extractWordClip } from './wordClipExtraction';
import { readAudioAssetRange, writeAudioAsset } from './audioAssetStorage';
import { ReaderManifest, ReaderText } from '../types/reader';
import { indexPublishedVocabulary } from './vocabularyLibrary';
import { retainedRanges } from './sentenceSegmentation';

type Draft = Awaited<ReturnType<typeof inspectReaderDraft>>;

// Extract the original occurrence from its sentence (or a legacy full recording).
// Files are immutable;
// an interrupted transaction may leave unreferenced files for a later audited cleanup.
export async function extractMissingClips(tx: Prisma.TransactionClient, draft: Draft) {
  if (!draft.readiness.narrationValid || draft.readiness.alignmentStatus !== 'OK' || draft.readiness.selectedMissingTranslationCount || !draft.narration || !draft.alignment) throw new ReaderReleaseError(422, 'Generate sentence audio and resolve its timing before preparing word audio.');
  if (!draft.missingClipOccurrenceIds.length) return;
  const narration = draft.narration;
  const sources = new Map<string, ReturnType<typeof decodeWav>>();
  for (const occurrenceId of draft.missingClipOccurrenceIds) {
    const cut = draft.vocabularyCuts.get(occurrenceId)!;
    const sentence = draft.sentenceOnly ? draft.recordings.find(s => cut.startSample >= s.startSample && cut.endSample <= s.endSample) : undefined;
    const source = draft.sentenceOnly ? draft.assetsById.get(sentence?.assetId ?? '') : narration.asset;
    if (!source) throw new ReaderReleaseError(422, 'The source sentence recording is unavailable.');
    let decoded = sources.get(source.id);
    if (!decoded) {
      const stored = readAudioAssetRange(source.storageKey, 0, source.byteLength);
      if (!stored) throw new ReaderReleaseError(422, 'Source audio is unavailable');
      decoded = decodeWav(stored.buffer);
      if (decoded.frameCount !== source.frameCount || decoded.sampleRate !== source.sampleRate)
        throw new ReaderReleaseError(422, 'Source audio metadata is inconsistent');
      sources.set(source.id, decoded);
    }
    const entry = await tx.textVocabularyEntry.findUniqueOrThrow({ where: { alignmentId_occurrenceId: { alignmentId: draft.alignment.id, occurrenceId } } });
    const offset = sentence?.startSample ?? 0;
    const clip = extractWordClip(decoded, cut.startSample - offset, cut.endSample - offset);
    const written = await writeAudioAsset({ textId: narration.textId, kind: 'WORD_CLIP', bytes: encodeWav(clip) });
    const asset = await tx.audioAsset.create({ data: { textId: narration.textId, kind: 'WORD_CLIP',
      ...written, mimeType: 'audio/wav', sampleRate: clip.sampleRate, channels: clip.channels,
      bitDepth: clip.bitsPerSample, frameCount: clip.frameCount, state: 'READY' } });
    const data = { textId: narration.textId, narrationId: narration.id, alignmentId: draft.alignment.id,
      occurrenceId, entryId: entry.id, assetId: asset.id, startSample: cut.startSample, endSample: cut.endSample };
    await tx.wordClip.upsert({ where: { occurrenceId_extractionVersion: { occurrenceId, extractionVersion: 1 } }, create: data, update: { ...data, edit: Prisma.DbNull } });
    await tx.wordOccurrence.update({ where: { id: occurrenceId }, data: { cutStartSample: cut.startSample, cutEndSample: cut.endSample } });
    if (entry.recordingId) await tx.textVocabularyEntry.update({ where: { id: entry.id }, data: { recordingId: null } });
  }
}

async function carryWordStates(tx: Prisma.TransactionClient, publicationId: string, before: ReaderText, after: ReaderText) {
  if (before.sourceLanguage !== after.sourceLanguage || !before.occurrences.some(o => o.learning)) return;
  // Match the same retained source spans as draft vocabulary, including the full
  // phrase. Neither repeated spellings nor the first word of a phrase identify it.
  const selected = new Map(after.occurrences.filter(o => o.learning).map(o => [o.charStart, o]));
  if (!selected.size) return;
  const ranges = retainedRanges(before.text, after.text, before.sourceLanguage, [],
    { before: before.sentences, after: after.sentences });
  if (!ranges) return;
  const ids = new Map<string, string>();
  for (const word of before.occurrences) {
    if (!word.learning) continue;
    const shift = ranges.find(run => run.start <= word.charStart && word.charEnd <= run.end)?.shift;
    if (shift === undefined) continue;
    const next = selected.get(word.charStart + shift);
    if (next && next.charEnd === word.charEnd + shift && next.text === word.text) ids.set(word.id, next.id);
  }
  if (!ids.size) return;
  // Copy all learners in one statement without loading their data into the
  // publisher. Prior releases stay intact for sessions pinned to older audio.
  await tx.$executeRaw`
    INSERT INTO "ReaderWordState" ("userId", "publicationId", "textReleaseId", "occurrenceId", "status", "clientUpdatedAt", "updatedAt")
    SELECT state."userId", ${publicationId}, ${after.textReleaseId}, ids.value, state.status, state."clientUpdatedAt", NOW()
    FROM "ReaderWordState" state
    JOIN jsonb_each_text(${JSON.stringify(Object.fromEntries(ids))}::jsonb) ids ON ids.key = state."occurrenceId"
    WHERE state."textReleaseId" = ${before.textReleaseId}`;
}

export async function publishLesson(prisma: PrismaClient, lessonId: string, actorId: string) {
  return prisma.$transaction(async tx => {
    await lockLesson(tx, lessonId);
    const lesson = await tx.lesson.findUniqueOrThrow({ where: { id: lessonId }, include: {
      items: { where: { archivedAt: null }, orderBy: { order: 'asc' }, select: { id: true, order: true } },
    } });
    if (!lesson.items.length) throw new ReaderReleaseError(422, 'Add at least one text', { code: 'LESSON_NOT_READY', texts: [] });
    const drafts = await Promise.all(lesson.items.map(item => inspectReaderDraft(tx, item.id)));
    const errors = drafts.flatMap((draft, i) => draft.readiness.canPublish ? [] : [{ textId: lesson.items[i].id, order: lesson.items[i].order, readiness: draft.readiness }]);
    if (errors.length) throw new ReaderReleaseError(422, 'Complete the highlighted texts before publishing', { code: 'LESSON_NOT_READY', texts: errors });
    const previous = lesson.currentPublicationId ? await tx.lessonPublication.findUnique({ where: { id: lesson.currentPublicationId } }) : null;
    const previousTexts = previous && !previous.revokedAt ? (previous.manifest as unknown as ReaderManifest).texts : [];
    const texts: ReaderText[] = [];
    for (const [index, draft] of drafts.entries()) {
      const textId = lesson.items[index].id;
      const current = draft;
      if (!current.snapshot || !current.readiness.readyForPublication)
        throw new ReaderReleaseError(422, 'Text is not ready', { code: 'LESSON_NOT_READY', texts: [{ textId, order: lesson.items[index].order, readiness: current.readiness }] });
      const old = previousTexts.find(t => t.textId === textId);
      // Explanations belong to the publication. Editing one keeps the same audio,
      // text release, word choices and reading position.
      if (old && computeRequestHash({ ...old, textReleaseId: '',
        sentences: old.sentences.map(({ explanation, ...sentence }) => sentence),
      }) === computeRequestHash(current.snapshot)) {
        texts.push({ ...current.snapshot, textReleaseId: old.textReleaseId });
        continue;
      }
      const id = crypto.randomUUID();
      const snapshot = { ...current.snapshot, textReleaseId: id };
      await tx.textRelease.create({ data: { id, textId, contentRevisionId: snapshot.contentRevisionId,
        narrationId: snapshot.narrationId, alignmentId: snapshot.alignmentId, entryIds: current.readiness.eligibleEntryIds,
        readinessSnapshot: current.readiness as unknown as Prisma.InputJsonValue,
        manifestSnapshot: snapshot as unknown as Prisma.InputJsonValue, authorId: actorId } });
      texts.push(snapshot);
    }
    const notes = await tx.sentenceExplanation.findMany({
      where: { contentRevisionId: { in: texts.map(text => text.contentRevisionId) }, showToLearners: true },
      select: { contentRevisionId: true, charStart: true, charEnd: true, explanation: true },
    });
    const bySpan = new Map(notes.map(note => [`${note.contentRevisionId}:${note.charStart}:${note.charEnd}`, note.explanation.trim()]));
    for (const text of texts) {
      for (const sentence of text.sentences) {
        const explanation = bySpan.get(`${text.contentRevisionId}:${sentence.charStart}:${sentence.charEnd}`);
        if (explanation) sentence.explanation = explanation;
      }
    }
    const manifest: ReaderManifest = { schemaVersion: texts.some(text => !('id' in text.narration)) ? 3 : 2, lessonId, title: lesson.title, description: lesson.description, texts };
    // Include the reuse path so existing publications can be indexed without
    // creating new releases or audio files.
    await indexPublishedVocabulary(tx, lessonId, texts);
    if (previous && !previous.revokedAt && computeRequestHash(previous.manifest) === computeRequestHash(manifest))
      return { publicationId: previous.id, replay: true };
    const created = await tx.lessonPublication.create({ data: { lessonId, authorId: actorId,
      manifest: manifest as unknown as Prisma.InputJsonValue, assetIds: [...new Set(texts.flatMap(readerAssetIds))] } });
    for (const text of texts) {
      const old = previousTexts.find(t => t.textId === text.textId);
      if (old && old.textReleaseId !== text.textReleaseId) await carryWordStates(tx, created.id, old, text);
    }
    await tx.lesson.update({ where: { id: lessonId }, data: { currentPublicationId: created.id, publishedAt: new Date() } });
    return { publicationId: created.id, replay: false };
  }, { timeout: 60000, maxWait: 60000 });
}
