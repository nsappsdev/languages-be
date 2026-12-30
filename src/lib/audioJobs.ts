import crypto from 'crypto';
import { AudioJobKind, Prisma, PrismaClient } from '@prisma/client';
import { lockText } from './authoringTransaction';

/**
 * Minimal durable job lifecycle backed by the `AudioJob` Postgres table.
 * One bounded in-process worker polls for QUEUED work (see audioWorker.ts);
 * no Redis/queue microservice, per plan §7.
 */

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
        return acc;
      }, {});
  }
  return value;
}

export function computeRequestHash(payload: unknown): string {
  const canonical = JSON.stringify(sortKeysDeep(payload));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export class JobConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JobConflictError';
  }
}

type TxClient = Prisma.TransactionClient | PrismaClient;

export interface CreateOrReplayJobInput {
  textId: string;
  kind: AudioJobKind;
  actorId: string;
  idempotencyKey: string;
  requestPayload: unknown;
  reservedCharacters?: number;
}

/**
 * Same actor/kind/idempotency key + same canonical request payload returns
 * the existing job (replay). Same key + a different payload is a 409
 * conflict rather than silently mutating the original request.
 */
export async function createOrReplayJob(client: TxClient, input: CreateOrReplayJobInput) {
  const requestHash = computeRequestHash(input.requestPayload);
  const existing = await client.audioJob.findUnique({
    where: {
      textId_kind_idempotencyKey: {
        textId: input.textId,
        kind: input.kind,
        idempotencyKey: input.idempotencyKey,
      },
    },
  });
  if (existing) {
    if (existing.requestHash !== requestHash) {
      throw new JobConflictError('Idempotency key reused with a different request payload');
    }
    return { job: existing, replay: true as const };
  }

  try {
    const created = await client.audioJob.create({
      data: {
        textId: input.textId,
        kind: input.kind,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        requestPayload: input.requestPayload as Prisma.InputJsonValue,
        reservedCharacters: input.reservedCharacters ?? 0,
      },
    });
    return { job: created, replay: false as const };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const target = error.meta?.target as string[] | string | undefined;
      const targetsIdempotency = Array.isArray(target)
        ? target.includes('idempotencyKey')
        : String(target ?? '').includes('idempotencyKey');
      if (targetsIdempotency) {
        const raced = await client.audioJob.findUnique({
          where: {
            textId_kind_idempotencyKey: {
              textId: input.textId,
              kind: input.kind,
              idempotencyKey: input.idempotencyKey,
            },
          },
        });
        if (raced) {
          if (raced.requestHash !== requestHash) {
            throw new JobConflictError('Idempotency key reused with a different request payload');
          }
          return { job: raced, replay: true as const };
        }
      }
      // Otherwise this is the partial "one active GENERATE_NARRATION per text" index.
      throw new JobConflictError('Another operation of this kind is already active for this text');
    }
    throw error;
  }
}

const LEASE_MS = 2 * 60 * 1000;

/** A crashed vocabulary dispatch has an uncertain outcome and must not be retried automatically. */
export async function failExpiredVocabularyJobs(prisma: PrismaClient) {
  await prisma.$transaction(async tx => {
    const expired = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "AudioJob"
      WHERE (kind = 'GENERATE_VOCABULARY' OR (kind = 'GENERATE_NARRATION' AND "requestPayload"->>'generationMode' = 'sentences'))
      AND status = 'RUNNING' AND "leaseUntil" < NOW()
      LIMIT 50 FOR UPDATE SKIP LOCKED`;
    const ids = expired.map(job => job.id);
    if (!ids.length) return;
    await tx.audioJob.updateMany({ where: { id: { in: ids } }, data: { status: 'FAILED', leaseUntil: null,
      errorCode: 'PROVIDER_UNKNOWN_OUTCOME', errorMessage: 'Audio preparation was interrupted. Completed recordings are saved; review pending provider outcomes before trying again.', retryable: false } });
    await tx.vocabularyAudio.updateMany({ where: { ownerJobId: { in: ids }, status: 'RUNNING' },
      data: { status: 'FAILED', errorCode: 'PROVIDER_UNKNOWN_OUTCOME', retryable: false } });
    await tx.sentenceAudio.updateMany({ where: { ownerJobId: { in: ids }, status: 'RUNNING' },
      data: { status: 'FAILED', retryable: false, errorCode: 'PROVIDER_UNKNOWN_OUTCOME',
        errorMessage: 'The audio worker stopped before confirming this recording.' } });
    await tx.audioTiming.updateMany({ where: { ownerJobId: { in: ids }, repairStatus: 'CHECKING_BUDGET' },
      data: { repairStatus: 'NOT_REQUESTED', repairError: 'Usage checking was interrupted. Repair timings to check again.' } });
    await tx.audioTiming.updateMany({ where: { ownerJobId: { in: ids }, repairStatus: 'RUNNING' },
      data: { repairStatus: 'FAILED', repairError: 'Timing repair was interrupted after dispatch. Review the provider history before another paid request.' } });
  });
}

/**
 * Claims the oldest QUEUED job using `FOR UPDATE SKIP LOCKED`, so multiple
 * worker processes/replicas never dispatch the same job twice.
 */
export async function claimNextQueuedJob(prisma: PrismaClient) {
  await failExpiredVocabularyJobs(prisma);
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "AudioJob" WHERE status = 'QUEUED' ORDER BY "createdAt" ASC LIMIT 1 FOR UPDATE SKIP LOCKED
    `;
    if (!rows.length) {
      return null;
    }
    const leaseUntil = new Date(Date.now() + LEASE_MS);
    return tx.audioJob.update({
      where: { id: rows[0].id },
      data: { status: 'RUNNING', leaseUntil, attempt: { increment: 1 } },
    });
  });
}

export async function completeJob(
  client: TxClient,
  jobId: string,
  result: { resultAssetId?: string; resultId?: string },
) {
  return client.audioJob.update({
    where: { id: jobId },
    data: {
      status: 'SUCCEEDED',
      resultAssetId: result.resultAssetId,
      resultId: result.resultId,
      leaseUntil: null,
    },
  });
}

export async function failJob(
  client: TxClient,
  jobId: string,
  error: { code: string; message: string; retryable: boolean },
) {
  return client.audioJob.update({
    where: { id: jobId },
    data: {
      status: 'FAILED',
      errorCode: error.code,
      errorMessage: error.message,
      retryable: error.retryable,
      leaseUntil: null,
    },
  });
}

/** Explicit retry of a provider-declared safe failure. Never retries an unknown charge outcome. */
export async function requeueJob(prisma: PrismaClient, jobId: string) {
  return prisma.$transaction(async tx => {
    const reference = await tx.audioJob.findUnique({ where: { id: jobId } });
    if (!reference) throw new JobConflictError('Job not found');
    await lockText(tx, reference.textId);
    const job = await tx.audioJob.findUniqueOrThrow({ where: { id: jobId } });
    if (job.status !== 'FAILED' || !job.retryable) throw new JobConflictError('Job is not in a retryable failed state');
    const workspace = await tx.textWorkspace.findUniqueOrThrow({ where: { textId: job.textId } });
    const payload = job.requestPayload as { contentRevisionId?: string; generationMode?: string };
    if (job.kind === 'GENERATE_NARRATION') {
      if (workspace.currentContentRevisionId !== payload.contentRevisionId) throw new JobConflictError('Text has changed. Generate narration for the current text.');
      const active = await tx.audioJob.findFirst({ where: { textId: job.textId, kind: job.kind, status: { in: ['QUEUED', 'RUNNING'] } } });
      if (active) throw new JobConflictError('Narration is already in progress');
      // Retain the last successful draft until replacement commits. The queued
      // job itself blocks publication, including for legacy full recordings.
      await tx.textWorkspace.update({ where: { textId: job.textId }, data: {
        approvedTextReleaseId: null, draftVersion: { increment: 1 },
      } });
    }
    if (job.kind === 'GENERATE_VOCABULARY') {
      const draft = job.requestPayload as { draftVersion: number; alignmentId: string };
      if (workspace.draftVersion !== draft.draftVersion || workspace.currentAlignmentId !== draft.alignmentId)
        throw new JobConflictError('The draft changed. Check vocabulary audio again.');
      if (await tx.audioJob.findFirst({ where: { textId: job.textId, kind: job.kind, status: { in: ['QUEUED', 'RUNNING'] } } }))
        throw new JobConflictError('Word audio is already being prepared.');
    }
    return tx.audioJob.update({ where: { id: jobId }, data: { status: 'QUEUED', errorCode: null, errorMessage: null } });
  });
}
