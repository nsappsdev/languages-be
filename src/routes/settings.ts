import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { authenticate, AuthenticatedRequest } from '../middleware/authenticate';
import { prisma } from '../lib/prisma';
import { fontBytes, lockSettings, settingsDto } from '../lib/readerFonts';
import { ReaderReleaseError } from '../lib/readerRelease';
import { MAX_LESSON_TEXT_LIMIT } from '../lib/lessonTextLimit';
import { listElevenLabsVoices } from '../lib/elevenLabsVoices';
import { previewElevenLabsVoice } from '../lib/elevenLabsPreview';
import { MAX_NARRATION_CHARACTERS } from '../lib/elevenLabsNarration';

const router = Router();

const SETTINGS_ID = 'global';

const REPETITION_OPTIONS = [3, 5, 20] as const;
// Mobile uses the legacy deep_learning ID for Read and teaching for Deep Learning.
const READING_MODE_IDS = ['introduction', 'deep_learning', 'teaching'] as const;

const MAIN_FONT_OPTIONS = [
  'System',
  'Georgia',
  'Times New Roman',
  'Arial',
  'Helvetica Neue',
  'Courier New',
] as const;

const TRANSLATION_FONT_OPTIONS = [
  'System',
  'Noto Sans Armenian',
  'Noto Serif Armenian',
  'Mshtakan',
  'Arian AMU',
  'Arial AMU',
  'Arial',
  'Georgia',
] as const;

const modeFields = z.object({
  enabled: z.boolean(),
  displayName: z.string().trim().min(1).max(40),
  order: z.number().int().min(0).max(20),
  unknownWordEffectTypeId: z.string().min(1).max(128).optional(),
}).strict();
const repeatCount = z.number().int().min(1).max(20);
const readingModeSchema = z.discriminatedUnion('id', [
  modeFields.extend({ id: z.literal('introduction') }),
  modeFields.extend({ id: z.literal('deep_learning') }),
  modeFields.extend({
    id: z.literal('teaching'),
    unknownWordRepetitions: repeatCount,
    repeatSentenceWhenUnknownCountAtLeast: repeatCount,
    sentenceRepetitions: repeatCount,
    repeatSentenceAfterWordPractice: z.boolean().optional(),
    playbackOrder: z.enum(['word_practice_first', 'sentence_first']).optional(),
  }),
]);

const settingsFieldsSchema = z.object({
  readingModes: z.array(readingModeSchema).length(3).optional(),
  mainTextFontFamily: z.enum(MAIN_FONT_OPTIONS).optional(),
  mainTextFontSize: z.number().int().min(12).max(32).optional(),
  mainTextFontId: z.string().min(1).nullable().optional(),
  mainTextLineHeight: z.number().min(1).max(2.5).optional(),
  translationFontFamily: z.enum(TRANSLATION_FONT_OPTIONS).optional(),
  translationFontSize: z.number().int().min(6).max(24).optional(),
  translationFontId: z.string().min(1).nullable().optional(),
  translationLineHeight: z.number().min(1).max(2.5).optional(),
  translationGap: z.number().min(0).max(32).optional(),
  readingRowGap: z.number().min(0).max(48).optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
  translationFontMinSize: z.number().int().min(6).max(20).optional(),
  translationFontMaxSize: z.number().int().min(6).max(24).optional(),
  translationLetterSpacingMin: z.number().min(-2).max(4).optional(),
  translationLetterSpacingMax: z.number().min(-2).max(4).optional(),
  wordRepetitionPauseMs: z.number().int().min(0).max(3000).optional(),
  libraryRevealDelayMs: z.number().int().min(0).max(10000).optional(),
  libraryFadeDurationMs: z.number().int().min(0).max(10000).optional(),
  libraryPlaySentenceAfterMiss: z.boolean().optional(),
  libraryPlaySentenceOnLongPress: z.boolean().optional(),
  lessonSplitPunctuation: z.string().regex(/^\.,?:?;?$/, 'Choose a period and optional comma, colon or semicolon.').optional(),
  maxLessonTextCharacters: z.number().int().min(1).max(MAX_LESSON_TEXT_LIMIT).optional(),
  vocabularyAudioMode: z.enum(['cut', 'same_voice', 'selected_voice']).optional(),
  vocabularyVoiceId: z.string().trim().min(1).max(200).nullable().optional(),
  updatePolicyEnabled: z.boolean().optional(),
  latestAndroidBuildNumber: z.number().int().min(0).optional(),
  minAndroidBuildNumber: z.number().int().min(0).optional(),
  latestIosBuildNumber: z.number().int().min(0).optional(),
  minIosBuildNumber: z.number().int().min(0).optional(),
  androidStoreUrl: z.string().trim().url().or(z.literal('')).optional(),
  iosStoreUrl: z.string().trim().url().or(z.literal('')).optional(),
  updateMessage: z.string().trim().min(1).max(240).optional(),
});
const SETTINGS_BOUND_PAIRS = [
  ['translationFontMinSize', 'translationFontMaxSize'],
  ['translationLetterSpacingMin', 'translationLetterSpacingMax'],
  ['minAndroidBuildNumber', 'latestAndroidBuildNumber'],
  ['minIosBuildNumber', 'latestIosBuildNumber'],
] as const;
const updateSettingsSchema = settingsFieldsSchema.superRefine((settings, ctx) => {
  for (const [minimum, maximum] of SETTINGS_BOUND_PAIRS) {
    const min = settings[minimum];
    const max = settings[maximum];
    if (min !== undefined && max !== undefined && min > max) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [minimum],
        message: `${minimum} must be less than or equal to ${maximum}`,
      });
    }
  }
  if (!settings.readingModes) return;
  const ids = new Set(settings.readingModes.map((mode) => mode.id));
  for (const id of READING_MODE_IDS) {
    if (!ids.has(id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['readingModes'],
        message: `Missing reading mode: ${id}`,
      });
    }
  }
});


function isModeObject(mode: Prisma.JsonValue): mode is Prisma.JsonObject {
  return mode !== null && typeof mode === 'object' && !Array.isArray(mode);
}

router.get('/admin/elevenlabs/voices', authenticate, async (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ message: 'Admin access required' });
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    return res.json({ voices: await listElevenLabsVoices() });
  } catch (error) {
    if (error instanceof ReaderReleaseError) return res.status(error.status).json({ message: error.message });
    return res.status(500).json({ message: 'Failed to load voices.' });
  }
});

const previewSchema = z.object({
  voiceId: z.string().trim().min(1).max(200),
  text: z.string().trim().min(1).max(MAX_NARRATION_CHARACTERS),
}).strict();

router.post('/admin/elevenlabs/preview', authenticate, async (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ message: 'Admin access required' });
  res.setHeader('Cache-Control', 'private, no-store');
  const parsed = previewSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ message: `Choose a voice and enter 1 to ${MAX_NARRATION_CHARACTERS} characters.` });
  try {
    const { bytes, cached } = await previewElevenLabsVoice(parsed.data.voiceId, parsed.data.text);
    res.setHeader('X-Voice-Preview', cached ? 'cached' : 'generated');
    res.setHeader('Access-Control-Expose-Headers', 'X-Voice-Preview');
    return res.type('audio/wav').send(bytes);
  } catch (error) {
    if (error instanceof ReaderReleaseError) return res.status(error.status).json({ message: error.message });
    return res.status(500).json({ message: 'Could not prepare the voice preview. Check the private audio storage.' });
  }
});

router.get('/settings', authenticate, async (req: AuthenticatedRequest, res) => {
  try {
    const settings = await prisma.appSettings.upsert({
      where: { id: SETTINGS_ID },
      create: { id: SETTINGS_ID },
      update: {},
    });
    res.setHeader('Cache-Control', 'private, no-store');
    const dto = await settingsDto(prisma, settings);
    if (req.user?.role === 'admin') return res.json({ settings: dto });
    const { vocabularyVoiceId, vocabularyAudioMode, ...readerSettings } = dto;
    res.json({ settings: readerSettings });
  } catch {
    res.status(500).json({ message: 'Failed to load settings' });
  }
});

router.patch('/settings', authenticate, async (req: AuthenticatedRequest, res) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ message: 'Admin access required' });
    return;
  }

  const parsed = updateSettingsSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }

  try {
    // Validate the pair before taking the settings lock. Other edits should
    // work even if ElevenLabs is offline or the saved voice was removed.
    const { vocabularyAudioMode, vocabularyVoiceId } = parsed.data;
    if (vocabularyAudioMode === 'selected_voice') {
      if (!vocabularyVoiceId || !(await listElevenLabsVoices()).some(v => v.voiceId === vocabularyVoiceId))
        throw new ReaderReleaseError(400, 'Choose an available ElevenLabs voice for word and phrase audio.');
    } else if (vocabularyAudioMode) {
      parsed.data.vocabularyVoiceId = null;
    } else if (vocabularyVoiceId !== undefined) {
      throw new ReaderReleaseError(400, 'Send the word audio mode with the voice selection.');
    }
    const settings = await prisma.$transaction(async tx => {
      const current = await lockSettings(tx);
      const { expectedUpdatedAt, ...changes } = parsed.data;
      if (expectedUpdatedAt && current.updatedAt.toISOString() !== expectedUpdatedAt)
        throw new ReaderReleaseError(409, 'Settings changed in another session. Reload the settings before saving.');
      // A partial update must respect the saved counterparts of any bounds it changes.
      const settingsToValidate = { ...changes };
      for (const [minimum, maximum] of SETTINGS_BOUND_PAIRS) {
        if (changes[minimum] === undefined && changes[maximum] === undefined) continue;
        settingsToValidate[minimum] = changes[minimum] ?? current[minimum];
        settingsToValidate[maximum] = changes[maximum] ?? current[maximum];
      }
      const merged = updateSettingsSchema.safeParse(settingsToValidate);
      if (!merged.success) throw new ReaderReleaseError(400, merged.error.issues[0]?.message ?? 'Invalid settings');
      if (changes.readingModes) {
        // Older admin clients can save reading modes without sending the effect field.
        const storedModes = Array.isArray(current.readingModes) ? current.readingModes.filter(isModeObject) : [];
        for (const mode of changes.readingModes) {
          const previous = storedModes.find(stored => stored.id === mode.id)?.unknownWordEffectTypeId;
          if (mode.unknownWordEffectTypeId === undefined && typeof previous === 'string') {
            mode.unknownWordEffectTypeId = previous;
          }
        }
        const ids = [...new Set(changes.readingModes.flatMap(mode => mode.unknownWordEffectTypeId ? [mode.unknownWordEffectTypeId] : []))];
        if (ids.length && await tx.effectType.count({ where: { id: { in: ids } } }) !== ids.length) {
          throw new ReaderReleaseError(400, 'Choose an existing effect type for each reading mode.');
        }
      }
      for (const [field, capability] of [['mainTextFontId', 'supportsEnglish'], ['translationFontId', 'supportsArmenian']] as const) {
        const id = changes[field];
        if (!id) continue;
        const font = await tx.readerFont.findUnique({ where: { id } });
        if (!font || font.archivedAt || !fontBytes(font) || !font[capability])
          throw new ReaderReleaseError(400, `Choose an available font with ${capability === 'supportsEnglish' ? 'English' : 'Armenian'} letters.`);
      }
      // Older mobile builds keep their built-in fallback instead of receiving
      // an unregistered native family name for a new uploaded font.
      if (changes.mainTextFontId) changes.mainTextFontFamily = 'System';
      if (changes.translationFontId) changes.translationFontFamily = 'System';
      const saved = await tx.appSettings.update({ where: { id: SETTINGS_ID }, data: changes });
      return settingsDto(tx, saved);
    });
    res.json({ settings });
  } catch (error) {
    if (error instanceof ReaderReleaseError) { res.status(error.status).json({ message: error.message }); return; }
    res.status(500).json({ message: 'Failed to update settings' });
  }
});

export const SETTINGS_FONT_OPTIONS = {
  mainText: MAIN_FONT_OPTIONS,
  translationText: TRANSLATION_FONT_OPTIONS,
};

export const SETTINGS_REPETITION_OPTIONS = REPETITION_OPTIONS;

export { router as settingsRouter };
