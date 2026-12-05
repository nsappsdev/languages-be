CREATE TABLE "SentenceExplanation" (
    "id" TEXT NOT NULL,
    "contentRevisionId" TEXT NOT NULL,
    "charStart" INTEGER NOT NULL,
    "charEnd" INTEGER NOT NULL,
    "explanation" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SentenceExplanation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SentenceExplanation_contentRevisionId_charStart_charEnd_key"
    ON "SentenceExplanation"("contentRevisionId", "charStart", "charEnd");

ALTER TABLE "SentenceExplanation" ADD CONSTRAINT "SentenceExplanation_contentRevisionId_fkey"
    FOREIGN KEY ("contentRevisionId") REFERENCES "TextContentRevision"("id") ON DELETE CASCADE ON UPDATE CASCADE;
