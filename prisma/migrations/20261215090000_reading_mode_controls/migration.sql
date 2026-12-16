BEGIN;

ALTER TABLE "AppSettings" ALTER COLUMN "readingModes" SET DEFAULT '[
  {"id":"introduction","enabled":true,"displayName":"Listen","order":0},
  {"id":"deep_learning","enabled":true,"displayName":"Read","order":1},
  {"id":"teaching","enabled":true,"displayName":"Deep Learning","order":2,"unknownWordRepetitions":5,"repeatSentenceWhenUnknownCountAtLeast":2,"sentenceRepetitions":2}
]'::jsonb;

-- Match by the identifiers used by installed apps, independently of the display order.
WITH modes AS (
  SELECT id,
    jsonb_path_query_first("readingModes", '$[*] ? (@.id == "introduction")') AS listen_mode,
    jsonb_path_query_first("readingModes", '$[*] ? (@.id == "deep_learning")') AS read_mode,
    jsonb_path_query_first("readingModes", '$[*] ? (@.id == "teaching")') AS practice_mode
  FROM "AppSettings"
), previous AS (
  SELECT *, listen_mode->>'order' = '0' AND practice_mode->>'order' = '1' AND read_mode->>'order' = '2' AS default_order
  FROM modes
  WHERE listen_mode IS NOT NULL AND read_mode IS NOT NULL AND practice_mode IS NOT NULL
)
UPDATE "AppSettings" AS settings SET "readingModes" = jsonb_build_array(
  listen_mode || CASE WHEN listen_mode->>'displayName' = 'Introduction'
    THEN '{"displayName":"Listen"}'::jsonb ELSE '{}'::jsonb END,
  (read_mode - ARRAY['unknownWordRepetitions', 'repeatSentenceWhenUnknownCountAtLeast',
                     'sentenceRepetitions', 'repeatSentenceAfterWordPractice', 'playbackOrder'])
    || CASE WHEN read_mode->>'displayName' IN ('Deep Learning', 'Reading')
       THEN '{"displayName":"Read"}'::jsonb ELSE '{}'::jsonb END
    || CASE WHEN default_order THEN '{"order":1}'::jsonb ELSE '{}'::jsonb END,
  -- Keep the word count already used by mobile. Transfer the sentence settings from Read.
  jsonb_strip_nulls(jsonb_build_object(
    'unknownWordRepetitions', COALESCE(read_mode->'unknownWordRepetitions', '5'::jsonb),
    'repeatSentenceWhenUnknownCountAtLeast', COALESCE(read_mode->'repeatSentenceWhenUnknownCountAtLeast', '2'::jsonb),
    'sentenceRepetitions', COALESCE(read_mode->'sentenceRepetitions', '2'::jsonb),
    'repeatSentenceAfterWordPractice', read_mode->'repeatSentenceAfterWordPractice',
    'playbackOrder', read_mode->'playbackOrder'
  )) || practice_mode
    || CASE WHEN practice_mode->>'displayName' IN ('Teaching', 'Practice')
       THEN '{"displayName":"Deep Learning"}'::jsonb ELSE '{}'::jsonb END
    || CASE WHEN default_order THEN '{"order":2}'::jsonb ELSE '{}'::jsonb END
), "updatedAt" = CURRENT_TIMESTAMP
FROM previous WHERE settings.id = previous.id;

COMMIT;
