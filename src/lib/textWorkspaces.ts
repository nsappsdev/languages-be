import crypto from 'crypto';
import { Prisma, PrismaClient, TextContentRevision } from '@prisma/client';
import { lockText } from './authoringTransaction';
import { ReaderReleaseError } from './readerRelease';
import { automaticSentenceEnds, DEFAULT_LESSON_SPLIT_PUNCTUATION, revisedSentenceEnds, splitSentences } from './sentenceSegmentation';
import { ensureTextMap } from './textMap';
import { validateLessonText } from './lessonTextLimit';

export async function ensureWorkspace(prisma: PrismaClient, textId: string) {
  const workspace = await prisma.textWorkspace.findUniqueOrThrow({ where: { textId } });
  if (!workspace.currentContentRevisionId) return workspace;
  const alignment = workspace.currentAlignmentId ? await prisma.textAlignment.findUnique({ where: { id: workspace.currentAlignmentId }, include: { _count: { select: { occurrences: true } } } }) : null;
  if (alignment?.contentRevisionId === workspace.currentContentRevisionId && alignment._count.occurrences) return workspace;
  return prisma.$transaction(async tx => { await lockText(tx, textId); return ensureTextMap(tx, textId); });
}

export class TextWorkspaceError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export interface SaveContentRevisionParams {
  textId: string;
  actorId: string;
  text: string;
  sourceLanguage: string;
  expectedDraftVersion?: number;
  sentenceEndOffsets?: number[];
}

// Older versions cleared reviewed offsets when editing the source. Use the
// same recovered plan for the editor preview and the next full-text save.
export async function recoverSentenceEnds(tx: Prisma.TransactionClient, revision: TextContentRevision,
  hasNarration: boolean, request?: { contentRevisionId?: string; sentenceEndOffsets?: number[] }) {
  if (!request?.sentenceEndOffsets || !request.contentRevisionId) return;
  if (request.contentRevisionId === revision.id) return request.sentenceEndOffsets;
  if (hasNarration) return;
  const prior = await tx.textContentRevision.findFirst({ where: {
    id: request.contentRevisionId, textId: revision.textId, sourceLanguage: revision.sourceLanguage,
  } });
  if (prior) return revisedSentenceEnds(prior.text, revision.text, revision.sourceLanguage, request.sentenceEndOffsets);
}

// Also used inside lesson creation, so identities and initial text are atomic.
export async function saveContentRevisionInTransaction(tx: Prisma.TransactionClient, params: SaveContentRevisionParams) {
  const workspace = await tx.textWorkspace.upsert({ where: { textId: params.textId }, update: {}, create: { textId: params.textId } });
  if (params.expectedDraftVersion !== undefined && workspace.draftVersion !== params.expectedDraftVersion)
    throw new ReaderReleaseError(409, 'This draft changed. Reload before editing the sentence.');
  params = { ...params, sourceLanguage: params.sourceLanguage.trim().toLowerCase() };
  const textSha256 = crypto.createHash('sha256').update(params.text, 'utf8').digest('hex');
  const latest = workspace.currentContentRevisionId
    ? await tx.textContentRevision.findUnique({ where: { id: workspace.currentContentRevisionId } }) : null;
  if (latest && latest.textSha256 === textSha256 && latest.sourceLanguage === params.sourceLanguage) {
    return { revision: latest, isNoOp: true, workspace: await ensureTextMap(tx, params.textId) };
  }
  const settings = await validateLessonText(tx, params.text);
  const punctuation = settings?.lessonSplitPunctuation ?? DEFAULT_LESSON_SPLIT_PUNCTUATION;
  let ends = params.sentenceEndOffsets;
  try {
    if (!ends && latest && latest.sourceLanguage === params.sourceLanguage) {
      let previous = workspace.sentenceEndOffsets as number[] | null | undefined;
      if (!previous) {
        const lastJob = await tx.audioJob.findFirst({ where: { textId: params.textId, kind: 'GENERATE_NARRATION' },
          orderBy: { createdAt: 'desc' }, select: { requestPayload: true } });
        previous = await recoverSentenceEnds(tx, latest, !!workspace.currentNarrationId,
          lastJob?.requestPayload as { contentRevisionId?: string; sentenceEndOffsets?: number[] } | undefined);
      }
      if (!previous) {
        previous = splitSentences(latest.text, latest.sourceLanguage).map(span => span.charEnd);
        previous[previous.length - 1] = latest.text.length;
      }
      ends = revisedSentenceEnds(latest.text, params.text, params.sourceLanguage, previous, punctuation);
    }
    ends ??= automaticSentenceEnds(params.text, params.sourceLanguage, punctuation);
    splitSentences(params.text, params.sourceLanguage, ends);
  } catch (error) { throw new ReaderReleaseError(422, (error as Error).message); }
  const last = await tx.textContentRevision.findFirst({ where: { textId: params.textId }, orderBy: { sequence: 'desc' } });
  const revision = await tx.textContentRevision.create({ data: {
    textId: params.textId, sequence: (last?.sequence ?? 0) + 1, text: params.text, textSha256,
    sourceLanguage: params.sourceLanguage, authorId: params.actorId,
  } });
  // Keep the previous alignment available until ensureTextMap remaps unchanged ranges in this transaction.
  await tx.textWorkspace.update({ where: { textId: params.textId }, data: {
    currentContentRevisionId: revision.id, currentNarrationId: null, sentenceEndOffsets: ends,
    approvedTextReleaseId: null, draftVersion: { increment: 1 },
  } });
  return { revision, isNoOp: false, workspace: await ensureTextMap(tx, params.textId) };
}

export async function saveContentRevision(prisma: PrismaClient, params: SaveContentRevisionParams) {
  return prisma.$transaction(async tx => {
    await lockText(tx, params.textId);
    return saveContentRevisionInTransaction(tx, params);
  }, { timeout: 60000 });
}
