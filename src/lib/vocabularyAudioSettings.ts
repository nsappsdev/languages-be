import type { Prisma } from '@prisma/client';

/** Settings are defaults for new requests. Jobs and saved clips retain their own voice. */
export async function vocabularyAudioSettings(db: Prisma.TransactionClient) {
  const settings = await db.appSettings.findUnique({
    where: { id: 'global' }, select: { vocabularyAudioMode: true, vocabularyVoiceId: true },
  });
  const mode = settings?.vocabularyAudioMode ?? 'cut';
  return { mode, selectedVoiceId: mode === 'selected_voice' ? settings?.vocabularyVoiceId : null };
}
