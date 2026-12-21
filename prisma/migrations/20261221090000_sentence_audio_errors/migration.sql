ALTER TABLE "SentenceAudio" ADD COLUMN "errorCode" TEXT, ADD COLUMN "errorMessage" TEXT;

-- Before per-sentence errors, generation stopped on the first failure.
-- Only recover the error from the job that actually owned this request.
UPDATE "SentenceAudio" s
SET "errorCode" = j."errorCode",
    "errorMessage" = regexp_replace(j."errorMessage", '^Sentence [0-9]+[.] ', ''),
    "retryable" = s."retryable" OR j."errorCode" IN
      ('AUDIO_GENERATION_NOT_CONFIGURED', 'INVALID_NARRATION_TEXT', 'PROVIDER_AUTH_FAILED', 'PROVIDER_REQUEST_FAILED', 'PROVIDER_RATE_LIMITED')
FROM "AudioJob" j
WHERE s."ownerJobId" = j.id AND s."textId" = j."textId"
  AND s.status = 'FAILED' AND j.status = 'FAILED' AND j."errorCode" IS NOT NULL;
