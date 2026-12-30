import { AudioJob, Prisma, PrismaClient } from '@prisma/client';
import { config } from '../config';
import { readAudioAssetRange, writeAudioAsset } from './audioAssetStorage';
import { completeJob, createOrReplayJob } from './audioJobs';
import { lockText } from './authoringTransaction';
import { ELEVEN_LABS_MODEL, generateNarration } from './elevenLabsNarration';
import { decodeWav, DecodedWav, encodeWav } from './pcmWav';
import { inspectReaderDraft, ReaderReleaseError, validReaderAsset } from './readerRelease';
import { resolveVocabularyRange } from './vocabularyRanges';
import { extractWordClip } from './wordClipExtraction';
import { vocabularyAudioSettings } from './vocabularyAudioSettings';

type Db = Prisma.TransactionClient;
type Bounds = { startSample: number; endSample: number };
type SaveInput = { expectedDraftVersion: number } & ((Bounds & { mode: 'trim' }) | { mode: 'speech'; jobId: string });
export type WordPreview = {
  source: 'word-preview'; entryId: string; draftVersion: number; alignmentId: string;
  sourceAssetId: string; voiceId: string; pronunciation: string; independent?: boolean;
};

export function wordContext(draft: Awaited<ReturnType<typeof inspectReaderDraft>>, entryId: string, version?: number) {
  const { workspace, alignment, narration, revision, readiness } = draft;
  if (version !== undefined && version !== workspace.draftVersion)
    throw new ReaderReleaseError(409, 'The draft changed. Reopen the word to load its current audio.');
  if (!revision || !alignment || !narration || !readiness.narrationValid || readiness.alignmentStatus !== 'OK')
    throw new ReaderReleaseError(422, 'Prepare the sentence audio and timings before editing this clip.');
  const entry = draft.entries.find(item => item.id === entryId && item.selected);
  if (!entry) throw new ReaderReleaseError(404, 'This selection is no longer in the draft.');
  const { first, last } = resolveVocabularyRange(alignment.occurrences, entry);
  const cut = draft.vocabularyCuts.get(first.id);
  const sentence = draft.recordings.find(s => s.charStart <= first.charStart && s.charEnd >= last.charEnd);
  const source = draft.sentenceOnly ? draft.assetsById.get(sentence?.assetId ?? '') : narration.asset;
  if (!source?.sampleRate || !source.frameCount || !cut) throw new ReaderReleaseError(422, 'This word has no usable recording.');
  const offset = sentence?.startSample ?? 0;
  const original = { startSample: cut.startSample - offset, endSample: cut.endSample - offset };
  const clip = draft.clips.get(entry.id);
  const voiceId = narration.voiceId;
  const speechUnavailable = !voiceId || narration.provider !== 'elevenlabs' || narration.model !== ELEVEN_LABS_MODEL
    ? 'This recording has no compatible ElevenLabs voice. Adjust the cut to keep the original voice.'
    : !config.elevenLabs.apiKey ? 'ElevenLabs is not configured on this server.' : null;
  const words = alignment.occurrences.filter(w => w.sentenceId === first.sentenceId);
  const min = sentence ? 0 : draft.cuts.get(words[0].ordinal)!.startSample;
  const max = sentence ? source.frameCount : draft.cuts.get(words.at(-1)!.ordinal)!.endSample;
  return { entry, cut, source, voiceId, info: {
    draftVersion: workspace.draftVersion, sourceAssetId: source.id, sampleRate: source.sampleRate, min, max,
    minimumLength: Math.min(Math.round(source.sampleRate * 0.04), original.endSample - original.startSample),
    original, edit: clip?.edit ?? null, savedAssetId: clip?.asset.id ?? null, speechUnavailable,
    voiceId: speechUnavailable ? null : voiceId, word: revision.text.slice(first.charStart, last.charEnd),
  }, narrationId: narration.id };
}

export async function wordAudioInfo(db: Db, textId: string, entryId: string) {
  const { info } = wordContext(await inspectReaderDraft(db, textId), entryId);
  const { selectedVoiceId } = await vocabularyAudioSettings(db);
  return { ...info, narrationVoiceId: info.voiceId, voiceId: info.voiceId && (selectedVoiceId ?? info.voiceId) };
}

export async function requestWordPreview(db: PrismaClient, textId: string, entryId: string, actorId: string,
  idempotencyKey: string, version: number, pronunciation: string, requestedVoiceId?: string) {
  return db.$transaction(async tx => {
    await lockText(tx, textId);
    const { entry, info } = wordContext(await inspectReaderDraft(tx, textId), entryId, version);
    const { mode, selectedVoiceId } = await vocabularyAudioSettings(tx);
    if (info.speechUnavailable) throw new ReaderReleaseError(422, info.speechUnavailable);
    if (!requestedVoiceId && selectedVoiceId && selectedVoiceId !== info.voiceId)
      throw new ReaderReleaseError(409, 'The default voice changed. Reopen the word and confirm its voice.');
    const voiceId = requestedVoiceId ?? info.voiceId!;
    if (voiceId !== info.voiceId && voiceId !== selectedVoiceId)
      throw new ReaderReleaseError(400, 'Choose the narration voice or the configured vocabulary voice.');
    const payload: WordPreview = { source: 'word-preview', entryId, alignmentId: entry.alignmentId, voiceId,
      sourceAssetId: info.sourceAssetId, pronunciation, draftVersion: version, ...(mode === 'cut' ? {} : { independent: true }) };
    return createOrReplayJob(tx, { textId, actorId, kind: 'GENERATE_VOCABULARY', idempotencyKey,
      requestPayload: payload, reservedCharacters: pronunciation.length });
  }, { timeout: 30000 });
}

export async function createClip(db: Db, textId: string, audio: DecodedWav) {
  const written = await writeAudioAsset({ textId, kind: 'WORD_CLIP', bytes: encodeWav(audio) });
  return db.audioAsset.create({ data: { ...written, textId, kind: 'WORD_CLIP', mimeType: 'audio/wav',
    sampleRate: audio.sampleRate, channels: audio.channels, bitDepth: audio.bitsPerSample,
    frameCount: audio.frameCount, state: 'READY' } });
}

// A paid preview never changes the draft. The editor must explicitly accept it.
export async function generateWordPreview(db: PrismaClient, job: AudioJob, payload: WordPreview) {
  const { info, entry } = wordContext(await inspectReaderDraft(db, job.textId), payload.entryId, payload.draftVersion);
  if (info.sourceAssetId !== payload.sourceAssetId || entry.alignmentId !== payload.alignmentId)
    throw new ReaderReleaseError(409, 'The recording changed. Reopen the word.');
  if (info.speechUnavailable) throw new ReaderReleaseError(422, info.speechUnavailable);
  const { audio } = await generateNarration({ text: payload.pronunciation, voiceId: payload.voiceId }, { apiKey: config.elevenLabs.apiKey });
  const asset = await createClip(db, job.textId, audio);
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "AudioJob" WHERE id = ${job.id} FOR UPDATE`;
    const current = await tx.audioJob.findUniqueOrThrow({ where: { id: job.id } });
    if (current.status === 'RUNNING') await completeJob(tx, job.id, { resultAssetId: asset.id });
  });
}

export async function saveWordAudio(db: PrismaClient, textId: string, entryId: string, input: SaveInput) {
  return db.$transaction(async tx => {
    await lockText(tx, textId);
    const context = wordContext(await inspectReaderDraft(tx, textId), entryId, input.expectedDraftVersion);
    const { entry, info, source } = context;
    let assetId: string;
    let edit: Prisma.InputJsonObject;
    if (input.mode === 'trim') {
      const { startSample, endSample } = input;
      if (startSample < info.min || endSample > info.max || endSample - startSample < info.minimumLength ||
        startSample >= info.original.endSample || endSample <= info.original.startSample)
        throw new ReaderReleaseError(422, 'The cut must stay in the sentence and include part of the selected word.');
      const stored = readAudioAssetRange(source.storageKey, 0, source.byteLength);
      if (!stored) throw new ReaderReleaseError(422, 'Source audio is unavailable.');
      const audio = extractWordClip(decodeWav(stored.buffer), startSample, endSample);
      assetId = (await createClip(tx, textId, audio)).id;
      edit = { mode: 'trim', startSample, endSample };
    } else {
      const job = await tx.audioJob.findFirst({ where: { id: input.jobId, textId, kind: 'GENERATE_VOCABULARY', status: 'SUCCEEDED' } });
      const payload = job?.requestPayload as unknown as WordPreview | undefined;
      if (!job?.resultAssetId || payload?.source !== 'word-preview' || payload.entryId !== entryId ||
        payload.draftVersion !== info.draftVersion || payload.alignmentId !== entry.alignmentId ||
        payload.sourceAssetId !== source.id)
        throw new ReaderReleaseError(409, 'This preview does not match the current word and voice.');
      const asset = await tx.audioAsset.findUnique({ where: { id: job.resultAssetId } });
      if (!validReaderAsset(asset) || asset.textId !== textId || asset.kind !== 'WORD_CLIP' || asset.sampleRate !== source.sampleRate)
        throw new ReaderReleaseError(422, 'The preview audio is unavailable.');
      assetId = asset.id;
      edit = { mode: 'speech', pronunciation: payload.pronunciation, voiceId: payload.voiceId, jobId: job.id,
        ...(payload.independent ? { independent: true } : {}) };
    }
    await attachWordClip(tx, context, assetId, edit);
    return { assetId };
  }, { timeout: 30000 });
}

export async function attachWordClip(tx: Db, context: ReturnType<typeof wordContext>, assetId: string, edit: Prisma.InputJsonObject) {
  const { entry, source, narrationId, cut } = context;
  const { occurrenceId, alignmentId, textId, id: entryId } = entry;
  // Keep the original narration handoff, independent of the replacement duration.
  const data = { textId, narrationId, alignmentId, occurrenceId, entryId, assetId, ...cut,
    edit: { ...edit, sourceAssetId: source.id, assetId } };
  await tx.wordClip.upsert({ where: { occurrenceId_extractionVersion: { occurrenceId, extractionVersion: 1 } },
    create: data, update: data });
  await tx.wordOccurrence.update({ where: { id: occurrenceId }, data: { cutStartSample: cut.startSample, cutEndSample: cut.endSample } });
  await tx.textVocabularyEntry.update({ where: { id: entryId }, data: { recordingId: null } });
  await tx.textWorkspace.update({ where: { textId }, data: { draftVersion: { increment: 1 }, approvedTextReleaseId: null } });
}
