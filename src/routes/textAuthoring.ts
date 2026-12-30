import { Response, Router } from 'express';
import { z } from 'zod';
import { authenticate, AuthenticatedRequest } from '../middleware/authenticate';
import { prisma } from '../lib/prisma';
import { config } from '../config';
import { ensureWorkspace, recoverSentenceEnds, saveContentRevision } from '../lib/textWorkspaces';
import { restoreVocabulary } from '../lib/restoreVocabulary';
import { importVocabulary, setSelection, setTranslations } from '../lib/textVocabulary';
import { Prisma, VocabularyAudioMode } from '@prisma/client';
import { inspectReaderDraft, ReaderReleaseError } from '../lib/readerRelease';
import { createOrReplayJob, requeueJob, JobConflictError } from '../lib/audioJobs';
import { TextWorkspaceError } from '../lib/textWorkspaces';
import { lockText } from '../lib/authoringTransaction';
import { requestVocabularyAudio, vocabularyAudioPlan } from '../lib/standaloneVocabulary';
import { requestWordPreview, saveWordAudio, wordAudioInfo } from '../lib/wordAudioEditor';
import { automaticSentenceEnds, splitSentences } from '../lib/sentenceSegmentation';
import { sentenceAudioState, SentenceRecording } from '../lib/sentenceNarration';
import { saveSentencePlan } from '../lib/textMap';
import { refreshDraftTimings } from '../lib/draftTimingRepair';
import { lessonTextSchema, LessonTextLimitError, MAX_LESSON_TEXT_LIMIT } from '../lib/lessonTextLimit';

const router = Router();
const run = (handler: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  (req: AuthenticatedRequest, res: Response) => { void handler(req, res).catch(error => errorResponse(res, error)); };

function requireAdmin(req: AuthenticatedRequest, res: Response): boolean {
  if (!req.user) {
    res.status(401).json({ message: 'Unauthorized' });
    return false;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({ message: 'Forbidden' });
    return false;
  }
  return true;
}

async function loadTextContext(lessonId: string, textId: string) {
  const item = await prisma.lessonItem.findFirst({ where: { id: textId, lessonId, archivedAt: null, lesson: { archivedAt: null } }, select: { id: true, lessonId: true } });
  if (!item) return null;
  await ensureWorkspace(prisma, textId);
  const workspace = await refreshDraftTimings(prisma, textId);
  return { item, workspace };
}

function errorResponse(res: Response, error: unknown) {
  if (error instanceof ReaderReleaseError) return res.status(error.status).json({ message: error.message, ...error.details });
  if (error instanceof LessonTextLimitError) return res.status(400).json({ message: error.message });
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034') return res.status(409).json({ message: 'Text changed while saving. Reload and try again.' });
  if (error instanceof TextWorkspaceError) {
    return res.status(404).json({ message: error.message, code: error.code });
  }
  if (error instanceof JobConflictError) {
    return res.status(409).json({ message: error.message });
  }
  console.error('Text authoring route error', error);
  return res.status(500).json({ message: 'Internal error' });
}

router.get(
  '/admin/lessons/:lessonId/texts/:textId',
  authenticate,
  run(async (req: AuthenticatedRequest, res) => {
    if (!requireAdmin(req, res)) return;
    const context = await loadTextContext(req.params.lessonId, req.params.textId);
    if (!context) return res.status(404).json({ message: 'Text not found' });

    const [contentRevision, narration, alignment, activeJob, vocabularyJob, latestJob, settings] = await Promise.all([
      context.workspace.currentContentRevisionId
        ? prisma.textContentRevision.findUnique({ where: { id: context.workspace.currentContentRevisionId } })
        : null,
      context.workspace.currentNarrationId
        ? prisma.textNarration.findUnique({ where: { id: context.workspace.currentNarrationId } })
        : null,
      context.workspace.currentAlignmentId
        ? prisma.textAlignment.findUnique({ where: { id: context.workspace.currentAlignmentId } })
        : null,
      prisma.audioJob.findFirst({ where: { textId: context.item.id, kind: 'GENERATE_NARRATION', status: { in: ['QUEUED', 'RUNNING'] } } }),
      prisma.audioJob.findFirst({ where: { textId: context.item.id, kind: 'GENERATE_VOCABULARY', status: { in: ['QUEUED', 'RUNNING'] } }, select: { id: true, requestPayload: true } }),
      prisma.audioJob.findFirst({ where: { textId: context.item.id, kind: 'GENERATE_NARRATION' }, orderBy: { createdAt: 'desc' } }),
      prisma.appSettings.findUnique({ where: { id: 'global' }, select: { lessonSplitPunctuation: true } }),
    ]);
    const lastRequest = (activeJob ?? latestJob)?.requestPayload as { contentRevisionId?: string; sentenceEndOffsets?: number[]; voiceId?: string } | undefined;

    const ends = context.workspace.sentenceEndOffsets as number[] | null ??
      (contentRevision ? await recoverSentenceEnds(prisma, contentRevision, !!narration, lastRequest) : undefined);
    const savedSentences = (narration?.requestSettings as { sentences?: SentenceRecording[] } | null)?.sentences;
    const useSaved = narration?.contentRevisionId === contentRevision?.id ? savedSentences : undefined;
    // A failed batch can leave new recordings and errors outside the last saved narration.
    const requestVoice = lastRequest?.voiceId;
    const sentenceState = contentRevision && (!useSaved || latestJob?.status === 'FAILED')
      ? await sentenceAudioState(prisma, context.item.id, contentRevision.text, contentRevision.sourceLanguage,
        requestVoice ?? narration?.voiceId ?? config.elevenLabs.defaultVoiceId, ends) : null;
    const sentences = sentenceState?.sentences.map((sentence, index) => {
      const previous = useSaved?.[index];
      if (!sentence.assetId && previous?.assetId && previous.charStart === sentence.charStart && previous.charEnd === sentence.charEnd)
        return { ...previous, generationError: sentence.generationError, requiresRegeneration: sentence.requiresRegeneration };
      return sentence;
    }) ?? useSaved ?? [];
    const activeSentences = (alignment?.contentRevisionId === contentRevision?.id ? alignment?.sentences : []) as Array<{ id: string; charStart: number; charEnd: number }>;
    const explanations = contentRevision ? await prisma.sentenceExplanation.findMany({ where: { contentRevisionId: contentRevision.id } }) : [];
    return res.json({
      text: {
        id: context.item.id,
        lessonId: context.item.lessonId,
        draftVersion: context.workspace.draftVersion,
        activeNarrationJobId: activeJob?.id ?? null,
        latestNarrationJobId: latestJob?.id ?? null,
        sentenceEndOffsets: ends,
        automaticSentenceEndOffsets: contentRevision
          ? automaticSentenceEnds(contentRevision.text, contentRevision.sourceLanguage, settings?.lessonSplitPunctuation) : undefined,
        sentences,
        sentenceExplanations: activeSentences.flatMap(sentence => {
          const saved = explanations.find(item => item.charStart === sentence.charStart && item.charEnd === sentence.charEnd);
          return saved ? [{ sentenceId: sentence.id, charStart: sentence.charStart, charEnd: sentence.charEnd,
            explanation: saved.explanation, showToLearners: saved.showToLearners }] : [];
        }),
        timingRepairAvailable: Boolean(narration && alignment?.status === 'NEEDS_REVIEW'),
        activeVocabularyJobId: (vocabularyJob?.requestPayload as {source?: string})?.source === 'word-preview' ? null : vocabularyJob?.id ?? null,
        contentRevision,
        narration: narration
          ? {
              id: narration.id,
              assetId: narration.assetId,
              provider: narration.provider,
              model: narration.model,
              voiceId: narration.voiceId,
              createdAt: narration.createdAt,
              sentences: (narration.requestSettings as { sentences?: SentenceRecording[] }).sentences ?? [],
            }
          : null,
        alignmentSummary: alignment ? { id: alignment.id, status: alignment.status } : null,
        audioGenerationConfigured: Boolean(config.elevenLabs.apiKey && config.elevenLabs.defaultVoiceId),
      },
    });
  }),
);

const contentRevisionSchema = z.object({
  text: lessonTextSchema,
  sourceLanguage: z.string().min(2).max(10).default('en'),
  expectedDraftVersion: z.number().int().nonnegative().optional(),
  sentenceEndOffsets: z.array(z.number().int().positive()).min(1).max(MAX_LESSON_TEXT_LIMIT).optional(),
});

router.post(
  '/admin/lessons/:lessonId/texts/:textId/content-revisions',
  authenticate,
  run(async (req: AuthenticatedRequest, res) => {
    if (!requireAdmin(req, res)) return;
    const context = await loadTextContext(req.params.lessonId, req.params.textId);
    if (!context) return res.status(404).json({ message: 'Text not found' });

    const parsed = contentRevisionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: 'Invalid payload', issues: parsed.error.flatten() });
    }

    const result = await saveContentRevision(prisma, {
      textId: context.item.id,
      actorId: req.user!.id,
      ...parsed.data,
    });

    return res.status(result.isNoOp ? 200 : 201).json({
      revision: result.revision,
      textVersion: result.workspace.draftVersion,
      invalidation: result.isNoOp ? null : { narration: true, alignment: true, clips: true },
    });
  }),
);

router.put('/admin/lessons/:lessonId/texts/:textId/sentences', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const context = await loadTextContext(req.params.lessonId, req.params.textId);
  if (!context) return res.status(404).json({ message: 'Text not found' });
  const parsed = z.object({ contentRevisionId: z.string(), expectedDraftVersion: z.number().int(), sentenceEndOffsets: z.array(z.number().int().positive()).min(1).max(MAX_LESSON_TEXT_LIMIT) }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Provide the current text version and sentence boundaries.' });
  await prisma.$transaction(async tx => {
    await lockText(tx, context.item.id);
    const current = await tx.textWorkspace.findUniqueOrThrow({ where: { textId: context.item.id } });
    if (current.currentContentRevisionId !== parsed.data.contentRevisionId || current.draftVersion !== parsed.data.expectedDraftVersion)
      throw new ReaderReleaseError(409, 'The text changed. Reload before saving sentences.');
    if (await tx.audioJob.findFirst({ where: { textId: context.item.id, status: { in: ['QUEUED', 'RUNNING'] } } }))
      throw new ReaderReleaseError(409, 'Wait for audio generation before changing sentences.');
    const revision = await tx.textContentRevision.findUniqueOrThrow({ where: { id: current.currentContentRevisionId } });
    await saveSentencePlan(tx, revision, parsed.data.sentenceEndOffsets);
  });
  return res.json({ saved: true });
}));

router.put('/admin/lessons/:lessonId/texts/:textId/sentences/:sentenceId/explanation', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const parsed = z.object({
    contentRevisionId: z.string().min(1), expectedDraftVersion: z.number().int().positive(),
    sentenceId: z.string().regex(/^sentence-\d+$/), explanation: z.string().max(5000),
    showToLearners: z.boolean().default(false),
  }).strict().safeParse(req.body);
  if (!parsed.success || parsed.data.sentenceId !== req.params.sentenceId)
    return res.status(400).json({ message: 'Provide a current sentence and explanation (up to 5000 characters).' });
  const context = await loadTextContext(req.params.lessonId, req.params.textId);
  if (!context) return res.status(404).json({ message: 'Text not found' });
  const result = await prisma.$transaction(async tx => {
    await lockText(tx, context.item.id);
    const workspace = await tx.textWorkspace.findUniqueOrThrow({ where: { textId: context.item.id } });
    if (workspace.currentContentRevisionId !== parsed.data.contentRevisionId || workspace.draftVersion !== parsed.data.expectedDraftVersion)
      throw new ReaderReleaseError(409, 'The text changed. Reload before saving the explanation.');
    const alignment = workspace.currentAlignmentId ? await tx.textAlignment.findFirst({ where: { id: workspace.currentAlignmentId, textId: context.item.id, contentRevisionId: parsed.data.contentRevisionId } }) : null;
    const sentences = (alignment?.sentences ?? []) as Array<{ id: string; charStart: number; charEnd: number }>;
    const sentence = sentences.find(item => item.id === parsed.data.sentenceId);
    if (!sentence) throw new ReaderReleaseError(422, 'Sentence changed. Reload before saving the explanation.');
    const key = { contentRevisionId_charStart_charEnd: { contentRevisionId: parsed.data.contentRevisionId, charStart: sentence.charStart, charEnd: sentence.charEnd } };
    const explanation = parsed.data.explanation.trim();
    if (!explanation) {
      await tx.sentenceExplanation.deleteMany({ where: key.contentRevisionId_charStart_charEnd });
      return null;
    }
    const data = { explanation, showToLearners: parsed.data.showToLearners };
    return tx.sentenceExplanation.upsert({ where: key, create: { ...key.contentRevisionId_charStart_charEnd, ...data }, update: data });
  });
  return res.json({ sentenceId: parsed.data.sentenceId, explanation: result?.explanation ?? null, showToLearners: result?.showToLearners ?? false });
}));

const narrationJobSchema = z.object({
  contentRevisionId: z.string().min(1),
  voiceProfileId: z.string().min(1).optional(),
  sentenceEndOffsets: z.array(z.number().int().positive()).min(1).max(MAX_LESSON_TEXT_LIMIT).optional(),
  sentenceIndex: z.number().int().nonnegative().optional(),
  regenerateSentenceIndex: z.number().int().nonnegative().optional(),
  expectedDraftVersion: z.number().int().positive().optional(),
});

router.post(
  '/admin/lessons/:lessonId/texts/:textId/narration-jobs',
  authenticate,
  run(async (req: AuthenticatedRequest, res) => {
    if (!requireAdmin(req, res)) return;
    const context = await loadTextContext(req.params.lessonId, req.params.textId);
    if (!context) return res.status(404).json({ message: 'Text not found' });

    if (!config.elevenLabs.apiKey || !config.elevenLabs.defaultVoiceId) {
      return res.status(503).json({
        message: 'Narration generation is not configured on this server.',
        code: 'AUDIO_GENERATION_NOT_CONFIGURED',
      });
    }

    const idempotencyKey = req.header('Idempotency-Key');
    if (!idempotencyKey) {
      return res.status(400).json({ message: 'Idempotency-Key header is required' });
    }

    const parsed = narrationJobSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: 'Invalid payload', issues: parsed.error.flatten() });
    }

    if (context.workspace.currentContentRevisionId !== parsed.data.contentRevisionId) {
      return res.status(409).json({ message: 'contentRevisionId is not the current saved revision for this text' });
    }

    if (parsed.data.sentenceIndex !== undefined && parsed.data.regenerateSentenceIndex !== undefined)
      return res.status(400).json({ message: 'Choose either generate or regenerate for one sentence.' });


    try {
      const { job, replay } = await prisma.$transaction(async tx => {
        await lockText(tx, context.item.id);
        const workspace = await tx.textWorkspace.findUniqueOrThrow({ where: { textId: context.item.id } });
        if (workspace.currentContentRevisionId !== parsed.data.contentRevisionId)
          throw new ReaderReleaseError(409, 'Text changed. Save again before generating narration.');
        const revision = await tx.textContentRevision.findUniqueOrThrow({ where: { id: parsed.data.contentRevisionId } });
        let sentences;
        const endOffsets = parsed.data.sentenceEndOffsets ?? workspace.sentenceEndOffsets as number[] | undefined ?? undefined;
        try { sentences = splitSentences(revision.text, revision.sourceLanguage, endOffsets); }
        catch (error) { throw new ReaderReleaseError(422, (error as Error).message); }
        if ([parsed.data.sentenceIndex, parsed.data.regenerateSentenceIndex].some(index => index !== undefined && index >= sentences.length))
          throw new ReaderReleaseError(422, 'Choose a sentence from the current text.');
        const existing = await tx.audioJob.findUnique({ where: { textId_kind_idempotencyKey: {
          textId: context.item.id, kind: 'GENERATE_NARRATION', idempotencyKey,
        } } });
        if (!existing && parsed.data.expectedDraftVersion !== undefined && workspace.draftVersion !== parsed.data.expectedDraftVersion)
          throw new ReaderReleaseError(409, 'The text changed. Reload before preparing sentence audio.');
        if (!existing) await saveSentencePlan(tx, revision, endOffsets ?? sentences.map((span, index) => index === sentences.length - 1 ? revision.text.length : span.charEnd));
        // Preserve the text's voice across edits, including partially recorded drafts.
        const previous = existing ?? await tx.audioJob.findFirst({
          where: { textId: context.item.id, kind: 'GENERATE_NARRATION' },
          orderBy: { createdAt: 'desc' }, select: { requestPayload: true },
        });
        const voiceId = parsed.data.voiceProfileId ?? (previous?.requestPayload as { voiceId?: string })?.voiceId
          ?? config.elevenLabs.defaultVoiceId;
        const result = await createOrReplayJob(tx, {
          textId: context.item.id, kind: 'GENERATE_NARRATION', actorId: req.user!.id, idempotencyKey,
          requestPayload: { ...parsed.data, voiceId, generationMode: 'sentences', sentenceEndOffsets: endOffsets ?? sentences.map((span, index) => index === sentences.length - 1 ? revision.text.length : span.charEnd) },
          reservedCharacters: (parsed.data.sentenceIndex ?? parsed.data.regenerateSentenceIndex) === undefined
            ? revision.text.length : sentences[(parsed.data.sentenceIndex ?? parsed.data.regenerateSentenceIndex)!].text.length,
        });
        if (!result.replay) await tx.textWorkspace.update({ where: { textId: context.item.id }, data: {
          approvedTextReleaseId: null, draftVersion: { increment: 1 },
        } });
        return result;
      });
      return res.status(202).json({ job: { id: job.id, status: job.status }, replay });
    } catch (error) {
      return errorResponse(res, error);
    }
  }),
);

router.post('/admin/lessons/:lessonId/texts/:textId/timing-repair-jobs', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const context = await loadTextContext(req.params.lessonId, req.params.textId);
  if (!context) return res.status(404).json({ message: 'Text not found' });
  const parsed = z.object({ contentRevisionId: z.string().min(1), expectedDraftVersion: z.number().int().nonnegative(),
    sentenceIndex: z.number().int().nonnegative().optional() }).strict().safeParse(req.body);
  const idempotencyKey = req.header('Idempotency-Key');
  if (!parsed.success || !idempotencyKey) return res.status(400).json({ message: 'Provide the current draft and an Idempotency-Key.' });
  const result = await prisma.$transaction(async tx => {
    await lockText(tx, context.item.id);
    const current = await tx.textWorkspace.findUniqueOrThrow({ where: { textId: context.item.id } });
    const existing = await tx.audioJob.findUnique({ where: { textId_kind_idempotencyKey: { textId: context.item.id, kind: 'GENERATE_NARRATION', idempotencyKey } } });
    if (!existing && (current.currentContentRevisionId !== parsed.data.contentRevisionId || current.draftVersion !== parsed.data.expectedDraftVersion))
      throw new ReaderReleaseError(409, 'The text changed. Reload before repairing timings.');
    const narration = await tx.textNarration.findUnique({ where: { id: current.currentNarrationId ?? '' } });
    if (!narration) throw new ReaderReleaseError(422, 'There is no saved recording to repair.');
    const sentences = (narration.requestSettings as {sentences?: unknown[]}).sentences;
    if (parsed.data.sentenceIndex !== undefined && (!sentences || parsed.data.sentenceIndex >= sentences.length))
      throw new ReaderReleaseError(422, 'Choose a sentence from the saved recording.');
    return createOrReplayJob(tx, { textId: context.item.id, kind: 'GENERATE_NARRATION', actorId: req.user!.id, idempotencyKey,
      requestPayload: { ...parsed.data, voiceId: narration.voiceId, generationMode: 'sentences', repairOnly: true } });
  });
  return res.status(202).json({ job: { id: result.job.id, status: result.job.status }, replay: result.replay });
}));

const clipPath = '/admin/lessons/:lessonId/texts/:textId/vocabulary/:entryId/clip';
const version = z.number().int().positive();
const saveClipSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('trim'), expectedDraftVersion: version, startSample: z.number().int().nonnegative(), endSample: z.number().int().positive() }).strict(),
  z.object({ mode: z.literal('speech'), expectedDraftVersion: version, jobId: z.string().min(1) }).strict(),
]);
router.get(clipPath, authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { lessonId, textId, entryId } = req.params;
  if (!await loadTextContext(lessonId, textId)) return res.status(404).json({ message: 'Text not found' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(await wordAudioInfo(prisma, textId, entryId));
}));
router.post(clipPath + '/previews', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { lessonId, textId, entryId } = req.params;
  if (!await loadTextContext(lessonId, textId)) return res.status(404).json({ message: 'Text not found' });
  const parsed = z.object({ expectedDraftVersion: version, pronunciation: z.string().trim().min(1).max(300),
    voiceId: z.string().min(1).max(200).optional() }).strict().safeParse(req.body);
  const key = req.header('Idempotency-Key');
  if (!parsed.success || !key || key.length > 200) return res.status(400).json({ message: 'Provide a pronunciation of 1–300 characters, draft version and request key.' });
  const { job, replay } = await requestWordPreview(prisma, textId, entryId, req.user!.id, key,
    parsed.data.expectedDraftVersion, parsed.data.pronunciation, parsed.data.voiceId);
  return res.status(202).json({ job: { id: job.id, status: job.status }, replay });
}));
router.put(clipPath, authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { lessonId, textId, entryId } = req.params;
  if (!await loadTextContext(lessonId, textId)) return res.status(404).json({ message: 'Text not found' });
  const parsed = saveClipSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Provide a valid cut or generated preview.' });
  return res.json(await saveWordAudio(prisma, textId, entryId, parsed.data));
}));

router.get('/admin/lessons/:lessonId/texts/:textId/vocabulary/audio-plan', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const context = await loadTextContext(req.params.lessonId, req.params.textId);
  if (!context) return res.status(404).json({ message: 'Text not found' });
  res.setHeader('Cache-Control', 'private, no-store');
  return res.json(await vocabularyAudioPlan(prisma, context.item.id, req.query.useDefaults === 'true'));
}));

router.post('/admin/lessons/:lessonId/texts/:textId/vocabulary/audio-jobs', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const context = await loadTextContext(req.params.lessonId, req.params.textId);
  if (!context) return res.status(404).json({ message: 'Text not found' });
  const parsed = z.object({ expectedDraftVersion: z.number().int().nonnegative(),
    expectedMode: z.nativeEnum(VocabularyAudioMode).optional(), expectedVoiceId: z.string().min(1).max(200).optional(),
  }).strict().safeParse(req.body);
  const key = req.header('Idempotency-Key');
  if (!parsed.success || !key || key.length > 200) return res.status(400).json({ message: 'Provide the draft version and an Idempotency-Key header.' });
  const { job, replay } = await requestVocabularyAudio(prisma, context.item.id, req.user!.id, key, parsed.data);
  return res.status(202).json({ job: { id: job.id, status: job.status }, replay });
}));

router.get('/admin/audio-jobs/:jobId', authenticate, run(async (req: AuthenticatedRequest, res) => {
  if (!requireAdmin(req, res)) return;
  const job = await prisma.audioJob.findUnique({ where: { id: req.params.jobId } });
  if (!job) return res.status(404).json({ message: 'Job not found' });
  return res.json({
    job: {
      id: job.id,
      textId: job.textId,
      kind: job.kind,
      status: job.status,
      attempt: job.attempt,
      resultAssetId: job.resultAssetId,
      resultId: job.resultId,
      error: job.errorCode ? { code: job.errorCode, message: job.errorMessage, retryable: job.retryable } : null,
    },
  });
}));

router.post('/admin/audio-jobs/:jobId/retry', authenticate, run(async (req: AuthenticatedRequest, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const job = await requeueJob(prisma, req.params.jobId);
    return res.status(202).json({ job: { id: job.id, status: job.status } });
  } catch (error) {
    return errorResponse(res, error);
  }
}));

router.get(
  '/admin/lessons/:lessonId/texts/:textId/occurrences',
  authenticate,
  run(async (req: AuthenticatedRequest, res) => {
    if (!requireAdmin(req, res)) return;
    const context = await loadTextContext(req.params.lessonId, req.params.textId);
    if (!context) return res.status(404).json({ message: 'Text not found' });

    const alignmentId = String(req.query.alignmentId ?? context.workspace.currentAlignmentId ?? '');
    if (!alignmentId) {
      return res.status(404).json({ message: 'No alignment available yet for this text' });
    }
    const draft = await inspectReaderDraft(prisma, context.item.id);
    const { alignment } = draft;
    if (alignmentId !== alignment?.id || alignment.textId !== context.item.id) {
      const previous = await prisma.textAlignment.findFirst({ where: { id: alignmentId, textId: context.item.id }, select: { id: true } });
      if (!previous) return res.status(404).json({ message: 'Alignment not found for this text' });
      return res.status(409).json({ message: 'Text alignment changed. Reload the text.' });
    }
    const entryByOccurrence = new Map(draft.entries.map((entry) => [entry.occurrenceId, entry]));

    return res.json({
      alignmentId,
      draftVersion: draft.workspace.draftVersion,
      status: alignment.status,
      sentences: alignment.sentences,
      occurrences: alignment.occurrences.map((occurrence) => {
        const entry = entryByOccurrence.get(occurrence.id);
        return {
          id: occurrence.id,
          ordinal: occurrence.ordinal,
          text: occurrence.surfaceText,
          charStart: occurrence.charStart,
          charEnd: occurrence.charEnd,
          sentenceId: occurrence.sentenceId,
          speechStartSample: occurrence.speechStartSample,
          speechEndSample: occurrence.speechEndSample,
          cutStartSample: occurrence.cutStartSample,
          cutEndSample: occurrence.cutEndSample,
          mappingStatus: occurrence.mappingStatus,
          entryId: entry?.id ?? null,
          endOccurrenceId: entry?.endOccurrenceId ?? null,
          selected: entry?.selected ?? false,
          translations: entry?.translations ?? [],
          clipAssetId: entry ? draft.clips.get(entry.id)?.asset.id ?? null : null,
        };
      }),
    });
  }),
);

const selectionSchema = z.object({
  expectedDraftVersion: z.number().int().positive().optional(),
  alignmentId: z.string().min(1),
  changes: z
    .array(z.object({ occurrenceId: z.string().min(1), endOccurrenceId: z.string().min(1).nullable().optional(), selected: z.boolean() }))
    .min(1)
    .max(100),
});

router.patch(
  '/admin/lessons/:lessonId/texts/:textId/selection',
  authenticate,
  run(async (req: AuthenticatedRequest, res) => {
    if (!requireAdmin(req, res)) return;
    const context = await loadTextContext(req.params.lessonId, req.params.textId);
    if (!context) return res.status(404).json({ message: 'Text not found' });

    const parsed = selectionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: 'Invalid payload', issues: parsed.error.flatten() });
    }

    try {
      const entries = await setSelection(prisma, {
        textId: context.item.id,
        alignmentId: parsed.data.alignmentId,
        changes: parsed.data.changes,
        expectedDraftVersion: parsed.data.expectedDraftVersion,
      });
      return res.json({ entries });
    } catch (error) {
      return errorResponse(res, error);
    }
  }),
);

const importSchema = z.object({
  alignmentId: z.string().min(1),
  expectedDraftVersion: z.number().int().positive(),
  entries: z.array(z.object({
    occurrenceId: z.string().min(1),
    endOccurrenceId: z.string().min(1).nullable().optional(),
    translation: z.string().trim().min(1).max(2000),
  }).strict()).min(1),
}).strict();

router.post('/admin/lessons/:lessonId/texts/:textId/vocabulary/import', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const context = await loadTextContext(req.params.lessonId, req.params.textId);
  if (!context) return res.status(404).json({ message: 'Text not found' });
  const parsed = importSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Invalid import. Supply words or phrases with Armenian translations.', issues: parsed.error.flatten() });
  const entries = await importVocabulary(prisma, { textId: context.item.id, ...parsed.data });
  return res.json({ entries, importedCount: entries.length });
}));

router.post('/admin/lessons/:lessonId/texts/:textId/vocabulary/restore', authenticate, run(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const context = await loadTextContext(req.params.lessonId, req.params.textId);
  if (!context) return res.status(404).json({ message: 'Text not found' });
  const parsed = z.object({ expectedDraftVersion: z.number().int().positive() }).strict().safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: 'Refresh the draft before restoring vocabulary.' });
  return res.json(await restoreVocabulary(prisma, context.item.id, parsed.data.expectedDraftVersion));
}));

const translationsSchema = z.object({
  expectedDraftVersion: z.number().int().positive().optional(),
  translations: z
    .array(
      z.object({
        languageCode: z.string().min(2).max(10),
        translation: z.string().trim().min(1).max(2000),
        usageExample: z.string().max(2000).optional(),
      }),
    )
    .min(1).max(20),
});

router.patch(
  '/admin/lessons/:lessonId/texts/:textId/vocabulary/:entryId',
  authenticate,
  run(async (req: AuthenticatedRequest, res) => {
    if (!requireAdmin(req, res)) return;
    const context = await loadTextContext(req.params.lessonId, req.params.textId);
    if (!context) return res.status(404).json({ message: 'Text not found' });

    const parsed = translationsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: 'Invalid payload', issues: parsed.error.flatten() });
    }

    try {
      const entry = await setTranslations(prisma, {
        entryId: req.params.entryId,
        textId: context.item.id,
        translations: parsed.data.translations,
        expectedDraftVersion: parsed.data.expectedDraftVersion,
      });
      return res.json({ entry });
    } catch (error) {
      return errorResponse(res, error);
    }
  }),
);

router.get(
  '/admin/lessons/:lessonId/texts/:textId/readiness',
  authenticate,
  run(async (req: AuthenticatedRequest, res) => {
    if (!requireAdmin(req, res)) return;
    const context = await loadTextContext(req.params.lessonId, req.params.textId);
    if (!context) return res.status(404).json({ message: 'Text not found' });

    try {
      const { readiness } = await inspectReaderDraft(prisma, context.item.id);
      return res.json({ readiness });
    } catch (error) { return errorResponse(res, error); }
  }),
);

export { router as textAuthoringRouter };
