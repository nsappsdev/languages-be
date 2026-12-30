import { AudioJob, Prisma, PrismaClient } from '@prisma/client';
import { config } from '../config';
import { computeRequestHash } from './audioJobs';
import { readAudioAssetRange, writeAudioAsset } from './audioAssetStorage';
import { ELEVEN_LABS_MODEL, ELEVEN_LABS_OUTPUT_FORMAT, generateNarration, ProviderError } from './elevenLabsNarration';
import { decodeWav, DecodedWav, encodeWav } from './pcmWav';
import { validReaderAsset } from './readerRelease';
import { splitSentences, SentenceSpan } from './sentenceSegmentation';
import type { SavedSentenceSpan } from './sentenceTakes';
import { buildTextAlignment, ElevenLabsCharacterAlignment, TextAlignmentResult } from './textOccurrenceAlignment';
import { mapSourceText } from './textMap';
import { resolveAudioTiming, TimingDb } from './audioTiming';

export interface SentenceRecording extends SentenceSpan {
  requiresRegeneration?: boolean;
  generationError?: string;
  assetId: string | null;
  startSample: number;
  endSample: number;
  alignmentIssue?: string;
  canRepair?: boolean;
  repairError?: string;
}

interface RecordedSentence {
  assetId: string;
  audio: DecodedWav;
  alignment: ElevenLabsCharacterAlignment | null;
  timing?: Awaited<ReturnType<typeof resolveAudioTiming>>;
}

function legacySentenceRequest(spans: SentenceSpan[], index: number, voiceId: string) {
  return { text: spans[index].text, voiceId, previousText: spans[index - 1]?.text, nextText: spans[index + 1]?.text };
}

function sentenceRequestHash(request: { text: string; voiceId: string; previousText?: string; nextText?: string }) {
  return computeRequestHash({ ...request, model: ELEVEN_LABS_MODEL, format: ELEVEN_LABS_OUTPUT_FORMAT, settingsVersion: 1 });
}

// A sentence can move or gain new neighbors without changing its recording.
// Each duplicate retains its own take even if an earlier copy disappears.
function sentenceKeys(spans: SavedSentenceSpan[], language: string, voiceId: string) {
  const counts = new Map<string, number>();
  return spans.map(({ text, take }) => {
    const ordinal = counts.get(text) ?? 0;
    counts.set(text, ordinal + 1);
    const occurrence = take ?? ordinal;
    return computeRequestHash({ text, language, voiceId, occurrence, model: ELEVEN_LABS_MODEL,
      format: ELEVEN_LABS_OUTPUT_FORMAT, settingsVersion: 1 });
  });
}

// Read pre-upgrade context-dependent keys without modifying old jobs or assets.
async function recordingKeys(db: TimingDb, textId: string, spans: SentenceSpan[], language: string, voiceId: string) {
  const workspace = await db.textWorkspace.findUniqueOrThrow({ where: { textId }, select: { currentAlignmentId: true } });
  const alignment = workspace.currentAlignmentId && await db.textAlignment.findFirst({
    where: { id: workspace.currentAlignmentId, textId }, select: { sentences: true },
  });
  const saved = alignment ? alignment.sentences as unknown as SavedSentenceSpan[] : [];
  const current = saved.length === spans.length && spans.every((s, i) => s.text === saved[i].text &&
    s.charStart === saved[i].charStart && s.charEnd === saved[i].charEnd);
  const keys = sentenceKeys(current ? saved : spans, language, voiceId);
  const rows = await db.sentenceAudio.findMany({ where: { textId }, orderBy: { updatedAt: 'desc' },
    select: { requestHash: true, ownerJobId: true } });
  const known = new Set(rows.map(row => row.requestHash));
  if (!known.size || keys.every(key => known.has(key))) return { hashes: keys, known, canonical: keys };
  const exact = spans.map((_, i) => sentenceRequestHash(legacySentenceRequest(spans, i, voiceId)));
  const missing = new Set(keys.filter((key, i) => !known.has(key) && !known.has(exact[i])));
  if (!missing.size) return { hashes: keys.map((key, i) => known.has(key) ? key : exact[i]), known, canonical: keys };
  const jobs = await db.audioJob.findMany({
    where: { textId, id: { in: [...new Set(rows.map(row => row.ownerJobId))] }, kind: 'GENERATE_NARRATION' },
    select: { requestPayload: true },
  });
  const plans = jobs.map(job => job.requestPayload as {
    contentRevisionId: string; voiceId: string; sentenceEndOffsets?: number[];
  }).filter(input => input?.voiceId === voiceId && input.contentRevisionId);
  const revisions = await db.textContentRevision.findMany({
    where: { textId, sourceLanguage: language, id: { in: plans.map(input => input.contentRevisionId) } },
    select: { id: true, text: true },
  });
  const sources = new Map(revisions.map(r => [r.id, r.text]));
  const byHash = new Map<string, string>();
  const seen = new Set<string>();
  for (const input of plans) {
    const source = sources.get(input.contentRevisionId);
    const plan = JSON.stringify([input.contentRevisionId, input.sentenceEndOffsets]);
    if (!source || seen.has(plan)) continue;
    seen.add(plan);
    let old: SentenceSpan[];
    try { old = splitSentences(source, language, input.sentenceEndOffsets); }
    catch { continue; } // An obsolete plan must not block the current draft.
    sentenceKeys(old, language, voiceId).forEach((key, i) => {
      if (missing.has(key)) byHash.set(sentenceRequestHash(legacySentenceRequest(old, i, voiceId)), key);
    });
  }
  const reusable = new Map<string, string>();
  for (const row of rows) {
    const key = byHash.get(row.requestHash);
    if (key && !reusable.has(key)) reusable.set(key, row.requestHash);
  }
  const hashes = keys.map((key, i) => known.has(key) ? key : known.has(exact[i]) ? exact[i] : reusable.get(key) ?? key);
  return { hashes, known, canonical: keys };
}

async function savedSentence(prisma: TimingDb, textId: string, requestHash: string, text: string, repair?: {jobId: string}): Promise<RecordedSentence | null> {
  const saved = await prisma.sentenceAudio.findUnique({ where: { textId_requestHash: { textId, requestHash } }, include: { asset: true } });
  if (saved?.status !== 'SUCCEEDED' || !validReaderAsset(saved.asset)) return null;
  const stored = readAudioAssetRange(saved.asset.storageKey, 0, saved.asset.byteLength)!;
  const audio = decodeWav(stored.buffer);
  const timing = await resolveAudioTiming(prisma, { assetId: saved.asset.id, text, audio, alignment: saved.rawAlignment, normalizedAlignment: saved.normalizedAlignment }, repair);
  return { assetId: saved.asset.id, audio, alignment: saved.rawAlignment as unknown as ElevenLabsCharacterAlignment | null, timing };
}

/** A virtual timeline describes independent files; no full-lesson audio is created. */
export function mapSentenceRecordings(text: string, spans: SentenceSpan[], parts: Array<RecordedSentence | null>) {
  const mapping: TextAlignmentResult = mapSourceText(text, spans);
  const sentences: SentenceRecording[] = [];
  let frameCount = 0;
  const sampleRate = 24000;
  for (const [index, span] of spans.entries()) {
    const part = parts[index];
    const startSample = frameCount;
    let issue: string | undefined;
    if (part) {
      if (part.audio.sampleRate !== sampleRate) throw new Error('Sentence audio must use the reader sample rate.');
      const local = part.timing?.mapping ?? buildTextAlignment({ text: span.text, alignment: part.alignment, sampleRate, algorithmVersion: 3, frameCount: part.audio.frameCount });
      const invalidWord = local.occurrences.find(word => word.speechStartSample! < 0 ||
        word.speechEndSample! <= word.speechStartSample! || word.speechEndSample! > part.audio.frameCount);
      const valid = local.status === 'OK' && !invalidWord;
      if (valid) {
        const byStart = new Map(local.occurrences.map(word => [word.charStart + span.charStart, word]));
        for (const ordinal of mapping.sentences[index].occurrenceIds) {
          const word = mapping.occurrences[ordinal];
          const timed = byStart.get(word.charStart)!;
          word.speechStartSample = timed.speechStartSample! + startSample;
          word.speechEndSample = timed.speechEndSample! + startSample;
          word.mappingStatus = 'MAPPED';
        }
      } else {
        const seconds = (samples: number) => `${(samples / sampleRate).toFixed(6)} s`;
        let wordIssue = '';
        if (invalidWord) {
          const start = invalidWord.speechStartSample!, end = invalidWord.speechEndSample!;
          wordIssue = start < 0
            ? `Word "${invalidWord.surfaceText}" starts at ${seconds(start)}, before the recording begins.`
            : end <= start
              ? `Word "${invalidWord.surfaceText}" has no positive duration (start ${seconds(start)}, end ${seconds(end)}).`
              : `Word "${invalidWord.surfaceText}" ends at ${seconds(end)}, after the recording ends at ${seconds(part.audio.frameCount)} (${end - part.audio.frameCount} samples beyond the audio).`;
        }
        issue = local.diagnostics.map(d => d.message).join(' ') || wordIssue || 'Word timing is unavailable for this sentence recording.';
        mapping.diagnostics.push({ code: local.diagnostics[0]?.code ?? 'INVALID_WORD_TIMING', message: `Sentence ${index + 1}: ${issue}` });
      }
      frameCount += part.audio.frameCount;
    }
    sentences.push({ ...span, assetId: part?.assetId ?? null, startSample, endSample: frameCount,
      ...(issue ? { alignmentIssue: issue, canRepair: part?.timing?.canRepair ?? true, repairError: part?.timing?.repairError } : {}) });
  }
  mapping.status = mapping.occurrences.length > 0 && parts.every(Boolean) && mapping.occurrences.every(word => word.mappingStatus === 'MAPPED') ? 'OK' : 'NEEDS_REVIEW';
  return { sentences, mapping, sampleRate, frameCount };
}

export async function sentenceAudioState(prisma: TimingDb, textId: string, text: string, language: string, voiceId: string, ends?: number[], repair?: {jobId: string; sentenceIndex?: number; contentRevisionId?: string}) {
  const spans = splitSentences(text, language, ends);
  const { hashes, known } = await recordingKeys(prisma, textId, spans, language, voiceId);
  const parts: Array<RecordedSentence | null> = [];
  // Provider recovery is deliberately sequential and is never enabled by a GET.
  for (const [index, hash] of hashes.entries()) {
    if (!known.has(hash)) { parts.push(null); continue; }
    if (repair) {
      if (repair.contentRevisionId && !(await prisma.textWorkspace.findFirst({ where: { textId, currentContentRevisionId: repair.contentRevisionId } })))
        throw new Error('The source text changed. Saved audio and timing repairs are retained.');
      const active = await prisma.audioJob.updateMany({ where: { id: repair.jobId, status: 'RUNNING' }, data: { leaseUntil: new Date(Date.now() + 5 * 60 * 1000) } });
      if (!active.count) throw new Error('Timing repair is no longer active.');
    }
    parts.push(await savedSentence(prisma, textId, hash, spans[index].text,
      repair && (repair.sentenceIndex === undefined || repair.sentenceIndex === index) ? repair : undefined));
  }
  const state = mapSentenceRecordings(text, spans, parts);
  const failed = await prisma.sentenceAudio.findMany({ where: { textId, requestHash: { in: hashes }, status: 'FAILED' },
    select: { requestHash: true, retryable: true, errorMessage: true } });
  state.sentences.forEach((sentence, index) => {
    const failure = failed.find(item => item.requestHash === hashes[index]);
    if (failure) {
      sentence.generationError = failure.errorMessage ?? 'The previous recording failed without a saved error.';
      sentence.requiresRegeneration = !failure.retryable;
    }
  });
  return state;
}

// Only failures recorded against an individual request are safe to skip.
// Ownership, revision and database failures must still stop the worker.
export class SentenceFailure extends Error {
  constructor(message: string, readonly code: string, readonly retryable: boolean) {
    super(message);
  }
}

export async function generateSentenceAssets(prisma: PrismaClient, job: AudioJob, text: string, language: string, payload: {
  voiceId: string; sentenceEndOffsets?: number[]; sentenceIndex?: number; regenerateSentenceIndex?: number; repairOnly?: boolean;
}) {
  const spans = splitSentences(text, language, payload.sentenceEndOffsets);
  const { hashes, canonical } = await recordingKeys(prisma, job.textId, spans, language, payload.voiceId);
  const target = payload.sentenceIndex ?? payload.regenerateSentenceIndex;
  const failures = new Map<string, SentenceFailure>();
  const messages: string[] = [];
  for (const [index] of spans.entries()) {
    if (target !== undefined && target !== index) continue;
    const revisionId = (job.requestPayload as { contentRevisionId: string }).contentRevisionId;
    if (!(await prisma.textWorkspace.findFirst({ where: { textId: job.textId, currentContentRevisionId: revisionId } })))
      throw new Error('The source text changed. Completed recordings are saved; no more audio will be requested.');
    const active = await prisma.audioJob.updateMany({ where: { id: job.id, status: 'RUNNING' }, data: { leaseUntil: new Date(Date.now() + 5 * 60 * 1000) } });
    if (!active.count) throw new Error('Sentence generation job is no longer active.');
    if (payload.repairOnly) continue;
    const request = { text: spans[index].text, voiceId: payload.voiceId };
    // Keep old failures (including uncertain outcomes) authoritative until
    // explicitly retried. A fresh take always supersedes all legacy contexts.
    const regenerate = payload.regenerateSentenceIndex === index;
    const hash = regenerate ? canonical[index] : hashes[index];
    let failure = failures.get(hash);
    if (!failure) {
      try {
        await recordSentence(prisma, job, request, hash, regenerate);
      } catch (error) {
        if (!(error instanceof SentenceFailure)) throw error;
        failure = error;
        failures.set(hash, error);
      }
    }
    if (failure) messages.push(`Sentence ${index + 1}. ${failure.message}`);
  }
  if (messages.length) {
    const errors = [...failures.values()];
    // Per-sentence details remain available in the workspace, even after reload.
    const summary = messages.length === 1 ? messages[0]
      : `${messages.length} sentences failed. ${messages[0]} See each affected sentence for details.`;
    throw new SentenceFailure(summary, errors.length === 1 ? errors[0].code : 'MULTIPLE_SENTENCE_FAILURES',
      errors.every(error => error.retryable));
  }
  return sentenceAudioState(prisma, job.textId, text, language, payload.voiceId, payload.sentenceEndOffsets,
    { jobId: job.id, sentenceIndex: target, contentRevisionId: (job.requestPayload as {contentRevisionId: string}).contentRevisionId });
}

/** Store each result before dispatching the next request, including uncertain failures. */
async function recordSentence(prisma: PrismaClient, job: AudioJob, request: {
  text: string; voiceId: string;
}, requestHash: string, regenerate: boolean): Promise<RecordedSentence> {
  const key = { textId: job.textId, requestHash };
  const previous = await prisma.sentenceAudio.findUnique({ where: { textId_requestHash: key }, include: { asset: true } });
  const forceNew = regenerate && previous?.ownerJobId !== job.id;
  if (previous?.status === 'SUCCEEDED' && !forceNew) {
    if (!validReaderAsset(previous.asset)) {
      const message = 'Saved sentence audio is unavailable. Regenerate this sentence.';
      await prisma.sentenceAudio.updateMany({ where: { id: previous.id, status: 'SUCCEEDED', ownerJobId: previous.ownerJobId },
        data: { status: 'FAILED', errorCode: 'SENTENCE_ASSET_UNAVAILABLE', errorMessage: message, retryable: false } });
      throw new SentenceFailure(message, 'SENTENCE_ASSET_UNAVAILABLE', false);
    }
    const stored = readAudioAssetRange(previous.asset.storageKey, 0, previous.asset.byteLength)!;
    return { assetId: previous.asset.id, audio: decodeWav(stored.buffer),
      alignment: previous.rawAlignment as unknown as ElevenLabsCharacterAlignment | null };
  }
  if (previous && !forceNew && !(previous.status === 'FAILED' && previous.retryable)) {
    throw new SentenceFailure(previous.errorMessage ?? 'The previous recording has no confirmed result.',
      previous.errorCode ?? 'PROVIDER_UNKNOWN_OUTCOME', false);
  }
  await prisma.sentenceAudio.upsert({ where: { textId_requestHash: key },
    create: { ...key, ownerJobId: job.id },
    update: { ownerJobId: job.id, status: 'RUNNING', retryable: false, errorCode: null, errorMessage: null } });
  let received = false;
  try {
    const result = await generateNarration(request, { apiKey: config.elevenLabs.apiKey });
    if (!result.audio.frameCount) throw new Error('The provider returned an empty sentence recording.');
    received = true;
    const stored = await writeAudioAsset({ textId: job.textId, kind: 'SENTENCE', bytes: encodeWav(result.audio) });
    const asset = await prisma.$transaction(async tx => {
      const created = await tx.audioAsset.create({ data: {
        ...stored, textId: job.textId, kind: 'SENTENCE', mimeType: 'audio/wav', state: 'READY',
        sampleRate: result.audio.sampleRate, channels: result.audio.channels,
        bitDepth: result.audio.bitsPerSample, frameCount: result.audio.frameCount,
      } });
      const updated = await tx.sentenceAudio.updateMany({ where: { ...key, ownerJobId: job.id, status: 'RUNNING' },
        data: { status: 'SUCCEEDED', assetId: created.id, rawAlignment: result.alignment ? result.alignment as unknown as Prisma.InputJsonValue : Prisma.JsonNull,
          normalizedAlignment: result.normalizedAlignment ? result.normalizedAlignment as unknown as Prisma.InputJsonValue : Prisma.JsonNull } });
      if (updated.count !== 1) throw new Error('Sentence generation was interrupted. Reload before continuing.');
      return created;
    });
    return { assetId: asset.id, audio: result.audio, alignment: result.alignment };
  } catch (error) {
    const provider = error instanceof ProviderError ? error : null;
    const code = provider?.code ?? (received ? 'SENTENCE_SAVE_FAILED' : 'SENTENCE_AUDIO_FAILED');
    const message = provider?.message ?? (received
      ? 'The recording was received but could not be saved. Check server storage and database logs.'
      : `Could not read the sentence audio: ${error instanceof Error ? error.message : 'invalid response'}`);
    const updated = await prisma.sentenceAudio.updateMany({ where: { ...key, ownerJobId: job.id, status: 'RUNNING' },
      data: { status: 'FAILED', errorCode: code, errorMessage: message,
        // A new Generate action is safe after a definite rejection, even when
        // the job itself is not retryable until configuration is corrected.
        retryable: !!provider && !provider.possibleCharge } });
    if (updated.count !== 1) throw new Error('Sentence generation was interrupted. Reload before continuing.');
    throw new SentenceFailure(message, code, !!provider?.retryable && !provider.possibleCharge);
  }
}

/** Rebase real provider timings onto the assembled PCM timeline. */
export function assembleSentences(text: string, spans: SentenceSpan[], recordings: RecordedSentence[]) {
  const sampleRate = recordings[0].audio.sampleRate;
  const frameCount = recordings.reduce((total, part) => total + part.audio.frameCount, 0);
  const samples = new Int16Array(frameCount);
  const alignment: ElevenLabsCharacterAlignment = { characters: [], character_start_times_seconds: [], character_end_times_seconds: [] };
  const sentences: SentenceRecording[] = [];
  let offset = 0;
  let charCursor = 0;
  let validAlignment = true;
  for (const [index, span] of spans.entries()) {
    const part = recordings[index];
    const local = part.alignment;
    const mapped = buildTextAlignment({ text: span.text, alignment: local, sampleRate, algorithmVersion: 1 });
    if (mapped.status !== 'OK' || mapped.occurrences.some(word =>
      word.speechStartSample! < 0 || word.speechEndSample! > part.audio.frameCount)) validAlignment = false;
    const gap = text.slice(charCursor, span.charStart);
    for (const character of Array.from(gap)) {
      alignment.characters.push(character);
      alignment.character_start_times_seconds.push(offset / sampleRate);
      alignment.character_end_times_seconds.push(offset / sampleRate);
    }
    if (local) {
      alignment.characters.push(...local.characters);
      alignment.character_start_times_seconds.push(...local.character_start_times_seconds.map(time => time + offset / sampleRate));
      alignment.character_end_times_seconds.push(...local.character_end_times_seconds.map(time => time + offset / sampleRate));
    }
    samples.set(part.audio.samples, offset);
    sentences.push({ ...span, assetId: part.assetId, startSample: offset, endSample: offset + part.audio.frameCount });
    offset += part.audio.frameCount;
    charCursor = span.charEnd;
  }
  for (const character of Array.from(text.slice(charCursor))) {
    alignment.characters.push(character);
    alignment.character_start_times_seconds.push(offset / sampleRate);
    alignment.character_end_times_seconds.push(offset / sampleRate);
  }
  return { audio: { ...recordings[0].audio, samples, frameCount }, alignment: validAlignment ? alignment : null, sentences };
}
