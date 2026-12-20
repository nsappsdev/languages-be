import { strict as assert } from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { startTestServer, createTestAdminUser, prisma, config, type TestServer } from './helpers/authoringTestApp';
import { installFakeElevenLabsFetch } from './helpers/fakeElevenLabsFetch';
import { runGenerateNarrationJob } from '../../lib/textAudioPipeline';

describe('admin sentence explanations', () => {
  let server: TestServer;
  let token: string;
  before(async () => { server = await startTestServer(); token = (await createTestAdminUser()).token; });
  after(async () => { await server.close(); });
  async function api(path: string, method = 'GET', body?: unknown, auth = token) {
    const response = await fetch(`${server.baseUrl}/api${path}`, { method, headers: { 'content-type': 'application/json', 'Idempotency-Key': crypto.randomUUID(), ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  }
  async function lesson(text: string) {
    const created = await api('/lessons', 'POST', { title: `Explanations ${crypto.randomUUID()}`, items: [{ text }] });
    assert.equal(created.status, 201);
    const id = created.body.lesson.id, textId = created.body.lesson.items[0].id;
    return { id, textId, path: `/admin/lessons/${id}/texts/${textId}` };
  }
  it('only lets admins save exact current sentence spans, reloads independently, and excludes learner data', async () => {
    const first = await lesson('Same sentence. Same sentence.');
    const second = await lesson('Same sentence. Same sentence.');
    const initial = await api(first.path);
    const revision = initial.body.text.contentRevision.id;
    const version = initial.body.text.draftVersion;
    const sentences = (await api(`${first.path}/occurrences`)).body.sentences;
    assert.equal(sentences.length, 2);
    assert.equal(sentences[0].explanation ?? null, null);
    const payload = (sentenceId: string, explanation: string, contentRevisionId = revision, expectedDraftVersion = version) => ({ sentenceId, explanation, contentRevisionId, expectedDraftVersion });
    assert.equal((await api(`${first.path}/sentences/${sentences[0].id}/explanation`, 'PUT', payload(sentences[0].id, 'A first explanation'), '')).status, 401);
    const outsider = await prisma.user.create({ data: { email: `${crypto.randomUUID()}@example.test`, name: 'Learner', role: 'user', authProvider: 'test', emailVerified: true } });
    const jwt = await import('jsonwebtoken');
    const { config } = await import('./helpers/authoringTestApp');
    const learnerToken = jwt.default.sign({ sub: outsider.id }, config.jwtSecret);
    assert.equal((await api(`${first.path}/sentences/${sentences[0].id}/explanation`, 'PUT', payload(sentences[0].id, 'No'), learnerToken)).status, 403);
    assert.equal((await api(`${first.path}/sentences/${sentences[0].id}/explanation`, 'PUT', payload(sentences[0].id, 'No', 'old-revision'))).status, 409);
    assert.equal((await api(`${first.path}/sentences/${sentences[0].id}/explanation`, 'PUT', payload(sentences[1].id, 'No'))).status, 400);
    assert.equal((await api(`${first.path}/sentences/sentence-99/explanation`, 'PUT', payload('sentence-99', 'No'))).status, 422);
    assert.equal((await api(`${first.path}/sentences/${sentences[0].id}/explanation`, 'PUT', payload(sentences[0].id, 'x'.repeat(5001)))).status, 400);
    assert.equal((await api(`${first.path}/sentences/${sentences[0].id}/explanation`, 'PUT', payload(sentences[0].id, 'A first explanation'))).status, 200);
    assert.equal((await api(`${first.path}/sentences/${sentences[1].id}/explanation`, 'PUT', payload(sentences[1].id, 'A second explanation'))).status, 200);
    const reloaded = await api(first.path);
    assert.deepEqual(reloaded.body.text.sentenceExplanations.map((s: any) => s.explanation), ['A first explanation', 'A second explanation']);
    assert.equal((await api(second.path)).body.text.sentenceExplanations.length, 0);
    assert.equal((await api(`${first.path}/occurrences`)).body.sentences[0].explanation, undefined);
    assert.equal((await api(first.path, 'GET', undefined, learnerToken)).status, 403);
    const joined = await api(`${first.path}/sentences`, 'PUT', { contentRevisionId: revision, expectedDraftVersion: version, sentenceEndOffsets: [initial.body.text.contentRevision.text.length] });
    assert.equal(joined.status, 200);
    assert.deepEqual((await api(first.path)).body.text.sentenceExplanations, []);
    assert.equal((await api(`${first.path}/sentences/${sentences[0].id}/explanation`, 'PUT', payload(sentences[0].id, 'stale'))).status, 409);
    const joinedVersion = (await api(first.path)).body.text.draftVersion;
    assert.equal((await api(`${first.path}/sentences`, 'PUT', { contentRevisionId: revision, expectedDraftVersion: joinedVersion, sentenceEndOffsets: [initial.body.text.contentRevision.text.lastIndexOf('Same sentence.'), initial.body.text.contentRevision.text.length] })).status, 200);
    const restored = await api(first.path);
    assert.deepEqual(restored.body.text.sentenceExplanations.map((s: any) => s.explanation), ['A first explanation', 'A second explanation']);
    assert.equal((await api(`${first.path}/sentences/${sentences[1].id}/explanation`, 'PUT', payload(sentences[1].id, '   ', revision, restored.body.text.draftVersion))).status, 200);
    assert.deepEqual((await api(first.path)).body.text.sentenceExplanations.map((s: any) => s.explanation), ['A first explanation']);
    const current = await api(first.path);
    const changed = await api(`${first.path}/content-revisions`, 'POST', { text: 'Changed sentence.', sourceLanguage: 'en' });
    assert.equal(changed.status, 201);
    assert.deepEqual((await api(first.path)).body.text.sentenceExplanations, []);
    assert.equal((await api(`${first.path}/sentences/sentence-0/explanation`, 'PUT', payload('sentence-0', 'stale', revision, current.body.text.draftVersion))).status, 409);
  });

  it('publishes only shared explanations, keeping pinned copies and the reader release stable', async () => {
    config.elevenLabs.apiKey = 'synthetic-test';
    config.elevenLabs.defaultVoiceId = 'synthetic-test';
    const restoreFetch = installFakeElevenLabsFetch();
    try {
      const item = await lesson('Reader sentence. Reader sentence.');
      const workspace = (await api(item.path)).body.text;
      const sentence = (await api(`${item.path}/occurrences`)).body.sentences[0];
      assert.equal((await api(`${item.path}/sentences/${sentence.id}/explanation`, 'PUT', {
        contentRevisionId: workspace.contentRevision.id, expectedDraftVersion: workspace.draftVersion,
        sentenceId: sentence.id, explanation: 'Admin-only marker for a published sentence',
      })).status, 200);
      const request = await api(`${item.path}/narration-jobs`, 'POST', { contentRevisionId: workspace.contentRevision.id });
      assert.equal(request.status, 202);
      const job = await prisma.audioJob.update({ where: { id: request.body.job.id }, data: { status: 'RUNNING' } });
      await runGenerateNarrationJob(prisma, job);
      assert.equal((await prisma.audioJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'SUCCEEDED');
      assert.equal((await api(item.path)).body.text.sentenceExplanations[0].explanation, 'Admin-only marker for a published sentence');
      const published = await api(`/admin/lessons/${item.id}/publish`, 'POST', {});
      assert.equal(published.status, 201, JSON.stringify(published.body));
      const learner = await api(`/learner/lessons/${item.id}/manifest`);
      assert.equal(learner.status, 200);
      assert.equal(JSON.stringify(learner.body).includes('Admin-only marker'), false);
      assert.equal(JSON.stringify(learner.body).includes('sentenceExplanations'), false);
      const releaseId = learner.body.manifest.texts[0].textReleaseId;
      const active = (await api(item.path)).body.text;
      assert.equal(active.sentenceExplanations[0].showToLearners, false);
      const second = (await api(`${item.path}/occurrences`)).body.sentences[1];
      const save = (explanation: string, showToLearners: boolean) =>
        api(`${item.path}/sentences/${second.id}/explanation`, 'PUT', {
          contentRevisionId: active.contentRevision.id, expectedDraftVersion: active.draftVersion,
          sentenceId: second.id, explanation, showToLearners,
        });
      const publish = () => api(`/admin/lessons/${item.id}/publish`, 'POST', {});
      const current = async () => (await api(`/learner/lessons/${item.id}/manifest`)).body.manifest.texts[0];
      assert.equal((await save('  Բացատրություն  ', true)).status, 200);
      assert.equal((await current()).sentences[1].explanation, undefined);
      const shared = await publish();
      assert.equal(shared.status, 201);
      const visible = await current();
      assert.equal(visible.textReleaseId, releaseId);
      assert.equal(visible.sentences[0].explanation, undefined);
      assert.equal(visible.sentences[1].explanation, 'Բացատրություն');
      assert.equal((await publish()).status, 200);
      assert.equal((await save('Private edit', false)).status, 200);
      assert.equal((await publish()).status, 201);
      assert.equal((await current()).textReleaseId, releaseId);
      assert.equal((await current()).sentences[1].explanation, undefined);
      const pinned = await api(`/learner/publications/${shared.body.publicationId}`);
      assert.equal(pinned.body.manifest.texts[0].sentences[1].explanation, 'Բացատրություն');
    } finally { restoreFetch(); }
  });
});
