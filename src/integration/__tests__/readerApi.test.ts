import { strict as assert } from 'node:assert';
import { before, after, describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { startTestServer, createTestAdminUser, prisma, config, TestServer } from './helpers/authoringTestApp';
import { installFakeElevenLabsFetch } from './helpers/fakeElevenLabsFetch';
import { saveContentRevision } from '../../lib/textWorkspaces';
import { runGenerateNarrationJob as runSentenceJob } from '../../lib/textAudioPipeline';
import { setSelection, setTranslations } from '../../lib/textVocabulary';
import { readAudioAssetRange, writeAudioAsset } from '../../lib/audioAssetStorage';
import { decodeWav } from '../../lib/pcmWav';
import { prepareLegacyClips, runLegacyNarrationTestJob } from './helpers/legacyClips';

// Explicit synthetic ElevenLabs provider mock. No external network or paid calls.
describe('atomic lesson publication and unchanged mobile reader contract', () => {
  let server: TestServer;
  let admin: Awaited<ReturnType<typeof createTestAdminUser>>;
  let learnerToken: string;
  let restore: () => void;
  before(async () => {
    server = await startTestServer(); admin = await createTestAdminUser();
    const learner = await prisma.user.create({ data: { name: 'Reader test', email: `reader-${crypto.randomUUID()}@example.test`, role: 'learner' } });
    learnerToken = jwt.sign({ sub: learner.id }, config.jwtSecret, { expiresIn: '1h' });
    restore = installFakeElevenLabsFetch();
  });
  after(async () => { restore(); await server.close(); await prisma.$disconnect(); });
  async function api(path: string, method = 'GET', body?: unknown, token = admin.token, headers = {}) {
    const response = await fetch(server.baseUrl + '/api' + path, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  }
  async function generate(lessonId: string, textId: string, run = runLegacyNarrationTestJob) {
    const ws = await prisma.textWorkspace.findUniqueOrThrow({ where: { textId } });
    const requested = await api(`/admin/lessons/${lessonId}/texts/${textId}/narration-jobs`, 'POST', { contentRevisionId: ws.currentContentRevisionId }, admin.token, { 'Idempotency-Key': crypto.randomUUID() });
    assert.equal(requested.status, 202);
    const job = await prisma.audioJob.update({ where: { id: requested.body.job.id }, data: { status: 'RUNNING' } });
    await run(prisma, job);
    assert.equal((await prisma.audioJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'SUCCEEDED');
    return prisma.textWorkspace.findUniqueOrThrow({ where: { textId } });
  }
  async function fixture(count = 1) {
    const created = await api('/lessons', 'POST', { title: 'Reader fixture', items: Array.from({ length: count }, () => ({ text: 'A cat sees a cat.' })) });
    assert.equal(created.status, 201);
    const lesson = created.body.lesson;
    const texts = [];
    for (const item of lesson.items) {
      const ws = await generate(lesson.id, item.id);
      const cats = await prisma.wordOccurrence.findMany({ where: { alignmentId: ws.currentAlignmentId!, surfaceText: 'cat' }, orderBy: { ordinal: 'asc' } });
      const entries = await setSelection(prisma, { textId: item.id, alignmentId: ws.currentAlignmentId!, changes: cats.map(o => ({ occurrenceId: o.id, selected: true })) });
      for (const [index, entry] of entries.entries()) await setTranslations(prisma, { textId: item.id, entryId: entry.id,
        translations: [{ languageCode: 'hy', translation: index === 0 ? 'կատու' : 'երկրորդ կատու' }] });
      await prepareLegacyClips(prisma, item.id);
      texts.push({ id: item.id as string, ws, cats, entries });
    }
    return { lesson, texts, publish: () => api(`/admin/lessons/${lesson.id}/publish`, 'POST', {}) };
  }
  const countReleases = (ids: string[]) => prisma.textRelease.count({ where: { textId: { in: ids } } });
  const removeCats = (text: Awaited<ReturnType<typeof fixture>>['texts'][number]) =>
    setSelection(prisma, { textId: text.id, alignmentId: text.ws.currentAlignmentId!,
      changes: text.cats.map(o => ({ occurrenceId: o.id, selected: false })) });

  it('publishes all ordered texts once under concurrent clicks and preserves historical extracted clips for learners', async () => {
    const f = await fixture(2);
    assert.equal(await prisma.wordClip.count({ where: { textId: { in: f.texts.map(t => t.id) } } }), 4);
    assert.equal((await api(`/admin/lessons/${f.lesson.id}/publish`, 'POST', {}, learnerToken)).status, 403);
    const results = await Promise.all([f.publish(), f.publish(), f.publish()]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 200, 201]);
    const publicationId = results[0].body.publicationId;
    assert.ok(results.every(r => r.body.publicationId === publicationId));
    assert.equal(await prisma.lessonPublication.count({ where: { lessonId: f.lesson.id } }), 1);
    assert.equal(await countReleases(f.texts.map(t => t.id)), 2);
    const list = await api('/learner/lessons', 'GET', undefined, learnerToken);
    assert.equal(list.body.lessons.find((l: any) => l.id === f.lesson.id).publicationId, publicationId);
    const delivered = await api(`/learner/lessons/${f.lesson.id}/manifest`, 'GET', undefined, learnerToken);
    const texts = delivered.body.manifest.texts;
    assert.deepEqual(texts.map((t: any) => t.textId), f.texts.map(t => t.id));
    for (const text of texts) {
      const learning = text.occurrences.filter((o: any) => o.learning);
      assert.equal(learning.length, 2);
      assert.deepEqual(learning.map((o: any) => o.learning.translations[0].translation), ['կատու', 'երկրորդ կատու']);
      const narration = await prisma.audioAsset.findUniqueOrThrow({ where: { id: text.narration.id } });
      const decoded = decodeWav(readAudioAssetRange(narration.storageKey, 0, narration.byteLength)!.buffer);
      for (const o of learning) {
        const asset = await prisma.audioAsset.findUniqueOrThrow({ where: { id: o.learning.clip.id } });
        const clip = decodeWav(readAudioAssetRange(asset.storageKey, 0, asset.byteLength)!.buffer);
        assert.deepEqual(clip.samples, decoded.samples.slice(o.learning.cutStartSample, o.learning.cutEndSample));
      }
    }
    assert.equal(await prisma.audioJob.count({ where: { textId: { in: f.texts.map(t => t.id) } } }), 2, 'publication creates no paid narration or clip jobs');
  });

  it('returns all per-text readiness failures and never publishes a subset or accepts non-Armenian translations', async () => {
    const f = await fixture(2);
    const textId = f.texts[0].id, alignmentId = f.texts[0].ws.currentAlignmentId!;
    const verb = await prisma.wordOccurrence.findFirstOrThrow({ where: { alignmentId, surfaceText: 'sees' } });
    const [entry] = await setSelection(prisma, { textId, alignmentId, changes: [{ occurrenceId: verb.id, selected: true }] });
    await setTranslations(prisma, { textId, entryId: entry.id, translations: [{ languageCode: 'fr', translation: 'voit' }] });
    await prisma.textAlignment.update({ where: { id: f.texts[1].ws.currentAlignmentId! }, data: { status: 'NEEDS_REVIEW' } });
    const result = await f.publish();
    assert.equal(result.status, 422);
    assert.deepEqual(result.body.texts.map((t: any) => t.textId), f.texts.map(t => t.id));
    assert.ok(result.body.texts[0].readiness.reasonCodes.includes('SELECTED_MISSING_TRANSLATION'));
    assert.ok(result.body.texts[1].readiness.reasonCodes.includes('ALIGNMENT_NEEDS_REVIEW'));
    assert.equal(await countReleases(f.texts.map(t => t.id)), 0);
    assert.equal(await prisma.wordClip.count({ where: { textId: { in: f.texts.map(t => t.id) } } }), 4);
    assert.equal((await api(`/learner/lessons/${f.lesson.id}/manifest`, 'GET', undefined, learnerToken)).status, 404);
  });

  it('rolls back clips and releases if preparation of a later text fails', async () => {
    const f = await fixture(2);
    const narration = await prisma.textNarration.findUniqueOrThrow({ where: { id: f.texts[1].ws.currentNarrationId! } });
    // Hash-valid but undecodable audio tests failure after preflight and first-text extraction.
    const invalid = await writeAudioAsset({ textId: f.texts[1].id, kind: 'NARRATION', bytes: Buffer.from('invalid audio fixture') });
    await prisma.audioAsset.update({ where: { id: narration.assetId! }, data: invalid });
    const result = await f.publish();
    assert.equal(result.status, 422);
    assert.equal(result.body.texts[0].textId, f.texts[1].id);
    assert.equal(await countReleases(f.texts.map(t => t.id)), 0);
    assert.equal(await prisma.wordClip.count({ where: { textId: { in: f.texts.map(t => t.id) } } }), 4);
    assert.equal((await prisma.lesson.findUniqueOrThrow({ where: { id: f.lesson.id } })).currentPublicationId, null);
  });

  it('rejects stale narration after a text edit, rejects old selection writes, and regenerates missing or stale clips', async () => {
    const f = await fixture(); const t = f.texts[0];
    await f.publish();
    const oldClip = await prisma.wordClip.findFirstOrThrow({ where: { textId: t.id } });
    await prisma.wordClip.update({ where: { id: oldClip.id }, data: { startSample: oldClip.startSample + 1 } });
    let readiness = await api(`/admin/lessons/${f.lesson.id}/texts/${t.id}/readiness`);
    assert.equal(readiness.body.readiness.selectedMissingClipCount, 1, 'stale clip boundary is not current');
    assert.equal((await f.publish()).status, 422, 'publication never silently repairs or generates word audio');
    await prepareLegacyClips(prisma, t.id);
    const repaired = await f.publish(); assert.equal(repaired.status, 201);
    assert.notEqual((await prisma.wordClip.findUniqueOrThrow({ where: { id: oldClip.id } })).assetId, oldClip.assetId);
    const currentClip = await prisma.wordClip.findUniqueOrThrow({ where: { id: oldClip.id } });
    await prisma.audioAsset.update({ where: { id: currentClip.assetId }, data: { state: 'QUARANTINED' } });
    assert.equal((await api(`/admin/lessons/${f.lesson.id}/texts/${t.id}/readiness`)).body.readiness.selectedMissingClipCount, 1);
    assert.equal((await f.publish()).status, 422);
    await prepareLegacyClips(prisma, t.id);
    assert.equal((await f.publish()).status, 201);
    await removeCats(t);
    await saveContentRevision(prisma, { textId: t.id, actorId: admin.user.id, text: 'Changed text.', sourceLanguage: 'en' });
    // Even corrupt stale pointers cannot make an old narration match the new revision.
    await prisma.textWorkspace.update({ where: { textId: t.id }, data: { currentNarrationId: t.ws.currentNarrationId, currentAlignmentId: t.ws.currentAlignmentId } });
    assert.equal((await f.publish()).status, 422);
    readiness = await api(`/admin/lessons/${f.lesson.id}/texts/${t.id}/readiness`);
    assert.equal(readiness.body.readiness.narrationValid, false);
    const ws = await generate(f.lesson.id, t.id);
    assert.notEqual(ws.currentAlignmentId, t.ws.currentAlignmentId);
    assert.equal((await api(`/admin/lessons/${f.lesson.id}/texts/${t.id}/selection`, 'PATCH', { alignmentId: t.ws.currentAlignmentId, changes: [{ occurrenceId: t.cats[0].id, selected: true }] })).status, 404);
    assert.equal((await api(`/admin/lessons/${f.lesson.id}/texts/${t.id}/vocabulary/${t.entries[0].id}`, 'PATCH', { translations: [{ languageCode: 'hy', translation: 'old' }] })).status, 404);
    assert.equal((await f.publish()).status, 201, 'a narrated text with no selected learning words is valid');
  });

  it('invalidates the draft immediately on regeneration while keeping the published session immutable', async () => {
    const f = await fixture(); const t = f.texts[0];
    const first = await f.publish();
    const queued = await api(`/admin/lessons/${f.lesson.id}/texts/${t.id}/narration-jobs`, 'POST', { contentRevisionId: t.ws.currentContentRevisionId }, admin.token, { 'Idempotency-Key': crypto.randomUUID() });
    assert.equal(queued.status, 202);
    const ws = await prisma.textWorkspace.findUniqueOrThrow({ where: { textId: t.id } });
    assert.equal(ws.currentNarrationId, t.ws.currentNarrationId); assert.equal(ws.currentAlignmentId, t.ws.currentAlignmentId);
    assert.equal((await f.publish()).status, 422);
    const original = await api(`/learner/publications/${first.body.publicationId}`, 'GET', undefined, learnerToken);
    assert.equal(original.status, 200);
    await runLegacyNarrationTestJob(prisma, await prisma.audioJob.update({ where: { id: queued.body.job.id }, data: { status: 'RUNNING' } }));
    const second = await f.publish(); assert.equal(second.status, 201);
    assert.notEqual(second.body.publicationId, first.body.publicationId);
    const current = await api(`/learner/publications/${second.body.publicationId}`, 'GET', undefined, learnerToken);
    const clips = (body: any) => body.manifest.texts[0].occurrences.filter((o: any) => o.learning).map((o: any) => o.learning.clip.id);
    assert.deepEqual(clips(current.body), clips(original.body));
    assert.deepEqual(current.body.manifest.texts[0].occurrences.flatMap((o: any) =>
      o.learning?.translations.map((t: any) => t.translation) ?? []), ['կատու', 'երկրորդ կատու']);
  });

  it('preserves unchanged release identity, contextual state and private audio across republishing; unpublish withdraws all versions', async () => {
    const f = await fixture(2);
    const published = await f.publish(); const publicationId = published.body.publicationId;
    const delivered = await api(`/learner/lessons/${f.lesson.id}/manifest`, 'GET', undefined, learnerToken);
    const text = delivered.body.manifest.texts[0];
    const learning = text.occurrences.filter((o: any) => o.learning);
    const audioUrl = `${server.baseUrl}/api/learner/audio-assets/${text.narration.id}/content?publicationId=${publicationId}`;
    assert.equal((await fetch(audioUrl)).status, 401);
    assert.equal((await api(`/admin/audio-assets/${text.narration.id}/content`, 'GET', undefined, learnerToken)).status, 403);
    const audio = await fetch(audioUrl, { headers: { authorization: `Bearer ${learnerToken}`, range: 'bytes=-4' } });
    assert.equal(audio.status, 206); assert.equal((await audio.arrayBuffer()).byteLength, 4);
    const clipUrl = `${server.baseUrl}/api/learner/audio-assets/${learning[0].learning.clip.id}/content?publicationId=${publicationId}`;
    assert.equal((await fetch(clipUrl, { headers: { authorization: `Bearer ${learnerToken}` } })).status, 200);
    assert.equal((await fetch(audioUrl.replace(text.narration.id, 'not-in-release'), { headers: { authorization: `Bearer ${learnerToken}` } })).status, 404);
    const wordState = { publicationId, textReleaseId: text.textReleaseId, occurrenceId: learning[0].id, status: 'LEARNING', clientUpdatedAt: new Date().toISOString() };
    assert.equal((await api('/learner/word-state', 'PUT', wordState, learnerToken)).status, 200);
    assert.equal((await api('/learner/word-state', 'PUT', { ...wordState, status: 'LEARNED', clientUpdatedAt: '2020-01-01T00:00:00.000Z' }, learnerToken)).body.word.status, 'LEARNING');
    assert.equal((await api(`/learner/publications/${publicationId}`)).body.words.length, 0, 'states are user-scoped');
    assert.equal((await api('/learner/word-state', 'PUT', { ...wordState, occurrenceId: text.occurrences.find((o: any) => !o.learning).id }, learnerToken)).status, 404);
    await api('/learner/reader-progress', 'PUT', { publicationId, textReleaseId: text.textReleaseId, lastSample: text.narration.frameCount, completed: true, clientUpdatedAt: new Date().toISOString() }, learnerToken);
    await setTranslations(prisma, { textId: f.texts[1].id, entryId: f.texts[1].entries[0].id, translations: [{ languageCode: 'hy', translation: 'Փոփոխություն' }] });
    const updated = await f.publish();
    assert.notEqual(updated.body.publicationId, publicationId);
    const current = await api(`/learner/lessons/${f.lesson.id}/manifest`, 'GET', undefined, learnerToken);
    assert.equal(current.body.manifest.texts[0].textReleaseId, text.textReleaseId);
    assert.equal((await api('/learner/lessons', 'GET', undefined, learnerToken)).body.lessons.find((l: any) => l.id === f.lesson.id).completedTexts, 1);
    const pinned = await api(`/learner/publications/${publicationId}`, 'GET', undefined, learnerToken);
    assert.equal(pinned.body.manifest.texts[1].occurrences.find((o: any) => o.learning).learning.translations[0].translation, 'կատու');
    await api(`/admin/lessons/${f.lesson.id}/unpublish`, 'POST', {});
    assert.equal((await fetch(audioUrl, { headers: { authorization: `Bearer ${learnerToken}` } })).status, 404);
    assert.equal((await api(`/learner/publications/${publicationId}`, 'GET', undefined, learnerToken)).status, 404);
    assert.equal((await api('/lessons/' + f.lesson.id)).body.lesson.status, 'DRAFT');
    const restored = await f.publish();
    assert.equal(restored.status, 201);
    assert.notEqual(restored.body.publicationId, updated.body.publicationId);
    const republished = await api(`/learner/publications/${restored.body.publicationId}`, 'GET', undefined, learnerToken);
    assert.equal(republished.body.words[0].status, 'LEARNING');
    assert.equal(republished.body.progress[0].completed, true);
    assert.equal((await api(`/learner/publications/${updated.body.publicationId}`, 'GET', undefined, learnerToken)).status, 404);
    assert.equal((await fetch(audioUrl, { headers: { authorization: `Bearer ${learnerToken}` } })).status, 404);
  });

  it('blocks lost vocabulary atomically even when the draft looks ready, and honors explicit removal', async () => {
    const f = await fixture(2);
    const t = f.texts[1];
    const first = await f.publish();
    // Simulate an older editor that lost all selections without an explicit removal.
    await prisma.textVocabularyEntry.updateMany({ where: { alignmentId: t.ws.currentAlignmentId! }, data: { selected: false } });
    const blocked = await f.publish();
    assert.equal(blocked.status, 422);
    assert.equal(blocked.body.code, 'VOCABULARY_LOSS');
    assert.equal(blocked.body.textId, t.id);
    assert.deepEqual(blocked.body.missingWords, ['cat', 'cat']);
    assert.equal(await countReleases(f.texts.map(text => text.id)), 2);
    assert.equal((await prisma.lesson.findUniqueOrThrow({ where: { id: f.lesson.id } })).currentPublicationId, first.body.publicationId);
    await setSelection(prisma, { textId: t.id, alignmentId: t.ws.currentAlignmentId!,
      changes: t.cats.map(o => ({ occurrenceId: o.id, selected: true })) });
    await removeCats(t);
    const result = await f.publish();
    assert.equal(result.status, 201);
    const latest = (await api(`/learner/publications/${result.body.publicationId}`)).body.manifest;
    assert.equal(latest.texts[1].occurrences.filter((o: any) => o.learning).length, 0);
    assert.equal(latest.texts[0].occurrences.filter((o: any) => o.learning).length, 2);
  });

  it('remembers deliberate removals and reversals on a draft regenerated before vocabulary IDs were preserved', async () => {
    const f = await fixture(); const t = f.texts[0];
    assert.equal((await f.publish()).status, 201);
    const alignmentId = (await generate(f.lesson.id, t.id, runSentenceJob)).currentAlignmentId!;
    await prisma.textVocabularyEntry.updateMany({ where: { alignmentId }, data: { originId: null } });
    const cat = await prisma.wordOccurrence.findFirstOrThrow({ where: { alignmentId, surfaceText: 'cat' }, orderBy: { ordinal: 'asc' } });
    const select = (selected: boolean) => setSelection(prisma, { textId: t.id, alignmentId, changes: [{ occurrenceId: cat.id, selected }] });
    const removed = async () => (await prisma.textWorkspace.findUniqueOrThrow({ where: { textId: t.id } })).removedVocabularyIds;
    const [entry] = await select(false);
    assert.deepEqual(new Set(await removed()), new Set([entry.id, t.entries[0].id]));
    await select(true);
    assert.deepEqual(await removed(), []);
    await select(false);
    await saveContentRevision(prisma, { textId: t.id, actorId: admin.user.id, sourceLanguage: 'en', text: 'A dog sees a cat.' });
    await generate(f.lesson.id, t.id, runSentenceJob);
    const published = await f.publish();
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const latest = (await api(`/learner/publications/${published.body.publicationId}`)).body.manifest;
    assert.deepEqual(latest.texts[0].occurrences.flatMap((o: any) =>
      o.learning?.translations.map((t: any) => t.translation) ?? []), ['երկրորդ կատու']);
  });

  it('preserves learner choices after withdrawal, an edit and a second regeneration, including legacy remapped entries', async () => {
    const f = await fixture();
    const t = f.texts[0];
    const publish = async () => {
      const result = await f.publish();
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return (await api(`/learner/publications/${result.body.publicationId}`, 'GET', undefined, learnerToken)).body;
    };
    const first = await publish();
    const clientUpdatedAt = new Date().toISOString();
    for (const [index, cat] of t.cats.entries()) {
      await api('/learner/word-state', 'PUT', { publicationId: first.publicationId,
        textReleaseId: first.manifest.texts[0].textReleaseId, occurrenceId: cat.id, clientUpdatedAt,
        status: index ? 'LEARNED' : 'LEARNING' }, learnerToken);
    }
    await api(`/admin/lessons/${f.lesson.id}/unpublish`, 'POST', {});
    for (const text of ['A CAT sees a cat.', 'Now a CAT sees a cat.']) {
      await saveContentRevision(prisma, { textId: t.id, actorId: admin.user.id, sourceLanguage: 'en', text });
      const ws = await generate(f.lesson.id, t.id, runSentenceJob);
      if (text.startsWith('A ')) {
        // Rollout compatibility with an already-edited draft without origin IDs.
        await prisma.textVocabularyEntry.updateMany({ where: { alignmentId: ws.currentAlignmentId! }, data: { originId: null } });
      }
      const current = await publish();
      const statuses = new Map(current.words.map((word: any) => [word.occurrenceId, word.status]));
      const selected = current.manifest.texts[0].occurrences.filter((word: any) => word.learning);
      assert.deepEqual(selected.map((word: any) => statuses.get(word.id)), ['LEARNING', 'LEARNED']);
      assert.equal((await api(`/learner/publications/${first.publicationId}`, 'GET', undefined, learnerToken)).status, 404);
    }
  });

  it('keeps individual learner choices for retained spans across edited releases and leaves new duplicates alone', async () => {
    const f = await fixture(); const t = f.texts[0];
    const manifest = async (id: string) => (await api(`/learner/publications/${id}`, 'GET', undefined, learnerToken)).body;
    const first = (await f.publish()).body.publicationId;
    const original = (await manifest(first)).manifest.texts[0];
    const clientUpdatedAt = new Date().toISOString();
    for (const [index, cat] of t.cats.entries()) {
      assert.equal((await api('/learner/word-state', 'PUT', { publicationId: first,
        textReleaseId: original.textReleaseId, occurrenceId: cat.id, clientUpdatedAt,
        status: index ? 'LEARNED' : 'LEARNING' }, learnerToken)).status, 200);
    }
    const pinned = await manifest(first);
    // A title-only publication reuses the release, so rows may refer to an older publication.
    await api(`/lessons/${f.lesson.id}`, 'PATCH', { title: 'Edited title' });
    assert.equal((await f.publish()).status, 201);
    await saveContentRevision(prisma, { textId: t.id, actorId: admin.user.id, sourceLanguage: 'en',
      text: 'Today, A cat sees a cat. Another cat sleeps.' });
    const ws = await generate(f.lesson.id, t.id, runSentenceJob);
    const cats = await prisma.wordOccurrence.findMany({ where: { alignmentId: ws.currentAlignmentId!, surfaceText: 'cat' }, orderBy: { ordinal: 'asc' } });
    const [added] = await setSelection(prisma, { textId: t.id, alignmentId: ws.currentAlignmentId!, changes: [{ occurrenceId: cats[2].id, selected: true }] });
    await setTranslations(prisma, { textId: t.id, entryId: added.id, translations: [{ languageCode: 'hy', translation: 'կատու' }] });
    await prepareLegacyClips(prisma, t.id);
    const updated = await f.publish();
    assert.equal(updated.status, 201);
    const current = await manifest(updated.body.publicationId);
    const release = current.manifest.texts[0].textReleaseId;
    assert.notEqual(release, original.textReleaseId);
    assert.equal(current.words.length, 2);
    for (const word of current.words) {
      assert.equal(word.clientUpdatedAt, clientUpdatedAt);
      assert.equal(word.publicationId, updated.body.publicationId);
      assert.equal(word.textReleaseId, release);
    }
    const library = (await api('/learner/words', 'GET', undefined, learnerToken)).body.words;
    assert.deepEqual(library.filter((item: any) => item.textReleaseId === release).map((item: any) => item.status),
      ['LEARNING', 'LEARNED', 'NEW']);
    assert.equal((await api(`/learner/publications/${updated.body.publicationId}`)).body.words.length, 0);
    assert.deepEqual(await manifest(first), pinned);
  });

  it('keeps a learner mark on the second identical phrase through a move and typography edits', async () => {
    const text = 'We look up. We look up. They wait.';
    const created = await api('/lessons', 'POST', { title: 'Duplicate phrases', items: [{ text }] });
    const lessonId = created.body.lesson.id, textId = created.body.lesson.items[0].id;
    const ws = await generate(lessonId, textId, runSentenceJob);
    const words = await prisma.wordOccurrence.findMany({ where: { alignmentId: ws.currentAlignmentId! }, orderBy: { ordinal: 'asc' } });
    const [phrase] = await setSelection(prisma, { textId, alignmentId: ws.currentAlignmentId!,
      changes: [{ occurrenceId: words[4].id, endOccurrenceId: words[5].id, selected: true }] });
    await setTranslations(prisma, { textId, entryId: phrase.id, translations: [{ languageCode: 'hy', translation: 'նայել վերև' }] });
    await prepareLegacyClips(prisma, textId);
    const publish = async () => {
      const result = await api(`/admin/lessons/${lessonId}/publish`, 'POST', {});
      assert.equal(result.status, 201, JSON.stringify(result.body));
      return (await api(`/learner/publications/${result.body.publicationId}`, 'GET', undefined, learnerToken)).body;
    };
    const original = await publish();
    const clipId = original.manifest.texts[0].occurrences.find((o: any) => o.learning).learning.clip.id;
    await api(`/learner/publications/${original.publicationId}/activate-vocabulary`, 'POST', { clientUpdatedAt: new Date().toISOString() }, learnerToken);
    for (const changed of ['We stand. We look up. They wait.', 'We look up. They wait. We stand.', 'We LOOK  up. They wait. We stand.']) {
      await saveContentRevision(prisma, { textId, actorId: admin.user.id, sourceLanguage: 'en', text: changed });
      await generate(lessonId, textId, runSentenceJob);
      const current = await publish();
      const [term] = current.manifest.texts[0].occurrences.filter((o: any) => o.learning);
      assert.equal(term.charStart, changed.toLowerCase().indexOf('look'));
      assert.equal(term.learning.clip.id, clipId);
      assert.equal(term.learning.translations[0].translation, 'նայել վերև');
      assert.deepEqual(current.words.map((w: any) => [w.occurrenceId, w.status]), [[term.id, 'LEARNING']]);
    }
  });

  it('keeps translations and learner status on the original sentence when the new opening repeats its first words', async () => {
    const f = await fixture();
    const t = f.texts[0];
    const first = await f.publish();
    const previous = await api(`/learner/publications/${first.body.publicationId}`, 'GET', undefined, learnerToken);
    assert.equal((await api('/learner/word-state', 'PUT', { publicationId: first.body.publicationId,
      textReleaseId: previous.body.manifest.texts[0].textReleaseId, occurrenceId: t.cats[0].id,
      status: 'LEARNED', clientUpdatedAt: new Date().toISOString() }, learnerToken)).status, 200);
    await saveContentRevision(prisma, { textId: t.id, actorId: admin.user.id, sourceLanguage: 'en',
      text: 'A cat sleeps. A cat sees a cat.' });
    const ws = await generate(f.lesson.id, t.id, runSentenceJob);
    const alignmentId = ws.currentAlignmentId!;
    const cats = await prisma.wordOccurrence.findMany({ where: { alignmentId, surfaceText: 'cat' }, orderBy: { ordinal: 'asc' } });
    const [added] = await setSelection(prisma, { textId: t.id, alignmentId, changes: [{ occurrenceId: cats[0].id, selected: true }] });
    await setTranslations(prisma, { textId: t.id, entryId: added.id, translations: [{ languageCode: 'hy', translation: 'նոր կատու' }] });
    await prepareLegacyClips(prisma, t.id);
    const updated = await f.publish();
    assert.equal(updated.status, 201);
    const current = await api(`/learner/publications/${updated.body.publicationId}`, 'GET', undefined, learnerToken);
    const words = current.body.manifest.texts[0].occurrences.filter((word: any) => word.learning);
    assert.deepEqual(words.map((word: any) => word.learning.translations[0].translation), ['նոր կատու', 'կատու', 'երկրորդ կատու']);
    assert.deepEqual(current.body.words.map((word: any) => [word.occurrenceId, word.status]), [[cats[1].id, 'LEARNED']]);
  });

  it('does not copy a word choice to a new phrase starting at that same occurrence', async () => {
    const f = await fixture(); const t = f.texts[0];
    const first = await f.publish();
    const path = `/learner/publications/${first.body.publicationId}/activate-vocabulary`;
    assert.equal((await api(path, 'POST', { clientUpdatedAt: new Date().toISOString() }, learnerToken)).status, 200);
    const alignmentId = t.ws.currentAlignmentId!;
    const verb = await prisma.wordOccurrence.findFirstOrThrow({ where: { alignmentId, surfaceText: 'sees' } });
    await setSelection(prisma, { textId: t.id, alignmentId, changes: [{ occurrenceId: t.cats[0].id, selected: false }] });
    const [phrase] = await setSelection(prisma, { textId: t.id, alignmentId,
      changes: [{ occurrenceId: t.cats[0].id, endOccurrenceId: verb.id, selected: true }] });
    await setTranslations(prisma, { textId: t.id, entryId: phrase.id, translations: [{ languageCode: 'hy', translation: 'կատուն տեսնում է' }] });
    await prepareLegacyClips(prisma, t.id);
    const updated = await f.publish();
    assert.equal(updated.status, 201);
    const manifest = await api(`/learner/publications/${updated.body.publicationId}`, 'GET', undefined, learnerToken);
    assert.deepEqual(manifest.body.words.map((word: any) => word.occurrenceId), [t.cats[1].id]);
  });

  it('retains a late narration as history without attaching it to an edited text', async () => {
    const f = await fixture(); const t = f.texts[0];
    const late = await prisma.audioJob.create({ data: { textId: t.id, kind: 'GENERATE_NARRATION', status: 'RUNNING', actorId: admin.user.id,
      idempotencyKey: crypto.randomUUID(), requestHash: 'test', requestPayload: { contentRevisionId: t.ws.currentContentRevisionId, voiceId: 'synthetic-mock' } } });
    await removeCats(t);
    const revised = await saveContentRevision(prisma, { textId: t.id, actorId: admin.user.id, text: 'New words now.', sourceLanguage: 'en' });
    await runLegacyNarrationTestJob(prisma, late);
    const workspace = await prisma.textWorkspace.findUniqueOrThrow({ where: { textId: t.id } });
    assert.equal(workspace.currentContentRevisionId, revised.revision.id);
    assert.equal(workspace.currentNarrationId, null); assert.equal(workspace.currentAlignmentId, revised.workspace.currentAlignmentId);
    assert.equal((await prisma.audioJob.findUniqueOrThrow({ where: { id: late.id } })).status, 'SUCCEEDED');
  });

  it('bulk selects all texts of one pinned lesson without adding words from another lesson', async () => {
    const f = await fixture(2), other = await fixture();
    const published = await f.publish(); await other.publish();
    const path = `/learner/publications/${published.body.publicationId}/activate-vocabulary`;
    assert.equal((await api(path, 'POST', { clientUpdatedAt: new Date().toISOString() }, learnerToken)).body.activatedCount, 4);
    const words = (await api('/learner/words', 'GET', undefined, learnerToken)).body.words;
    assert.equal(words.filter((w: any) => w.lessonId === f.lesson.id && w.status === 'LEARNING').length, 4);
    assert.equal(words.filter((w: any) => w.lessonId === other.lesson.id && w.status === 'LEARNING').length, 0);
    assert.equal((await api(path, 'POST', { clientUpdatedAt: '2099-01-01T00:00:00.000Z' }, learnerToken)).status, 400);
  });

  it('deletes published lessons and pinned versions while preserving learner history and audio reused by another lesson', async () => {
    const f = await fixture(2), other = await fixture();
    const first = await f.publish(); await other.publish();
    const publicationId = first.body.publicationId;
    const manifest = (await api(`/learner/publications/${publicationId}`, 'GET', undefined, learnerToken)).body.manifest;
    const text = manifest.texts[0], occurrence = text.occurrences.find((o: any) => o.learning);
    const key = { publicationId, textReleaseId: text.textReleaseId, clientUpdatedAt: new Date().toISOString() };
    await api('/learner/word-state', 'PUT', { ...key, occurrenceId: occurrence.id, status: 'LEARNED' }, learnerToken);
    await api('/learner/reader-progress', 'PUT', { ...key, lastSample: 10, completed: false }, learnerToken);
    // Reuse this lesson's clip through the normal library preference in another lesson.
    const recording = await prisma.vocabularyRecording.findFirstOrThrow({ where: { assetId: occurrence.learning.clip.id }, include: { meaning: true } });
    const preference = await prisma.vocabularyPreference.findUnique({ where: { meaningId_voiceId: { meaningId: recording.meaningId, voiceId: recording.voiceId } } });
    assert.equal((await api(`/admin/vocabulary/meanings/${recording.meaningId}/preference`, 'PUT', {
      voiceId: recording.voiceId, recordingId: recording.id, expectedRecordingId: preference?.recordingId ?? null,
    })).status, 200);
    await api(`/lessons/${f.lesson.id}`, 'PATCH', { title: 'A second publication' });
    const second = await f.publish();
    assert.notEqual(second.body.publicationId, publicationId);
    const savedState = await prisma.readerWordState.findMany({ where: { publicationId } });
    const savedProgress = await prisma.readerProgress.findMany({ where: { publicationId } });
    assert.equal((await api(`/lessons/${f.lesson.id}`, 'DELETE')).status, 204);
    assert.equal((await api('/learner/lessons', 'GET', undefined, learnerToken)).body.lessons.some((l: any) => l.id === f.lesson.id), false);
    assert.equal((await api('/learner/words', 'GET', undefined, learnerToken)).body.words.some((w: any) => w.lessonId === f.lesson.id), false);
    for (const id of [publicationId, second.body.publicationId]) {
      assert.equal((await api(`/learner/publications/${id}`, 'GET', undefined, learnerToken)).status, 404);
      assert.equal((await api(`/learner/publications/${id}/activate-vocabulary`, 'POST', { clientUpdatedAt: new Date().toISOString() }, learnerToken)).status, 404);
      const url = `${server.baseUrl}/api/learner/audio-assets/${text.narration.id}/content?publicationId=${id}`;
      assert.equal((await fetch(url, { headers: { authorization: `Bearer ${learnerToken}` } })).status, 404);
    }
    assert.equal((await api('/learner/word-state', 'PUT', { ...key, occurrenceId: occurrence.id, status: 'NEW' }, learnerToken)).status, 404);
    assert.deepEqual(await prisma.readerWordState.findMany({ where: { publicationId } }), savedState);
    assert.deepEqual(await prisma.readerProgress.findMany({ where: { publicationId } }), savedProgress);
    assert.equal(await prisma.textRelease.count({ where: { textId: { in: f.texts.map(t => t.id) } } }), 2);
    assert.equal(await prisma.lessonPublication.count({ where: { lessonId: f.lesson.id, revokedAt: { not: null } } }), 2);
    assert.ok(await prisma.vocabularyRecording.findUnique({ where: { id: recording.id } }));
    assert.equal((await api(`/admin/vocabulary/${recording.meaning.termId}`)).status, 200);
    const words = (await api('/learner/words', 'GET', undefined, learnerToken)).body.words;
    const reused = words.find((w: any) => w.lessonId === other.lesson.id && w.occurrence.learning.clip.id === recording.assetId);
    assert.ok(reused, 'another lesson still uses the retained library recording');
    const url = `${server.baseUrl}/api/learner/audio-assets/${recording.assetId}/content?publicationId=${reused.publicationId}`;
    assert.equal((await fetch(url, { headers: { authorization: `Bearer ${learnerToken}` } })).status, 200);
  });
});
