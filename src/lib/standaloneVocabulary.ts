import { AudioJob, Prisma, PrismaClient, VocabularyAudioMode } from '@prisma/client';
import { lockText } from './authoringTransaction';
import { completeJob, createOrReplayJob, failJob } from './audioJobs';
import { inspectReaderDraft, ReaderReleaseError, validReaderAsset } from './readerRelease';
import { extractMissingClips } from './lessonPublication';
import { normalizeVocabulary } from './vocabularyLibrary';
import { resolveVocabularyRange } from './vocabularyRanges';
import { ELEVEN_LABS_MODEL, generateNarration, ProviderError } from './elevenLabsNarration';
import { encodeWav } from './pcmWav';
import { writeAudioAsset } from './audioAssetStorage';
import { config } from '../config';
import { attachWordClip, createClip, generateWordPreview, wordContext, WordPreview } from './wordAudioEditor';
import { vocabularyAudioSettings } from './vocabularyAudioSettings';

type Db = Prisma.TransactionClient | PrismaClient;
type PlanEntry = { entryId: string; text: string; translation: string; language: string; recordingId: string | null; assetId: string | null };
export interface VocabularyAudioPayload { alignmentId: string; draftVersion: number; voiceId: string; entries: PlanEntry[]; source?: 'sentences'; mode?: VocabularyAudioMode }

export async function vocabularyAudioPlan(db: Db, textId: string, useDefaults = false) {
  const draft = await inspectReaderDraft(db, textId);
  const { workspace, alignment, narration, revision } = draft;
  const entries = draft.entries.filter(entry => entry.selected);
  if (!alignment || !revision || alignment.contentRevisionId !== revision.id)
    throw new ReaderReleaseError(422, 'Save the text before preparing word audio.');
  const language = revision.sourceLanguage.trim().toLowerCase();
  const { mode, selectedVoiceId } = await vocabularyAudioSettings(db);
  // A valid occurrence always wins over a changed default. Standalone speech is
  // fresh per occurrence, including repeated words with different pronunciations.
  // Legacy clients use library matching on full tracks. Clients confirming
  // the default rule can cut directly from either type of recording.
  if (useDefaults || mode !== 'cut' || !narration || draft.sentenceOnly) {
    const order = new Map(alignment.occurrences.map(word => [word.id, word.ordinal]));
    entries.sort((a, b) => order.get(a.occurrenceId)! - order.get(b.occurrenceId)!);
    const speech = mode !== 'cut';
    const voiceId = (mode === 'selected_voice' ? selectedVoiceId : narration?.voiceId) ?? '';
    const result = entries.map(entry => {
      const translation = entry.translations.find(t => ['hy', 'am'].includes(t.languageCode))?.translation.trim() ?? '';
      const range = resolveVocabularyRange(alignment.occurrences, entry);
      return { entryId: entry.id, text: revision.text.slice(range.first.charStart, range.last.charEnd), translation,
        language, recordingId: null, assetId: draft.clips.get(entry.id)?.asset.id ?? null };
    });
    const blockedReason = !draft.readiness.narrationValid ? 'Generate all sentence recordings before preparing word audio.'
      : draft.readiness.alignmentStatus !== 'OK' ? 'Resolve sentence timing before preparing word audio.'
      : draft.readiness.selectedMissingTranslationCount ? 'Add Armenian translations for all selected words and phrases first.'
      : speech && (!voiceId || narration?.model !== ELEVEN_LABS_MODEL) ? 'Choose a compatible ElevenLabs voice before preparing word audio.' : null;
    const appliedCount = result.filter(e => e.assetId).length;
    const missing = result.length - appliedCount;
    return { source: speech ? 'standalone' as const : 'sentences' as const, mode, alignmentId: alignment.id, draftVersion: workspace.draftVersion,
      voiceId, entries: result, appliedCount, reuseCount: appliedCount,
      generateCount: speech ? missing : 0, extractCount: speech ? 0 : missing, audioGenerationConfigured: speech && Boolean(config.elevenLabs.apiKey),
      canPrepare: !blockedReason, blockedReason };
  }
  const voiceId = narration?.voiceId ?? config.elevenLabs.defaultVoiceId;
  if (!voiceId) throw new ReaderReleaseError(503, 'Choose a configured voice before preparing word audio.');
  const result: PlanEntry[] = [];
  for (const entry of entries) {
    const translation = entry.translations.find(t => ['hy', 'am'].includes(t.languageCode))?.translation.trim();
    if (!translation) throw new ReaderReleaseError(422, 'Add Armenian translations for all selected words and phrases first.');
    const range = resolveVocabularyRange(alignment.occurrences, entry);
    const text = revision.text.slice(range.first.charStart, range.last.charEnd);
    const edited = draft.clips.get(entry.id);
    if (edited?.edit) {
      result.push({ entryId: entry.id, text, translation, language, recordingId: null, assetId: edited.asset.id });
      continue;
    }
    const term = await db.vocabularyTerm.findUnique({ where: { language_normalizedText: { language, normalizedText: normalizeVocabulary(text) } }, include: {
      meanings: { include: { preferences: true, recordings: { where: { voiceId: voiceId, model: ELEVEN_LABS_MODEL }, orderBy: [{ standalone: 'desc' }, { createdAt: 'asc' }], include: { asset: true } } } },
    } });
    const sameMeaning = term?.meanings.find(m => m.normalizedTranslation === normalizeVocabulary(translation));
    const preferredId = sameMeaning?.preferences.find(p => p.voiceId === voiceId)?.recordingId;
    const candidates = [...(sameMeaning?.recordings ?? []), ...(term?.meanings.flatMap(m => m.recordings) ?? [])];
    const recording = [candidates.find(r => r.id === preferredId), ...candidates].find(r => r && validReaderAsset(r.asset));
    result.push({ entryId: entry.id, text, translation, language, recordingId: recording?.id ?? null, assetId: recording?.assetId ?? null });
  }
  const missing = [...new Set(result.filter(e => !e.assetId).map(e => normalizeVocabulary(e.text)))];
  return { source: 'standalone' as const, mode, appliedCount: result.filter(e => e.assetId && draft.clips.get(e.entryId)?.asset.id === e.assetId).length,
    alignmentId: alignment.id, draftVersion: workspace.draftVersion, voiceId: voiceId, entries: result,
    reuseCount: result.filter(e => e.assetId).length, generateCount: missing.length,
    extractCount: 0, canPrepare: true, blockedReason: null, audioGenerationConfigured: Boolean(config.elevenLabs.apiKey),
  };
}

export async function requestVocabularyAudio(prisma: PrismaClient, textId: string, actorId: string, idempotencyKey: string,
  { expectedDraftVersion, expectedMode, expectedVoiceId }: { expectedDraftVersion: number; expectedMode?: VocabularyAudioMode; expectedVoiceId?: string }) {
  return prisma.$transaction(async tx => {
    await lockText(tx, textId);
    // Replay must work even after a successful job has advanced the draft.
    const existing = await tx.audioJob.findUnique({ where: { textId_kind_idempotencyKey: { textId, kind: 'GENERATE_VOCABULARY', idempotencyKey } } });
    if (existing) {
      const previous = existing.requestPayload as unknown as VocabularyAudioPayload | WordPreview;
      if (previous.source === 'word-preview' || previous.draftVersion !== expectedDraftVersion ||
        (previous.mode ?? 'cut') !== (expectedMode ?? 'cut') || (expectedVoiceId && previous.voiceId !== expectedVoiceId))
        throw new ReaderReleaseError(409, 'Idempotency key reused with a different draft or voice.');
      return { job: existing, replay: true };
    }
    const plan = await vocabularyAudioPlan(tx, textId, expectedMode !== undefined);
    if (plan.draftVersion !== expectedDraftVersion) throw new ReaderReleaseError(409, 'The text changed. Check vocabulary audio again.');
    if (plan.mode !== (expectedMode ?? 'cut') || ((plan.mode !== 'cut' || expectedVoiceId) && plan.voiceId !== expectedVoiceId))
      throw new ReaderReleaseError(409, 'Word audio settings changed. Review the generation method and voice before continuing.');
    if (!plan.canPrepare) throw new ReaderReleaseError(422, plan.blockedReason!);
    if (!plan.entries.length) throw new ReaderReleaseError(422, 'Select at least one learning word or phrase.');
    if (plan.generateCount && !plan.audioGenerationConfigured) throw new ReaderReleaseError(503, 'Word audio generation is not configured. Existing recordings can still be reused.');
    const payload: VocabularyAudioPayload = { mode: plan.mode, alignmentId: plan.alignmentId, draftVersion: plan.draftVersion, voiceId: plan.voiceId, entries: plan.entries,
      ...(plan.source === 'sentences' ? { source: 'sentences' as const } : {}) };
    const missing = plan.entries.filter(e => !e.assetId).map(e => e.text);
    const requests = plan.mode === 'cut' ? [...new Map(missing.map(text => [normalizeVocabulary(text), text])).values()] : missing;
    return createOrReplayJob(tx, { textId, actorId, idempotencyKey, kind: 'GENERATE_VOCABULARY', requestPayload: payload,
      reservedCharacters: plan.source === 'sentences' ? 0 : requests.reduce((sum, text) => sum + text.length, 0) });
  }, { timeout: 60000 });
}

async function ensureMeaning(tx: Prisma.TransactionClient, entry: PlanEntry) {
  const normalizedText = normalizeVocabulary(entry.text);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`vocabulary:${entry.language}:${normalizedText}`}, 0))`;
  const term = await tx.vocabularyTerm.upsert({ where: { language_normalizedText: { language: entry.language, normalizedText } },
    create: { language: entry.language, normalizedText, displayText: entry.text }, update: {} });
  const normalizedTranslation = normalizeVocabulary(entry.translation);
  const meaning = await tx.vocabularyMeaning.upsert({ where: { termId_normalizedTranslation: { termId: term.id, normalizedTranslation } },
    create: { termId: term.id, translation: entry.translation, normalizedTranslation }, update: {} });
  return { term, meaning };
}

async function recordingFor(prisma: PrismaClient, job: AudioJob, entry: PlanEntry, voiceId: string) {
  const reserved = await prisma.$transaction(async tx => {
    const { term, meaning } = await ensureMeaning(tx, entry);
    const candidates = await tx.vocabularyRecording.findMany({ where: { meaning: { termId: term.id }, voiceId, model: ELEVEN_LABS_MODEL },
      orderBy: [{ standalone: 'desc' }, { createdAt: 'asc' }], include: { asset: true } });
    const chosen = [candidates.find(c => c.id === entry.recordingId), ...candidates].find(c => c && validReaderAsset(c.asset));
    if (chosen) {
      const recording = await tx.vocabularyRecording.upsert({ where: { meaningId_assetId: { meaningId: meaning.id, assetId: chosen.assetId } },
        create: { meaningId: meaning.id, assetId: chosen.assetId, narrationId: chosen.narrationId, standalone: chosen.standalone, voiceId, model: chosen.model }, update: {} });
      return { recording };
    }
    const key = { termId: term.id, voiceId, model: ELEVEN_LABS_MODEL };
    const previous = await tx.vocabularyAudio.findUnique({ where: { termId_voiceId_model: key }, include: { asset: true } });
    if (previous?.status === 'SUCCEEDED') {
      if (!validReaderAsset(previous.asset)) throw new ReaderReleaseError(422, 'Saved word audio is unavailable. Review the vocabulary recording before generating again.');
      const recording = await tx.vocabularyRecording.upsert({ where: { meaningId_assetId: { meaningId: meaning.id, assetId: previous.asset!.id } },
        create: { meaningId: meaning.id, assetId: previous.asset!.id, voiceId, model: ELEVEN_LABS_MODEL, standalone: true }, update: {} });
      return { recording };
    }
    if (previous && !(previous.status === 'FAILED' && previous.retryable))
      throw new ReaderReleaseError(409, previous.status === 'RUNNING' ? 'Word audio is already being generated. Wait, then check again.' : 'A previous audio request has an uncertain outcome. Review it before generating again.');
    const reservation = await tx.vocabularyAudio.upsert({ where: { termId_voiceId_model: key },
      create: { ...key, ownerJobId: job.id, status: 'RUNNING' }, update: { ownerJobId: job.id, status: 'RUNNING', errorCode: null, retryable: false } });
    return { reservation, meaningId: meaning.id, termId: term.id };
  });
  if (reserved.recording) return { recording: reserved.recording, generated: false };
  const reservation = reserved.reservation!;
  try {
    const result = await generateNarration({ text: entry.text, voiceId }, { apiKey: config.elevenLabs.apiKey });
    const written = await writeAudioAsset({ textId: `vocabulary-${reserved.termId}`, kind: 'WORD_CLIP', bytes: encodeWav(result.audio) });
    const recording = await prisma.$transaction(async tx => {
      const asset = await tx.audioAsset.create({ data: { ...written, kind: 'WORD_CLIP', mimeType: 'audio/wav', sampleRate: result.audio.sampleRate,
        channels: result.audio.channels, bitDepth: result.audio.bitsPerSample, frameCount: result.audio.frameCount, state: 'READY' } });
      await tx.vocabularyAudio.update({ where: { id: reservation.id }, data: { assetId: asset.id, status: 'SUCCEEDED' } });
      return tx.vocabularyRecording.create({ data: { meaningId: reserved.meaningId!, assetId: asset.id, standalone: true, voiceId, model: ELEVEN_LABS_MODEL } });
    });
    return { recording, generated: true };
  } catch (error) {
    await prisma.vocabularyAudio.update({ where: { id: reservation.id }, data: { status: 'FAILED',
      errorCode: error instanceof ProviderError ? error.code : 'PROVIDER_UNKNOWN_OUTCOME', retryable: error instanceof ProviderError && !error.possibleCharge } });
    throw error;
  }
}

// Each paid take commits separately, so a subsequent failure or restart leaves
// completed words attached. A new plan will only request the remaining words.
async function generateWordClips(prisma: PrismaClient, job: AudioJob, payload: VocabularyAudioPayload) {
  const draft = await inspectReaderDraft(prisma, job.textId);
  const { alignmentId, draftVersion, voiceId } = payload;
  const stale = () => new ReaderReleaseError(409, 'The draft changed. Check vocabulary audio again.');
  if (draft.workspace.currentAlignmentId !== alignmentId || draft.workspace.draftVersion !== draftVersion) throw stale();
  let generatedCount = 0;
  for (const entry of payload.entries) {
    if (entry.assetId) continue;
    const context = wordContext(draft, entry.entryId);
    if (context.info.savedAssetId || context.info.word !== entry.text) throw stale();
    if (context.info.speechUnavailable) throw new ReaderReleaseError(422, context.info.speechUnavailable);
    const version = draftVersion + generatedCount;
    const current = { textId: job.textId, currentAlignmentId: alignmentId, draftVersion: version };
    const renewed = await prisma.audioJob.updateMany({ where: { id: job.id, status: 'RUNNING', workspace: current },
      data: { leaseUntil: new Date(Date.now() + 5 * 60 * 1000) } });
    if (!renewed.count) throw stale();
    const { audio } = await generateNarration({ text: entry.text, voiceId }, { apiKey: config.elevenLabs.apiKey }).catch(error => {
      if (!(error instanceof ProviderError)) throw error;
      const warning = error.possibleCharge ? ' Check ElevenLabs history before trying again.' : '';
      const saved = generatedCount ? ' Completed recordings are saved. Review the remaining words before continuing.' : '';
      throw new ProviderError(error.code, `“${entry.text}”: ${error.message}${warning}${saved}`,
        !generatedCount && error.retryable && !error.possibleCharge, error.possibleCharge);
    });
    await prisma.$transaction(async tx => {
      await lockText(tx, job.textId);
      const active = await tx.audioJob.findFirst({ where: { id: job.id, status: 'RUNNING' },
        select: { workspace: { select: { currentAlignmentId: true, draftVersion: true } } } });
      if (!active || active.workspace.currentAlignmentId !== alignmentId) throw stale();
      // An edit in another tab can finish while ElevenLabs is speaking. Keep
      // this paid result only if its original selection is still unfilled.
      if (active.workspace.draftVersion !== version) {
        const fresh = wordContext(await inspectReaderDraft(tx, job.textId), entry.entryId);
        if (fresh.info.savedAssetId || fresh.info.sourceAssetId !== context.info.sourceAssetId ||
          fresh.entry.occurrenceId !== context.entry.occurrenceId || fresh.entry.endOccurrenceId !== context.entry.endOccurrenceId ||
          fresh.info.word !== entry.text) throw stale();
      }
      const asset = await createClip(tx, job.textId, audio);
      await attachWordClip(tx, context, asset.id, { mode: 'speech', independent: true, pronunciation: entry.text, voiceId, jobId: job.id });
    }).catch(error => {
      const reason = error instanceof ReaderReleaseError ? error.message : 'Unable to save the recording.';
      throw new ProviderError('PROVIDER_UNKNOWN_OUTCOME',
        `“${entry.text}” was generated but could not be attached. ${reason} Check ElevenLabs history before paying for another take.`, false, true);
    });
    generatedCount++;
  }
  await completeJob(prisma, job.id, { resultId: JSON.stringify({ generatedCount, reusedCount: payload.entries.length - generatedCount }) });
}

export async function runGenerateVocabularyJob(prisma: PrismaClient, job: AudioJob) {
  const payload = job.requestPayload as unknown as VocabularyAudioPayload | WordPreview;
  try {
    if (payload.source === 'word-preview') {
      await generateWordPreview(prisma, job, payload);
      return;
    }
    if (payload.mode === 'same_voice' || payload.mode === 'selected_voice') {
      await generateWordClips(prisma, job, payload);
      return;
    }
    if (payload.source === 'sentences') {
      await prisma.$transaction(async tx => {
        await lockText(tx, job.textId);
        const draft = await inspectReaderDraft(tx, job.textId);
        if (draft.workspace.currentAlignmentId !== payload.alignmentId || draft.workspace.draftVersion !== payload.draftVersion)
          throw new ReaderReleaseError(409, 'The draft changed. Check vocabulary audio again.');
        if (!draft.sentenceOnly && payload.mode !== 'cut') throw new ReaderReleaseError(409, 'Sentence recordings changed. Check vocabulary audio again.');
        const extractedCount = draft.missingClipOccurrenceIds.length;
        await extractMissingClips(tx, draft);
        await tx.textWorkspace.update({ where: { textId: job.textId }, data: { draftVersion: { increment: 1 } } });
        await completeJob(tx, job.id, { resultId: JSON.stringify({ generatedCount: 0, extractedCount, reusedCount: payload.entries.length - extractedCount }) });
      }, { timeout: 60000 });
      return;
    }
    const workspace = await prisma.textWorkspace.findUniqueOrThrow({ where: { textId: job.textId } });
    if (workspace.currentAlignmentId !== payload.alignmentId || workspace.draftVersion !== payload.draftVersion)
      throw new ReaderReleaseError(409, 'The draft changed. Check vocabulary audio again.');
    const prepared: { entryId: string; recordingId: string }[] = [];
    let generatedCount = 0;
    for (const entry of payload.entries) {
      if (entry.assetId && !entry.recordingId) continue; // Keep an explicitly edited occurrence.
      // Each provider request is bounded to two minutes. Renew between words
      // so long batches stay live while crashed dispatches can be surfaced.
      await prisma.audioJob.update({ where: { id: job.id }, data: { leaseUntil: new Date(Date.now() + 5 * 60 * 1000) } });
      const result = await recordingFor(prisma, job, entry, payload.voiceId);
      if (result.generated) generatedCount++;
      prepared.push({ entryId: entry.entryId, recordingId: result.recording.id });
    }
    await prisma.$transaction(async tx => {
      await lockText(tx, job.textId);
      const current = await tx.textWorkspace.findUniqueOrThrow({ where: { textId: job.textId } });
      if (current.currentAlignmentId !== payload.alignmentId || current.draftVersion !== payload.draftVersion)
        throw new ReaderReleaseError(409, 'The draft changed. Audio is saved in the vocabulary library; check again to attach it.');
      for (const entry of prepared) await tx.textVocabularyEntry.update({ where: { id: entry.entryId }, data: { recordingId: entry.recordingId } });
      await tx.textWorkspace.update({ where: { textId: job.textId }, data: { draftVersion: { increment: 1 } } });
      await completeJob(tx, job.id, { resultId: JSON.stringify({ generatedCount, reusedCount: payload.entries.length - generatedCount }) });
    });
  } catch (error) {
    await failJob(prisma, job.id, { code: error instanceof ProviderError ? error.code : 'VOCABULARY_AUDIO_FAILED',
      message: error instanceof Error ? error.message : 'Unable to prepare word audio', retryable: error instanceof ProviderError && error.retryable });
  }
}
