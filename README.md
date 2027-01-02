# Lezoo backend

This Express API serves the admin editor and mobile reader. PostgreSQL holds drafts, jobs, learner state and publication snapshots. Audio and uploaded fonts also need persistent private storage. Back up both the database and the files.

## Start locally

Use Node 22, npm and a local PostgreSQL server. Run commands from this repository. Keep any existing `.env`.

```sh
npm ci
test -f .env || cp .env.example .env
```

Create an empty development database and set `DATABASE_URL` to its PostgreSQL URL. Set a private `JWT_SECRET` and choose distinct credentials for `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_MOBILE_USER_EMAIL` and `SEED_MOBILE_USER_PASSWORD`. Set `ALLOWED_ORIGINS` to the comma-separated browser origins you actually use, for example `http://localhost:3000,http://localhost:8081`. Include the scheme and port, without a path.

```sh
npm run prisma:generate
npx prisma migrate deploy
npx prisma migrate status
npm run dev
```

For a fresh local database, run `npm run seed` once before starting the server. It upserts a verified admin and learner, creates global settings if absent, and creates no lessons. **Reseeding replaces matching users’ passwords and roles and prints credentials.** Keep its output private.

Check [health](http://localhost:4000/health) and [Swagger UI](http://localhost:4000/docs). Both clients use `http://localhost:4000/api` by default. Use a reachable host for physical devices. For email verification, set `APP_BASE_URL` to the backend origin and configure `SMTP_FROM` and `SMTP_PASS`. The [mailer](src/lib/email.ts) uses the latter as a Resend API key. It ignores the SMTP host, port and username fields.

## Audio and storage

- Text editing, vocabulary selection and translation import work before speech generation. For generation, configure `ELEVENLABS_API_KEY`, `ELEVENLABS_DEFAULT_VOICE_ID` and `AUDIO_WORKER_ENABLED=true`, then restart the API. [The API process](src/index.ts) starts the worker. Its default poll interval is 2 seconds.
- The default storage roots are `./var/audio-authoring` and `./var/reader-fonts`. Override them with `AUDIO_AUTHORING_STORAGE_ROOT` and `READER_FONT_STORAGE_ROOT`. All instances serving the same database need access to the same files.
- The production container applies pending migrations before starting the API. Deploy the backend and migrations before a dependent admin update. Confirm that installed readers support version 3 before publishing sentence-only lessons.

## Find the relevant code

| Area | Start here |
| --- | --- |
| Accounts, token refresh, email and profile | [Authentication](src/routes/auth.ts) and [middleware](src/middleware/authenticate.ts) |
| Settings, effects and mobile build checks | [Settings](src/routes/settings.ts), [effects](src/routes/effectTypes.ts) and [version policy](src/routes/appVersion.ts) |
| Lesson editor and audio | [Sentence workflow](docs/sentence-first-authoring.md), [authoring API](AUDIO_AUTHORING.md), [explanations](docs/admin-sentence-explanations.md) and [worker](src/workers/audioWorker.ts) |
| Publication and learner access | [Publication](src/lib/lessonPublication.ts), [reader](src/routes/reader.ts), [shared vocabulary](src/routes/vocabularyLibrary.ts) and [lesson deletion](LESSON_DELETION.md) |
| Fonts and spacing | [Reader appearance](READER_APPEARANCE.md) |
| Reporting | [Analytics](src/routes/analytics.ts), [learner summaries](src/routes/learners.ts) and [progress events](src/routes/progress.ts) |
| Database | [Prisma schema](prisma/schema.prisma) and [migrations](prisma/migrations) |

The learner summary queries legacy vocabulary entries and progress events. Current reader word choices and playback positions are stored separately. A summary count does not measure the number of words in the mobile Library.

## Verify changes

`npm test` builds the TypeScript project and runs the library tests. Run the [integration suite](AUDIO_AUTHORING.md#local-verification) separately against a local disposable database. The dated session notes in `docs/` record earlier releases.
