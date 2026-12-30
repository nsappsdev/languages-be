ALTER TABLE "TextWorkspace" ADD COLUMN "removedVocabularyIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "TextVocabularyEntry" ADD COLUMN "originId" TEXT;
