ALTER TABLE "AppSettings"
  ADD COLUMN "libraryRevealDelayMs" INTEGER NOT NULL DEFAULT 500,
  ADD COLUMN "libraryFadeDurationMs" INTEGER NOT NULL DEFAULT 250,
  ADD COLUMN "libraryPlaySentenceAfterMiss" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "libraryPlaySentenceOnLongPress" BOOLEAN NOT NULL DEFAULT true;
