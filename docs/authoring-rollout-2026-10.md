# October 2026 authoring rollout archive

This is a historical record. For current setup and verification see the [backend guide](../README.md).

## Merge and rollout notes — 2026-10-15

The backend, admin, and mobile changes are prepared on matching
`feat/elevenlabs-authoring-smooth-repetition` branches in their independent
repositories. Deploy the backend migration/runtime before the corresponding
admin. The mobile repetition correction requires a new mobile build; backend
publication contracts remain compatible with the existing reader.

The backend container runs `prisma migrate deploy` before starting. Keep
`ELEVENLABS_API_KEY`, `ELEVENLABS_DEFAULT_VOICE_ID`, and the persistent private
audio directory configured. The backend and admin deployment workflows trigger
on `main` or explicit workflow dispatch, not feature-branch pushes.

`deploy/docker-compose.yml`, `deploy/Caddyfile`, and `deploy/nginx.conf` preserve
the reviewed workspace deployment templates inside this repository. The workspace
root is not a Git repository. These templates are not installed automatically by
this change. Caddy is the current `/admin` configuration; the nginx template is
the older `/languages/admin` alternative and must match the admin build's base
path if used. Retain existing audio files when removing obsolete public mounts
and routes. The deployment workflow already supplies the private audio compose
override; do not overwrite a server's site-specific configuration blindly.

Verification completed during this work: backend 55 unit and 13 integration
tests plus build and migration/backfill checks; admin 33 tests, lint, TypeScript,
and production build; mobile 71 tests, lint, and TypeScript after the consonant
boundary correction. Browser playback was checked with a real 448-word story.
Exactly one real ElevenLabs request was separately approved for that local
story; all automated tests used mocks. Local preview databases, recordings,
provider responses, and credentials are not part of these commits. No production
deployment or data mutation has been performed.

## Historical refactor verification report — 2026-10-14

At this verification checkpoint, all changes were local and uncommitted. No reset, merge, push, deployment, or production database operation had been performed. The three repositories were clean before editing and were on these original branches and HEADs:

| Repository | Branch | HEAD |
| --- | --- | --- |
| backend | `fix/audio-authoring-deployment` | `9424cc111f4ac3c7822931e4f4caee9e28a97045` |
| admin | `refactor/text-audio-library` | `7d1c3d08b01e8c47fafd9893b5e12e26063cddb2` |
| mobile | `fix/mobile-private-audio-playback` | `37c07680b92c5115d8fd50e5deb851130f06ef62` |

Mobile source was unchanged at this checkpoint; the subsequent repetition work is documented in the mobile README. Workspace-level `docker-compose.yml`, `infra/Caddyfile`, `infra/nginx.conf`, and the two historical mobile-refactor planning documents were updated outside these independent repositories. The historical plans point to this document as the current workflow. Old audio files were preserved; public serving and the public-volume mapping were removed. The compose file configures persistent private audio storage and the narration worker.

### Exact files removed

Paths below are relative to their repository. Backend (15 files):

```text
src/lib/__tests__/audioTranscription.test.ts
src/lib/__tests__/lessonItemReconciliation.test.ts
src/lib/__tests__/lessonTimingAlignment.test.ts
src/lib/__tests__/openaiTranslations.test.ts
src/lib/__tests__/vocabularyIngestion.test.ts
src/lib/audioStorage.ts
src/lib/audioTranscription.ts
src/lib/lessonItemReconciliation.ts
src/lib/lessonTimingAlignment.ts
src/lib/openaiTranscription.ts
src/lib/openaiTranslations.ts
src/lib/vocabularyIngestion.ts
src/routes/lessonVocabulary.ts
src/routes/media.ts
src/scripts/tmpBenchmarkTimingProviders.ts
```

Admin (12 files):

```text
app/(dashboard)/dashboard/more/timing-benchmark-temp/page.tsx
components/lesson-text/ReaderPublication.tsx
components/lesson-text/__tests__/ReaderPublication.test.tsx
hooks/useLessonVocabularyMutations.ts
lib/lessonMissingTranslationsCsv.test.ts
lib/lessonMissingTranslationsCsv.ts
lib/lessonTimingDraft.test.ts
lib/lessonTimingDraft.ts
lib/lessonTimingGrouping.test.ts
lib/lessonTimingGrouping.ts
lib/vocabularyCsv.test.ts
lib/vocabularyCsv.ts
```

The `multer` and `@types/multer` dependencies and `benchmark:timings:temp` script were removed. Builds clean `dist` before compiling so deleted modules and tests cannot survive as stale JavaScript. Retained historical database migrations and plans are not active provider implementations.

### Exact routes removed

These routes are removed, not aliases to the new workflow:

```text
DELETE /api/lessons/:id
DELETE /api/lessons/:lessonId/items/:itemId
DELETE /api/lessons/:lessonId/vocabulary/:entryId
DELETE /api/media/audio
GET    /api/lessons/:lessonId/vocabulary
GET    /api/me/lessons/:lessonId/vocabulary
GET    /api/me/vocabulary/lessons
PATCH  /api/lessons/:lessonId/items/:itemId/segments/:segmentId/timings
PATCH  /api/lessons/:lessonId/vocabulary/:entryId
PATCH  /api/me/lessons/:lessonId/vocabulary/:entryId
POST   /api/admin/lessons/:lessonId/reader-publications
POST   /api/admin/lessons/:lessonId/reader-publications/revoke
POST   /api/admin/lessons/:lessonId/texts/:textId/clip-jobs
POST   /api/admin/lessons/:lessonId/texts/:textId/releases
POST   /api/lessons/:lessonId/items/:itemId/benchmark-timings-temp
POST   /api/lessons/:lessonId/items/:itemId/transcribe-timings
POST   /api/lessons/:lessonId/vocabulary
POST   /api/lessons/:lessonId/vocabulary/ai-translations
POST   /api/lessons/:lessonId/vocabulary/bulk-delete
POST   /api/lessons/:lessonId/vocabulary/import
POST   /api/lessons/:lessonId/vocabulary/pull-from-timings
POST   /api/me/lessons/:lessonId/vocabulary/:entryId/review
POST   /api/media/audio
```

Public `/media/*` static serving is also removed, including reverse-proxy routes. Text removal now archives via the ordered item list in `PATCH /api/lessons/:id`. Unpublish uses the new endpoint documented above. Old queued `EXTRACT_CLIPS` jobs remain executable for compatibility, with current-lineage validation and the same local PCM extractor; no public route creates these jobs.

### Verification results

| Check | Result |
| --- | --- |
| Backend `npm test` | 55 tests, 9 suites passed |
| Backend `npm run build` | Passed; also rerun by `npm test` |
| Compiled backend integration tests | 13 tests, 3 suites passed |
| Admin `npm test` | 27 tests, 9 suites passed |
| Admin lint, production build, `npx tsc --noEmit` | All passed |
| Mobile `npm test` | 51 tests, 10 suites passed |
| Mobile lint and `npx tsc --noEmit` | Both passed |
| Prisma migration status, both local databases | 21 migrations; up to date |
| Seeded legacy backfill and repeated SQL | Passed preservation and idempotency assertions |
| Real-browser admin and mobile web smoke | Passed with explicitly synthetic provider audio |

Integration coverage includes concurrent duplicate Publish calls, exact narration-slice clips, transaction rollback after a later text's clip extraction fails, all affected texts in readiness errors, missing Armenian translation, `NEEDS_REVIEW`, old selections, stale/quarantined clips, regeneration in progress, late narration completion, immediate learner visibility, unchanged text release/state reuse, immutable pinned sessions, authenticated/ranged audio, and Unpublish. Creation tests cover stable identities and initial revisions in the same transaction.

The fresh PostgreSQL 16 cluster is isolated at `127.0.0.1:55436`. Migration verification used `languages_migration_20261014`; integration tests used the separate `languages_integration_disposable_20261014`. The migration test seeded the previous schema with legacy text, archived text, an existing authoritative revision, and vocabulary/learner history, then applied the backfill and reran its SQL. Exact UTF-8 text, IDs, order, metadata, archival state, old audio paths, existing revisions and history were preserved; no jobs or publications were created. No production data inventory was attempted.

The browser smoke created a two-text lesson, confirmed per-text errors before narration, explicitly generated synthetic ElevenLabs narration, selected occurrences and saved Armenian translations, and published with one click. The lesson appeared immediately in mobile. Narration and word clips played through private authenticated delivery. Editing blocked publication; regeneration required fresh selections and clips. Republish delivered the changed text, while an already-open reader session retained the previous text and translation. The second text remained ordered and the Library remained text-scoped. Mobile browser error logs were empty.

Logs and migration-fixture scripts are preserved under workspace `.local-refactor-20261014/`. Final logs include `logs/backend-unit.log`, `logs/backend-integration.log`, `logs/admin-tests.log`, `logs/admin-lint.log`, `logs/admin-build.log`, `logs/admin-typecheck.log`, `logs/mobile-test.log`, `logs/mobile-lint.log`, `logs/mobile-tsc.log`, `logs/backfill-verification.log`, `logs/migration-status.log`, and `logs/integration-migration-status.log`. Temporary smoke services and the local test cluster are stopped after verification; their files remain available.

No unresolved functional defect was reproduced. One intermediate integration run competed with the smoke server's worker on the same disposable database; stopping that worker and rerunning the suite passed. Keep smoke workers stopped during integration tests. The sandbox initially prevented local PostgreSQL access and the Next.js build's local port binding; reruns with the necessary local permissions passed. Existing browser-list freshness and Expo dependency-version advisories remain. Real provider response quality and native-device playback were not exercised; the provider was mocked and mobile production code was unchanged.

At that verification date publication performed local extraction in a 60-second database transaction. The 2026-10-18 standalone vocabulary flow replaces that extraction step with explicit audio preparation before publication.

**Real ElevenLabs requests: 0.** Test and browser fixtures intercept the provider host and prohibit other non-loopback network access. No paid word TTS or narration was requested.

### Retired deployment secrets

These variables can be removed from CI and deployment secret stores; no active backend feature requires them:

```text
OPENAI_API_KEY
DASHSCOPE_API_KEY
DASHSCOPE_WORKSPACE_ID
DASHSCOPE_REGION
TIMING_TRANSCRIPTION_PROVIDER
```

The obsolete OpenAI translation endpoint was part of the removed legacy vocabulary workflow; there are no remaining unrelated OpenAI callers. Obsolete entries were removed from the local backend environment, examples, compose configuration, and workflow forwarding without printing secret values. Remote secret stores were not modified. Retain `APP_BASE_URL`, all ElevenLabs and private-audio configuration, and unrelated authentication/email/database credentials.
