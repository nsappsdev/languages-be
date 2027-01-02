# Text authoring and publication

Each ordered `LessonItem` is one text. Saving the source creates a `TextContentRevision` and an immediately usable word map. Review sentence breaks, select words or phrases, and add Armenian translations in any order that keeps each phrase within one unit. Prepare sentence recordings and missing vocabulary clips before publishing. See the [editing and recovery guide](docs/sentence-first-authoring.md).

**Publish** or **Update published lesson** creates an immutable snapshot for the learner. Existing reader sessions keep their original publication. Unpublishing withdraws every version of the lesson. Removing a text archives the item. There is no separate approval stage.

## Lesson authoring defaults

Apply `20261230150000_lesson_split_punctuation`, `20261230160000_vocabulary_audio_mode` and `20261230233000_preserve_vocabulary`, then regenerate Prisma Client before updating the API and worker. Deploy the backend before the admin.

Admins can update the global defaults through `PATCH /api/settings`. New texts use `lessonSplitPunctuation` (default `.,:;`) in addition to natural sentence endings. The workspace returns `automaticSentenceEndOffsets` for an optional preview. Saving settings leaves existing breaks and recordings intact.

| `vocabularyAudioMode` | How the admin prepares missing clips |
| --- | --- |
| `cut` (default) | Extract from the sentence or full track using word timestamps. No speech request. |
| `same_voice` | Request a separate pronunciation of each missing word or phrase using the narrator's voice ID. |
| `selected_voice` | Request each missing pronunciation using the selected `vocabularyVoiceId`. Sentence narration keeps its own voice. |

Send the selected voice ID and mode together. The admin-only `GET /api/admin/elevenlabs/voices` lists names and IDs from [ElevenLabs](https://elevenlabs.io/docs/api-reference/voices/search). The server key needs voice read access for listing and selecting a voice. Switching to either other method clears the selection.

Admins can audition a voice before saving by sending `{ voiceId, text }` to `POST /api/admin/elevenlabs/preview`. The response is a 24 kHz WAV with `X-Voice-Preview` set to `generated` or `cached`. Use 1–5,000 characters after trimming. The server checks the voice against the configured account and uses the lesson speech model and settings. Previewing leaves all lessons, audio jobs and saved settings untouched.

The first request for `Hello world` per voice uses credits and saves a sample under the private `AUDIO_AUTHORING_STORAGE_ROOT/voice-previews` directory. Replays reuse that file across admins and restarts on the same storage volume. Every other phrase generates a new paid take and is returned without storing it. There are no automatic retries. If the server stops during a default sample request, check the provider history and verify no request is active before clearing an abandoned `.pending` file.

Use `GET .../vocabulary/audio-plan?useDefaults=true` to review the mode, voice and counts. Send `expectedDraftVersion`, `expectedMode` and `expectedVoiceId` from that plan with an `Idempotency-Key` to `POST .../vocabulary/audio-jobs`. A changed mode or voice returns 409. Queued work retains the confirmed voice. For compatibility, older clients omitting both the query flag and mode on full-track lessons keep the legacy library behavior in cut mode.

Each paid occurrence is saved separately. If a request fails, review the reported word and any possible charge before approving a new plan for the remaining clips. Saving settings, preparing narration and publishing never initiate paid word requests. Saved cuts, manual trims and standalone pronunciations follow retained words across sentence retakes.

## Sentence audio

A text defaults to 5,000 characters. Settings can raise that limit to 20,000. Each speech request is still limited to 5,000 characters. Split longer units before generating.

Each new sentence request sends the unit alone. The route chooses an explicit `voiceProfileId`, then the previous narration job’s voice for this text, then `ELEVENLABS_DEFAULT_VOICE_ID`. The [speech adapter](src/lib/elevenLabsNarration.ts) requests timestamped `eleven_multilingual_v2` speech in `wav_24000` format. Defaults are stability 0.5, similarity boost 0.75, style 0, speed 1 and speaker boost on.

The [recording lookup](src/lib/sentenceNarration.ts) matches the wording, language, voice, model, format, settings version and take within the same text. [Take assignment](src/lib/sentenceTakes.ts) reserves surviving identical units first. Changing a neighbor does not invalidate its recording. A failed unit can be retried independently. Inspect provider history for an uncertain outcome before explicitly regenerating that unit.

New jobs keep each sentence WAV separately and map it to a virtual timeline. The narration descriptor has no combined audio asset. Older full recordings and their timing repair remain supported. See [reader compatibility](#reader-compatibility) for publication formats.

### Sentence endpoint rounding (2026-11-16)

Sentence validation compares word endpoints with the decoded WAV frame count.
Provider timestamps rounded to milliseconds can end slightly after the exact
sample boundary. `mapSentenceRecordings` now clamps an endpoint overrun of at
most half a millisecond (12 samples at 24 kHz) to that boundary. Larger overruns,
zero-duration words and invalid provider alignments still require review. Timing
errors identify the affected word and its exact bounds. Only derived word
endpoints change; provider alignment JSON, audio bytes, asset identities and
published snapshots are preserved.

The original Law 14 heading, `POSE AS A FRIEND, WORK AS A SPY`, demonstrated the
false rejection: `SPY` ended at sample 60,192 (2.508000 seconds), while its WAV
contained 60,186 samples (2.507750 seconds). The six-sample difference is 0.25 ms;
the previous one-sample tolerance rejected it. The original production recording
and alignment were checked locally against the correction, including checksum
verification and assertions that both audio and raw alignment stayed unchanged.
No new recording is needed for this mismatch.

### Automatic timing recovery (2026-11-17)

Apply `20261117090000_audio_timing_repair` and
`20261117091000_timing_validation_identity` before starting this backend. The
version-3 mapper validates provider JSON, finite/nonnegative timings, positive
word durations, word order, exact source offsets and actual WAV bounds. It
corrects only quantization-sized boundary errors; it never estimates word
durations or stretches a timeline. Original and normalized provider alignments
are retained separately. A normalized alignment is usable only when it exactly
reconstructs the saved source, including Unicode, punctuation and numbers.

`AudioTiming` caches the validated mapping by immutable asset, exact text SHA-256
and algorithm version. Generation saves the audio before checking its timings.
If local validation fails, the worker may make one budget-checked
[ElevenLabs forced-alignment request](https://elevenlabs.io/docs/api-reference/forced-alignment/create)
using that same WAV and text. Raw repair responses, including model loss scores,
are saved separately from the original response. Loss is not interpreted as a
0–1 probability or compared with an invented confidence cutoff. Recovered
timings must pass the same source, ordering, duration and bounds checks.

Repair dispatch is claimed durably before sending the request. Reopening a
lesson and repeated repair clicks reuse completed results. An uncertain or
failed dispatched repair is retained for review, not automatically retried.
Expired jobs distinguish a pre-dispatch budget check from an interrupted paid
request. Workers renew leases and stop further dispatches when source text
changes. Good recordings and other sentences remain usable when one sentence
needs attention.

`ELEVENLABS_ALIGNMENT_MAX_USAGE_FRACTION` defaults to `0.3`. Before each alignment
dispatch, the backend checks current subscription usage and reserves conservative
headroom of at least 1,000 credits (or 10 per audio second, whichever is larger).
An unavailable usage check, invalid limit, or insufficient headroom blocks the
request. Automatic alignment is limited to recordings of at most five minutes.
This is an alignment-fallback guard, not a change to ordinary admin-requested
speech generation. External use of the same subscription can change its balance.
No overage or subscription settings are modified.

Opening an older draft or publishing performs a local-only version upgrade.
Already-correct word IDs, clips and release identities remain unchanged. A real
timing correction creates a new draft alignment, preserves selected words,
phrases and translations, and rebuilds eligible clips locally. Published
snapshots and their audio are never rewritten. The admin sentence status uses
the saved timing result used for publication; it no longer instructs admins to
regenerate every recording with a timing issue.

`POST /admin/lessons/:lessonId/texts/:textId/timing-repair-jobs` accepts
`{contentRevisionId, expectedDraftVersion, sentenceIndex?}` and an
`Idempotency-Key`. It queues a repair-only job: no path synthesizes missing or
replacement speech. A changed draft returns 409. Existing sentence recordings
and legacy full recordings are supported. The admin offers **Repair timings**
for a sentence and **Repair saved timings** for a text.

To inventory or upgrade existing drafts in bulk without provider requests:

```sh
npm run timings:backfill
npm run timings:backfill -- --apply
# Optional restriction:
npm run timings:backfill -- --apply --text-id=TEXT_ID
```

The November 2026 verification covered 65 unit tests and 59 integration tests, including
new/legacy recordings, bounded paid recovery, stale drafts, immutable publication
and translation/clip preservation. Admin: 77 tests, lint, TypeScript and a
production build passed. All automated provider calls are mocked.

Real Law 14 verification used disposable local copies of production recordings.
All 24 original sentences passed, the original `SPY` endpoint was corrected to
60,186 samples, its Armenian translation and extracted clip survived an older
draft upgrade, and the lesson published locally without any provider request.
A missing-timing scenario then recovered the same 2.507750-second recording via
the real forced-alignment API. The audio checksum remained unchanged, and a
repeat repair made no further provider request. Across diagnostics and the final
test there were three alignment calls, zero speech-generation calls and a
measured increase from 813 to 816 credits out of 233,534 (about 0.35% total use).
The local admin showed all 24 sentences as Ready, played the heading through
without an audio error, and completed the repair-button flow using cached
timings. The published local copy loaded in the mobile web reader, displayed
the Armenian translation above SPY, and played in Teaching mode without browser
errors. Native Android playback was not tested. The final compatibility rerun
passed all 25 reader/sentence integration tests, including stable identities
for already-correct older alignments. The live production lesson was read only;
deployment is still pending.

### Editing an individual word or phrase

In the vocabulary list, choose **Regenerate** beside the occurrence. Adjust either end of the cut in 0.1 s steps or use the sliders. **Preview cut** plays locally. **Reset to original** restores the automatic boundaries in the editor. The shortest allowed cut is 40 ms or the original duration if shorter.

**ElevenLabs** generates only the pronunciation text. Choose the narration voice or, when configured, the selected vocabulary voice. Each new preview can use credits, even if discarded. An import without the original voice ID supports trimming only. The lesson spelling, translation and sentence audio stay unchanged.

**Use this clip** updates the selected draft occurrence. Publishing makes the edit available to learners. The reader uses the edited clip for word practice and keeps the original narration timeline.

- `GET .../vocabulary/:entryId/clip` returns the source asset, sample rate, allowed range and current edit. Coordinates are samples relative to that asset.
- `POST .../vocabulary/:entryId/clip/previews` accepts `expectedDraftVersion`, `pronunciation`, `voiceId` and an `Idempotency-Key` header. Poll the audio job for its preview asset.
- `PUT .../vocabulary/:entryId/clip` accepts `expectedDraftVersion` with either `mode: trim` and sample bounds or `mode: speech` and the successful preview job ID. Stale edits are rejected.

## Configuration

Server-side variables:

- `ELEVENLABS_API_KEY`, `ELEVENLABS_DEFAULT_VOICE_ID`: narration provider credentials and default voice.
- `AUDIO_WORKER_ENABLED=true`: enables explicit narration jobs.
- `AUDIO_WORKER_POLL_INTERVAL_MS`: default 2000.
- `AUDIO_AUTHORING_STORAGE_ROOT`: private persistent directory, default `./var/audio-authoring`.
- `APP_BASE_URL`: remains required for email verification links.

The browser receives authenticated audio blobs, never provider credentials. There is no public uploaded-audio route. Preserve old audio directories as an archive; do not delete their files during rollout. The private audio directory must be readable/writable by the application UID and backed by persistent storage.

## API

All paths below are under `/api`. Authoring endpoints require an admin bearer token. The [Swagger definition](src/swagger/swagger.ts) is served at `/docs`.

- `POST /lessons`: `{ title, description?, items: [{ text }, ...] }`. Creates lesson, stable item identities, workspaces and initial revisions in one transaction. Array order is text order. No audio job is created.
- `PATCH /lessons/:id`: `{ title?, description?, items?: [{ id }, ...], removedItemId? }`. Reordering must retain all active items. To archive one text, omit it and send its ID as `removedItemId`. It does not edit text. Unknown, foreign or duplicate IDs are rejected. At least one item must remain.
- `POST /lessons/:lessonId/items`: `{ text }`. Appends a persisted item and revision in one transaction.
- `GET /admin/lessons/:lessonId/texts/:textId`: saved revision, current narration/alignment, sentence recordings, reviewed/default sentence boundaries and active/latest narration jobs.
- `POST .../texts/:textId/content-revisions` accepts `{ text, sourceLanguage?, expectedDraftVersion?, sentenceEndOffsets? }`. Inline edits send the updated source and reviewed breaks together. A stale draft returns 409. Byte-identical saves are no-ops. The new alignment carries forward vocabulary whose word or phrase still matches and explanations for intact sentences. Saving never requests speech.
- Saving an edit that would lose a selected word or change part of a phrase returns 422 and rolls back the edit. Remove that selection explicitly before changing its text. Sentence splits, joins and retakes retain matching translations and audio assets, including cuts and manual trims. The narration timeline can change independently. Publication still requires valid timing and audio and rejects missing published selections without a recorded removal.
- `POST .../texts/:textId/vocabulary/restore` accepts `{ expectedDraftVersion }` and returns `{ restoredCount }`. For older drafts with missing vocabulary, this copies matching selections, translations and saved recordings from the latest earlier alignment with more selections. It skips occupied ranges and recorded removals. Check the results before publishing. A stale draft or active job returns 409. No recoverable matches returns 422.
- `PUT .../texts/:textId/sentences` saves `{ contentRevisionId, expectedDraftVersion, sentenceEndOffsets }` without generating audio. Offsets are exclusive ends in the saved string. The last end must equal the string length.
- `PUT .../texts/:textId/sentences/:sentenceId/explanation` saves or clears a [sentence explanation](docs/admin-sentence-explanations.md).
- `POST .../texts/:textId/narration-jobs` accepts `{ contentRevisionId, voiceProfileId?, sentenceEndOffsets?, sentenceIndex?, regenerateSentenceIndex?, expectedDraftVersion? }` and an `Idempotency-Key` header. Use one zero-based index for a first take or a retake, never both. Omit both to fill gaps. Replaying the same key and payload returns the existing job.
- `GET /admin/audio-jobs/:jobId` returns progress and errors. `POST /admin/audio-jobs/:jobId/retry` retries an eligible failed job. Check the individual unit’s error before requesting a replacement.

- `GET .../texts/:textId/occurrences`: current aligned sentences and occurrences, translations and verified current clips.
- `PATCH .../texts/:textId/selection`: `{ alignmentId, expectedDraftVersion?, changes: [{ occurrenceId, selected }] }`.
- `PATCH .../texts/:textId/vocabulary/:entryId`: `{ expectedDraftVersion?, translations: [{ languageCode: "hy", translation }] }`. Historical `am` input is normalized to `hy`. A selected occurrence needs a nonblank Armenian translation for publication. Updates preserve other languages.
- `GET .../texts/:textId/readiness`: both `canPublish` and `readyForPublication` require all selected words to have translations and valid saved audio. Zero selected learning words is allowed.
- `POST /admin/lessons/:lessonId/publish`: no body, or `{}`. Client-supplied release IDs are rejected.
- `POST /admin/lessons/:lessonId/unpublish`: no body, or `{}`.

Publish returns `201 { publicationId, replay: false, status: "PUBLISHED" }`, or `200 { publicationId, replay: true, status: "PUBLISHED" }` for an unchanged current publication. On success the lesson is immediately visible at `GET /learner/lessons`. Readiness failures return `422 { code: "LESSON_NOT_READY", message, texts: [{ textId, order, readiness, message? }] }`; every failing text is reported during preflight. No partial publication is committed.

Publish locks the lesson row; all draft writers take the same lock. It validates every active text, exact current revision/narration/alignment lineage, ElevenLabs provenance, asset bytes/hash and WAV metadata, alignment quality, Armenian translations, saved recordings, and narration handoff bounds. It creates releases/publication and changes the pointer in one database transaction. Concurrent calls serialize across server processes and replay the same publication. Audio preparation is an explicit earlier operation; publication dispatches no provider requests and performs no extraction. `NEEDS_REVIEW` alignment and overlapping speech spans block publication.

The transaction has a 60-second timeout. A timeout/failure leaves the previous publication intact. Immutable audio files written before a rollback may remain unreferenced; they are deliberately not deleted automatically. Inventory them before an explicit cleanup. For unusually large lessons, a later asynchronous publication job may be appropriate; the current implementation is synchronous and the admin displays progress while waiting.

## Reader compatibility

The [publisher](src/lib/lessonPublication.ts) emits manifest version 3 if any text uses sentence-only narration. Those texts have a `kind: "sentences"` descriptor and one authenticated asset per sentence. A lesson containing only full-track texts uses version 2. The reader supports both, including a mixed version 3 lesson.

Learner routes under `/api` include

- `GET /learner/lessons`, `GET /learner/lessons/:lessonId/manifest`
- `GET /learner/publications/:publicationId` for pinned versions
- `GET /learner/audio-assets/:assetId/content?publicationId=...`, authenticated and supporting byte ranges
- `PUT /learner/word-state`, `PUT /learner/reader-progress`, `GET /learner/words`

Unchanged texts and explanation-only edits reuse the text release and reading position. On a new text release, matched word statuses carry over from the preceding publication, even after withdrawal. Reading position is scoped to the release. Missing published selections without recorded removals can still block publication with `VOCABULARY_LOSS` after ordinary readiness checks pass. A deliberately vocabulary-free lesson can publish.

See [mobile playback](https://github.com/nsappsdev/languages-mobile/blob/main/docs/sentence-first-playback.md) for the distinction between narration, saved pronunciations and practice repeats.

## Migration and retained historical data

`20261014090000_text_authoring_backfill` creates missing workspaces and initial revisions from the exact UTF-8 bytes of `LessonItem.text`. Existing revisions win over the bootstrap mirror. Lesson/item IDs, order, title, description and archived items are preserved. No paid jobs or publications are created. Old status-only lessons are left Draft. Already published immutable manifests remain published.

The migration is repeatable and has been verified on a fresh local PostgreSQL database seeded with legacy, archived and modern texts plus learner history. Runtime no longer uses the legacy audio/timing fields. Their columns remain, with defaults for new items, so archived values are preserved. `LessonItem.text` remains an initial bootstrap mirror and is not updated by text editing. `Lesson.status` remains a historical column and is ignored for visibility. `TextWorkspace.approvedTextReleaseId` remains as a historical pointer; there is no approval endpoint.

Retain `LessonVocabularyEntry`, `LessonVocabularyTranslation`, `LearnerLessonVocabularyEntry`, `LearnerVocabularyReviewDecision`, and `LearnerProgressEvent`. Their runtime authoring/legacy vocabulary endpoints have been removed. Before any drop, an operator should take a backup, inventory table counts and relationships, export orphaned and active entries and their learner states, and decide on an explicit archival or migration policy. Do not infer occurrence identity from spelling alone. No automatic deletion of production text, learner history, or audio is part of this change.

## Local verification

Create a new empty PostgreSQL database on localhost first. Use a dedicated test account and replace the example connection string below. The [test guard](src/integration/__tests__/helpers/testDbGuard.ts) requires a loopback host and a database name containing `disposable` and excluding `prod`. The subshell keeps the test settings separate from your development environment.

```sh
(
  set -e
  export DATABASE_URL=postgresql://USER:PASSWORD@127.0.0.1:5432/lezoo_disposable
  export AUDIO_AUTHORING_STORAGE_ROOT="$(mktemp -d)"
  export READER_FONT_STORAGE_ROOT="$(mktemp -d)"
  export ELEVENLABS_API_KEY=synthetic-test-only
  export ELEVENLABS_DEFAULT_VOICE_ID=synthetic-test-only
  export AUDIO_WORKER_ENABLED=false
  npm run prisma:generate
  npx prisma migrate deploy
  npx prisma migrate status
  npm test
  node --test --test-concurrency=1 dist/integration/__tests__/*.test.js
)
```

The tests use synthetic provider responses. `npm test` rebuilds `dist` and runs only the library suite. The last command runs the integration suite. See the [October 2026 archive](docs/authoring-rollout-2026-10.md) for the original migration and verification report.

## Bulk vocabulary and phrases (2026-10-17)

`TextVocabularyEntry.endOccurrenceId` is nullable: null retains the existing single-word behavior; a non-null value includes every aligned occurrence from `occurrenceId` through that endpoint. Both endpoints must belong to the current alignment and the same sentence, in forward order. Selected ranges cannot overlap. Source alignment words and prior published manifests remain intact. The additive migration is `20261017090000_vocabulary_phrase_ranges`.

`PATCH .../selection` accepts an optional `endOccurrenceId` on each selection change. Deselecting preserves the stored range and translation. Selecting a different range requires explicit deselection first and clears the prior translations so the meaning of one word is never silently assigned to a different phrase.

`POST /admin/lessons/:lessonId/texts/:textId/vocabulary/import` accepts `{ alignmentId, expectedDraftVersion, entries: [{ occurrenceId, endOccurrenceId?, translation }] }`. Submit at least one entry. Each trimmed translation must be 1–2,000 characters. The 5 MB JSON body limit applies. The import has no 500-entry cap. Manual selection batches accept 1–100 changes.

The editor resolves source positions before submission. The API validates the current alignment and commits the submitted selections and Armenian translations together. A stale preview returns 409. Narration can be prepared later. The published phrase is one reader occurrence with a single clip. Its interior words stay in the source map and do not repeat individually.

## Shared vocabulary library (2026-10-17)

Migration `20261017140000_shared_vocabulary_library` adds an index over saved published clips. `VocabularyTerm` groups exact normalized spelling plus source language. `VocabularyMeaning` groups a term's normalized Armenian translation (not an inferred dictionary sense). `VocabularyRecording` references the existing immutable `AudioAsset` and narration, without copying bytes. `VocabularyUsage` records a release, occurrence, source lesson, and sentence. `VocabularyPreference` explicitly selects a recording for one meaning and voice, with the modifying admin and timestamp.

Publish indexes every released text, including the unchanged-publication path, in the same transaction. Repeated publication/backfill creates no duplicate usages, clips, or jobs. Translation edits retain historical meaning/usage records and reuse the same audio asset. Library references restrict deletion of the source assets and releases; archival remains supported. Do not delete audio files referenced by the library during storage cleanup.

Admin endpoints (authenticated admin only):

- `GET /api/admin/vocabulary?q=...&page=1`: search spelling or Armenian translation, 25 entries per page, including recording counts.
- `GET /api/admin/vocabulary/:termId`: meanings, recordings, availability, preferred choices, source sentences, and current/earlier lesson usages.
- `PUT /api/admin/vocabulary/meanings/:meaningId/preference`: `{ voiceId, recordingId: string | null, expectedRecordingId: string | null }`. Null clears the preference. Different meaning/voice or unavailable assets return 422. A concurrent preference change returns 409 rather than overwriting another admin's choice.

`GET /learner/words` substitutes a valid preferred clip only for matching indexed meaning and voice; otherwise it returns the original contextual clip. Existing mobile vocabulary playback consumes this unchanged response shape. Lesson manifests, repetitions within lessons, translations, and learner state identities are unchanged. The private audio endpoint permits a preferred asset only through an accessible publication containing the corresponding meaning/voice. Guessing another library asset ID does not grant access. Unpublishing the consuming lesson revokes its access as before. An explicitly shared preferred recording can still be used through another published lesson after its source lesson is withdrawn; it is now a retained library asset. Clearing a preference restores contextual audio on the next vocabulary refresh.

Existing publications can be indexed after migrating and building:

```sh
npm run vocabulary:backfill
npm run vocabulary:backfill -- --apply
```

The first command is a read-only inventory. The second applies idempotent indexing in batches, with one transaction per release. Run against the intended database and its existing `AUDIO_AUTHORING_STORAGE_ROOT`. It reads immutable release snapshots, verifies referenced clip bytes, skips legacy releases without snapshots, and stops on an invalid asset. It creates no files, audio jobs, provider requests, or new publications. After an interruption, correct the reported issue and rerun; completed releases are safe to revisit.

## Legacy full-track vocabulary audio (2026-10-18)

This section describes older full-track clients that omit the generation mode. The current admin follows the [configured method](#lesson-authoring-defaults).

After selecting words or phrases and saving Armenian translations, use **Check
vocabulary audio**. The preview lists saved recordings to reuse and distinct
missing words to generate. **Reuse saved audio & generate…** explicitly queues a
`GENERATE_VOCABULARY` job. Full lesson narration remains a separate operation.
Publishing never generates or extracts new word audio; missing word audio blocks
publication until preparation succeeds.

Reuse matches the normalized source phrase, source language, voice, and model.
An existing preferred recording for the Armenian meaning is tried first. A
recording for another meaning of the same phrase can share its audio while the
lesson keeps its own translation. New recordings use the existing ElevenLabs
adapter with only the selected word/phrase as input. They are saved as private
shared assets with no owning text, indexed in Vocabulary before publication,
and survive draft changes. Repeated occurrences and later lessons reuse the
same asset. Existing extracted recordings remain available for reuse and
historical publications are unchanged.

A unique durable `VocabularyAudio` reservation prevents simultaneous requests
from generating the same phrase and voice twice. Known safe provider failures
can be retried by an explicit admin action. An uncertain charge outcome remains
blocked for operator review. The worker renews its lease between words and
surfaces expired dispatches as uncertain failures after a restart. No automatic provider retries or migration-time
speech requests occur. Draft versions are checked before work and before
attaching results; late recordings remain in the library without changing an
edited draft.

API: `GET /api/admin/lessons/:lessonId/texts/:textId/vocabulary/audio-plan`;
`POST .../vocabulary/audio-jobs` with `{expectedDraftVersion}` and an
`Idempotency-Key` header. Existing `/api/admin/audio-jobs/:jobId` supplies progress
and a completion summary. `TextVocabularyEntry.recordingId` binds draft entries
to saved recordings. Published learning occurrences with
`clipSource: "VOCABULARY"` repeat the full saved clip; cut bounds still refer to
the original narration and determine where reading resumes. Older manifests
retain their existing playback behavior.

Apply both 2026-10-18 migrations before starting the updated backend and worker.
The enum addition is a separate migration so PostgreSQL commits it before the
new partial index uses the enum value. Existing library backfill remains
optional and never generates audio.

## Learner vocabulary activation

Learners can use **Mark all as unknown** in a lesson. The authenticated
`POST /api/learner/publications/:publicationId/activate-vocabulary` endpoint takes
`{clientUpdatedAt}` and atomically selects unmarked learning occurrences across
all texts in that pinned publication. It preserves learned states and newer
individual choices. The ordinary per-word controls continue to work, and no
background process reselects words after the learner removes them. The action
requires a connection; the client syncs queued individual choices first.
