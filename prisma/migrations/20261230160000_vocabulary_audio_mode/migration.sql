CREATE TYPE "VocabularyAudioMode" AS ENUM ('cut', 'same_voice', 'selected_voice');

ALTER TABLE "AppSettings"
  ADD COLUMN "vocabularyAudioMode" "VocabularyAudioMode" NOT NULL DEFAULT 'cut',
  ADD COLUMN "vocabularyVoiceId" TEXT,
  ADD CONSTRAINT "AppSettings_vocabulary_voice_check" CHECK (
    CASE WHEN "vocabularyAudioMode" = 'selected_voice'
      THEN "vocabularyVoiceId" IS NOT NULL AND length(trim("vocabularyVoiceId")) > 0
      ELSE "vocabularyVoiceId" IS NULL
    END
  );
