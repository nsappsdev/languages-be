-- Notes written in the admin-only editor stay private until explicitly shared.
ALTER TABLE "SentenceExplanation" ADD COLUMN "showToLearners" BOOLEAN NOT NULL DEFAULT false;
