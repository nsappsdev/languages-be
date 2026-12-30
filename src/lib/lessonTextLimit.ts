import type { Prisma } from '@prisma/client';
import { z } from 'zod';

export const DEFAULT_LESSON_TEXT_LIMIT = 5000;
export const MAX_LESSON_TEXT_LIMIT = 20_000;

export const lessonTextSchema = z.string().min(1).refine(text => text.trim().length > 0, 'Text cannot be blank');

export class LessonTextLimitError extends Error {
  constructor(limit: number) {
    super(`Each lesson text can contain up to ${limit} characters. Change the limit in Admin Settings.`);
  }
}

export async function validateLessonText(db: Prisma.TransactionClient, text: string) {
  const settings = await db.appSettings.findUnique({
    where: { id: 'global' },
    select: { maxLessonTextCharacters: true, lessonSplitPunctuation: true },
  });
  const limit = settings?.maxLessonTextCharacters ?? DEFAULT_LESSON_TEXT_LIMIT;
  if (text.length > limit) throw new LessonTextLimitError(limit);
  return settings;
}
