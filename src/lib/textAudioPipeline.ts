import { AudioJob, Prisma, PrismaClient } from '@prisma/client';
import { ELEVEN_LABS_MODEL, generateNarration, ProviderError } from './elevenLabsNarration';
import { buildTextAlignment, type ElevenLabsCharacterAlignment } from './textOccurrenceAlignment';
import { encodeWav } from './pcmWav';
import { writeAudioAsset } from './audioAssetStorage';
import { completeJob, failJob } from './audioJobs';
import { config } from '../config';
import { lockText } from './authoringTransaction';
import { inspectReaderDraft } from './readerRelease';
import { extractMissingClips } from './lessonPublication';
import { vocabularyAudioSettings } from './vocabularyAudioSettings';
import { generateSentenceAssets, SentenceFailure } from './sentenceNarration';
import { computeContiguousCutBoundaries } from './wordClipExtraction';
import { persistTextMap } from './textMap';
import { refreshDraftTimings } from './draftTimingRepair';
import { TIMING_ALGORITHM_VERSION } from './audioTiming';

/**
 * Executes one claimed AudioJob to completion (success or terminal failure).
 * This is the single place a paid provider call can be dispatched from.
 */

export interface GenerateNarrationPayload {
  contentRevisionId: string;
  voiceId: string;
  generationMode?: 'sentences';
  sentenceEndOffsets?: number[];
  sentenceIndex?: number;
  regenerateSentenceIndex?: number;
  repairOnly?: boolean;
  expectedDraftVersion?: number;
}

export interface ExtractClipsPayload {
  narrationId: string;
  alignmentId: string;
  occurrenceIds: string[];
}

export async function runGenerateNarrationJob(prisma: PrismaClient, job: AudioJob) {
  const payload = job.requestPayload as unknown as GenerateNarrationPayload;

  if (payload.repairOnly) {
    try {
      await refreshDraftTimings(prisma, job.textId, { jobId: job.id, sentenceIndex: payload.sentenceIndex,
        expectedDraftVersion: payload.expectedDraftVersion!, contentRevisionId: payload.contentRevisionId });
    } catch (error) { await failJob(prisma, job.id, { code: 'TIMING_REPAIR_FAILED', message: (error as Error).message, retryable: false }); }
    return;
  }

  const contentRevision = await prisma.textContentRevision.findUnique({ where: { id: payload.contentRevisionId } });
  if (!contentRevision || contentRevision.textId !== job.textId) {
    await failJob(prisma, job.id, { code: 'CONTENT_REVISION_NOT_FOUND', message: 'Saved text revision no longer exists', retryable: false });
    return;
  }

  if (payload.generationMode === 'sentences') {
    try {
      const state = await generateSentenceAssets(prisma, job, contentRevision.text, contentRevision.sourceLanguage, payload);
      await prisma.$transaction(async tx => {
        await lockText(tx, job.textId);
        await tx.$queryRaw`SELECT id FROM "AudioJob" WHERE id = ${job.id} FOR UPDATE`;
        const active = await tx.audioJob.findUniqueOrThrow({ where: { id: job.id } });
        if (active.status !== 'RUNNING') throw new Error('Audio job is no longer active.');
        const narration = await tx.textNarration.create({ data: {
          textId: job.textId, contentRevisionId: contentRevision.id, assetId: null, jobId: job.id,
          provider: 'elevenlabs', model: ELEVEN_LABS_MODEL, voiceId: payload.voiceId,
          requestSettings: { generationMode: 'sentence-assets', sentences: state.sentences, sampleRate: state.sampleRate, frameCount: state.frameCount } as unknown as Prisma.InputJsonValue,
          inputTextSha256: contentRevision.textSha256, rawAlignment: Prisma.JsonNull,
        } });
        const alignment = await persistTextMap(tx, contentRevision, state.mapping, narration.id, state.sentences);
        const updated = await tx.textWorkspace.updateMany({ where: { textId: job.textId, currentContentRevisionId: contentRevision.id }, data: {
          currentNarrationId: narration.id, currentAlignmentId: alignment.id, approvedTextReleaseId: null, draftVersion: { increment: 1 },
        } });
        await completeJob(tx, job.id, { resultId: alignment.id });
        if (updated.count && state.mapping.status === 'OK' && (await vocabularyAudioSettings(tx)).mode === 'cut') {
          // Finalize derived clips before the admin sees the successful job. Keep
          // paid takes if a local cut fails so Prepare can retry without speech.
          await tx.$executeRaw`SAVEPOINT sentence_clips`;
          try {
            const draft = await inspectReaderDraft(tx, job.textId);
            if (draft.readiness.narrationValid && draft.readiness.alignmentStatus === 'OK' && !draft.readiness.selectedMissingTranslationCount)
              await extractMissingClips(tx, draft);
          } catch (error) {
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT sentence_clips`;
            console.warn('Unable to prepare word clips for narration job', job.id, error);
          }
        }
      }, { timeout: 60000 });
    } catch (error) {
      const failure = error instanceof SentenceFailure || error instanceof ProviderError ? error : null;
      await failJob(prisma, job.id, {
        code: failure?.code ?? 'SENTENCE_AUDIO_FAILED',
        message: error instanceof Error ? error.message : 'Unable to generate sentence audio',
        retryable: failure?.retryable ?? false,
      });
    }
    return;
  }

  let result;
  try {
    result = await generateNarration(
      { text: contentRevision.text, voiceId: payload.voiceId },
      { apiKey: config.elevenLabs.apiKey },
    );
  } catch (error) {
    if (error instanceof ProviderError) {
      await failJob(prisma, job.id, { code: error.code, message: error.message, retryable: error.retryable });
      return;
    }
    await failJob(prisma, job.id, {
      code: 'PROVIDER_UNKNOWN_OUTCOME',
      message: error instanceof Error ? error.message : 'Unknown narration generation failure',
      retryable: false,
    });
    return;
  }

  const wavBytes = encodeWav(result.audio);
  const written = await writeAudioAsset({ textId: job.textId, kind: 'NARRATION', bytes: wavBytes });

  await prisma.$transaction(async (tx) => {
    await lockText(tx, job.textId);
    await tx.$queryRaw`SELECT id FROM "AudioJob" WHERE id = ${job.id} FOR UPDATE`;
    const activeJob = await tx.audioJob.findUniqueOrThrow({ where: { id: job.id } });
    if (activeJob.status !== 'RUNNING') throw new Error('Audio job is no longer active.');
    const asset = await tx.audioAsset.create({
      data: {
        textId: job.textId,
        kind: 'NARRATION',
        storageKey: written.storageKey,
        mimeType: 'audio/wav',
        byteLength: written.byteLength,
        sha256: written.sha256,
        sampleRate: result.audio.sampleRate,
        channels: result.audio.channels,
        bitDepth: result.audio.bitsPerSample,
        frameCount: result.audio.frameCount,
        state: 'READY',
      },
    });

    const narration = await tx.textNarration.create({
      data: {
        textId: job.textId,
        contentRevisionId: contentRevision.id,
        assetId: asset.id,
        jobId: job.id,
        provider: 'elevenlabs',
        model: ELEVEN_LABS_MODEL,
        voiceId: payload.voiceId,
        requestSettings: { outputFormat: 'wav_24000' },
        inputTextSha256: contentRevision.textSha256,
        rawAlignment: (result.alignment ?? null) as any,
      },
    });

    const mapping = buildTextAlignment({
      text: contentRevision.text,
      alignment: result.alignment as ElevenLabsCharacterAlignment | null,
      algorithmVersion: TIMING_ALGORITHM_VERSION,
      sampleRate: result.audio.sampleRate,
      frameCount: result.audio.frameCount,
    });

    const cuts = mapping.status === 'OK' ? computeContiguousCutBoundaries(mapping.occurrences.map(word => ({
      ordinal: word.ordinal, speechStartSample: word.speechStartSample!, speechEndSample: word.speechEndSample!,
    })), result.audio.frameCount).cuts : [];
    const alignment = await persistTextMap(tx, contentRevision, mapping, narration.id, [], { assetId: asset.id, cuts });

    // A completed job belongs to its saved revision, even if the admin has edited meanwhile.
    await tx.textWorkspace.updateMany({
      where: { textId: job.textId, currentContentRevisionId: contentRevision.id },
      data: { currentNarrationId: narration.id, currentAlignmentId: alignment.id, approvedTextReleaseId: null, draftVersion: { increment: 1 } },
    });

    await completeJob(tx, job.id, { resultAssetId: asset.id, resultId: alignment.id });
  }, { timeout: 60000 });
}

// Kept for already queued local extraction jobs during rollout. Current sentence
// preparation uses versioned vocabulary jobs; old jobs cannot attach to a new narration.
export async function runExtractClipsJob(prisma: PrismaClient, job: AudioJob) {
  const payload = job.requestPayload as unknown as ExtractClipsPayload;
  try {
    await prisma.$transaction(async tx => {
      await lockText(tx, job.textId);
      const draft = await inspectReaderDraft(tx, job.textId);
      if (draft.workspace.currentNarrationId !== payload.narrationId || draft.workspace.currentAlignmentId !== payload.alignmentId)
        throw new Error('Narration changed. These clips are obsolete.');
      await extractMissingClips(tx, { ...draft, missingClipOccurrenceIds: draft.missingClipOccurrenceIds.filter(id => payload.occurrenceIds.includes(id)) });
      await completeJob(tx, job.id, {});
    }, { timeout: 60000 });
  } catch (error) {
    await failJob(prisma, job.id, { code: 'CLIP_EXTRACTION_FAILED', message: error instanceof Error ? error.message : 'Clip extraction failed', retryable: false });
  }
}
