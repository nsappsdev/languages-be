import { strict as assert } from 'node:assert';
import { after, before, describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { config, createTestAdminUser, prisma, startTestServer, TestServer } from './helpers/authoringTestApp';
import { installFakeElevenLabsFetch } from './helpers/fakeElevenLabsFetch';
import { decodeWav } from '../../lib/pcmWav';

describe('ElevenLabs voice selection', () => {
  const originalFetch = global.fetch;
  const originalKey = config.elevenLabs.apiKey;
  let server: TestServer, admin: string, learner: string;
  const list = (token: string) => originalFetch(server.baseUrl + '/api/admin/elevenlabs/voices', {
    headers: { authorization: 'Bearer ' + token },
  });
  const preview = (voiceId: string, text: string, token = admin) => originalFetch(server.baseUrl + '/api/admin/elevenlabs/preview', {
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    method: 'POST', body: JSON.stringify({ voiceId, text }),
  });
  const settings = (body?: object, token = admin) => originalFetch(server.baseUrl + '/api/settings', {
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    method: body ? 'PATCH' : 'GET', body: JSON.stringify(body),
  });
  before(async () => {
    server = await startTestServer();
    admin = (await createTestAdminUser()).token;
    const user = await prisma.user.create({ data: { role: 'learner', email: randomUUID() + '@example.test', name: 'Reader' } });
    learner = jwt.sign({ sub: user.id }, config.jwtSecret);
    config.elevenLabs.apiKey = 'fake-read-key';
  });
  after(async () => {
    global.fetch = originalFetch;
    config.elevenLabs.apiKey = originalKey;
    await prisma.appSettings.updateMany({ where: { id: 'global' }, data: { vocabularyAudioMode: 'cut', vocabularyVoiceId: null } });
    await server.close();
    await prisma.$disconnect();
  });

  it('loads all pages, exposes only IDs and names to admins, and checks the selected ID before saving', async () => {
    const calls: (string | null)[] = [];
    global.fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin + url.pathname, 'https://api.elevenlabs.io/v2/voices');
      assert.equal(new Headers(init?.headers).get('xi-api-key'), 'fake-read-key');
      const cursor = url.searchParams.get('next_page_token');
      calls.push(cursor);
      return Response.json(cursor
        ? { voices: [{ voice_id: 'a', name: 'Anna' }, { voice_id: 'b', name: 'Bella' }], has_more: false }
        : { voices: [{ voice_id: 'b', name: 'Bella', samples: ['private'] }], has_more: true, next_page_token: 'p+2' });
    };
    assert.equal((await list(learner)).status, 403);
    assert.deepEqual(calls, []);
    const response = await list(admin);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { voices: [{ voiceId: 'a', name: 'Anna' }, { voiceId: 'b', name: 'Bella' }] });
    assert.deepEqual(calls, [null, 'p+2']);
    const choice = { vocabularyAudioMode: 'selected_voice', vocabularyVoiceId: 'a' };
    assert.equal((await settings(choice, learner)).status, 403);
    assert.equal((await settings(choice)).status, 200);
    assert.equal((await settings({ ...choice, vocabularyVoiceId: 'unknown' })).status, 400);
    assert.equal((await settings({ vocabularyVoiceId: null })).status, 400);
    assert.equal((await (await settings()).json()).settings.vocabularyVoiceId, 'a');
    assert.equal((await (await settings(undefined, learner)).json()).settings.vocabularyVoiceId, undefined);
  });

  it('reports missing access without disclosing credentials or blocking a switch back to cuts', async () => {
    global.fetch = async () => new Response('fake-read-key', { status: 403 });
    const failed = await list(admin);
    assert.equal(failed.status, 502);
    const message = (await failed.json()).message;
    assert.match(message, /permission/);
    assert.doesNotMatch(message, /fake-read-key/);
    assert.equal((await settings({ vocabularyAudioMode: 'selected_voice', vocabularyVoiceId: 'b' })).status, 502);
    assert.equal((await settings({ vocabularyAudioMode: 'cut' })).status, 200);
    assert.equal((await (await settings()).json()).settings.vocabularyVoiceId, null);
    global.fetch = async () => Response.json({ voices: [], has_more: true, next_page_token: 'loop' });
    assert.equal((await list(admin)).status, 502);
  });

  describe('admin voice previews', () => {
    const originalRoot = process.env.AUDIO_AUTHORING_STORAGE_ROOT;
    const samples: [string, string][] = [];
    let root: string;
    before(async () => {
      root = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-preview-'));
      process.env.AUDIO_AUTHORING_STORAGE_ROOT = root;
      config.elevenLabs.apiKey = 'fake-preview-key';
      installFakeElevenLabsFetch();
      const synthetic = global.fetch;
      global.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/v2/voices')
          return Response.json({ voices: ['one', 'two', 'lost', 'busy'].map(voice_id => ({ voice_id })), has_more: false });
        const { text } = JSON.parse(String(init?.body));
        samples.push([url.pathname.split('/')[3], text]);
        if (text === 'timeout' || url.pathname.includes('/lost/')) throw new Error('fake-preview-key');
        if (text === 'limited' || url.pathname.includes('/busy/')) return Response.json({ detail: 'fake-preview-key' }, { status: 429 });
        return synthetic(input, init);
      };
    });
    after(async () => {
      if (originalRoot === undefined) delete process.env.AUDIO_AUTHORING_STORAGE_ROOT;
      else process.env.AUDIO_AUTHORING_STORAGE_ROOT = originalRoot;
      await fs.rm(root, { recursive: true, force: true });
    });

    it('denies learners, invalid text and unknown voices before synthesis', async () => {
      assert.equal((await preview('one', 'Hello world', learner)).status, 403);
      for (const text of ['  ', 'x'.repeat(5001)]) assert.equal((await preview('one', text)).status, 400);
      assert.equal((await preview('../unlisted', 'Hi')).status, 400);
      assert.equal(samples.length, 0);
    });

    it('persists one private WAV per voice, merges concurrent requests and only stores the default phrase', async () => {
      const start = samples.length;
      const responses = await Promise.all([preview('one', 'Hello world'), preview('one', 'Hello world')]);
      const replay = await preview('one', 'Hello world');
      assert.equal(replay.headers.get('x-voice-preview'), 'cached');
      assert.equal(replay.headers.get('cache-control'), 'private, no-store');
      assert.match(replay.headers.get('content-type')!, /audio\/wav/);
      const bytes = Buffer.from(await replay.arrayBuffer());
      assert.ok(decodeWav(bytes).frameCount > 0);
      for (const response of responses) assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
      assert.equal((await preview('two', 'Hello world')).headers.get('x-voice-preview'), 'generated');
      const custom = 'Ember, or amber?';
      for (let i = 0; i < 2; i++) assert.equal((await preview('one', custom)).headers.get('x-voice-preview'), 'generated');
      assert.deepEqual(samples.slice(start), [['one', 'Hello world'], ['two', 'Hello world'], ['one', custom], ['one', custom]]);
      const files = await fs.readdir(path.join(root, 'voice-previews'));
      assert.equal(files.length, 2);
      assert.ok(files.every(name => /^[a-f0-9]{64}\.wav$/.test(name)));

      // Simulate a server dying before the atomic rename, leaving only
      // staging files. A restart should not cause another paid request.
      for (const file of files) {
        const fullPath = path.join(root, 'voice-previews', file);
        await fs.rename(fullPath, fullPath + '.pending');
        await fs.utimes(fullPath + '.pending', 0, 0);
      }
      const interrupted = await preview('one', 'Hello world');
      assert.equal(interrupted.status, 409);
      assert.match((await interrupted.json()).message, /history.*\.pending/);
      assert.equal(samples.length - start, 4);
    });

    it('reports possible charges without disclosing credentials or retrying automatically', async () => {
      const start = samples.length;
      const timeout = await preview('one', 'timeout');
      assert.equal(timeout.status, 502);
      const warning = (await timeout.json()).message;
      assert.match(warning, /credits/);
      assert.doesNotMatch(warning, /fake-preview-key/);
      const limited = await preview('two', 'limited');
      assert.equal(limited.status, 429);
      assert.doesNotMatch(await limited.text(), /fake-preview-key/);
      assert.equal(samples.length - start, 2);
    });

    it('blocks repeated default sample charges after a timeout but releases a rejected request', async () => {
      const start = samples.length;
      assert.equal((await preview('lost', 'Hello world')).status, 502);
      assert.equal((await preview('lost', 'Hello world')).status, 409);
      assert.equal((await preview('busy', 'Hello world')).status, 429);
      assert.equal((await preview('busy', 'Hello world')).status, 429);
      assert.deepEqual(samples.slice(start).map(([voice]) => voice), ['lost', 'busy', 'busy']);
    });
  });
});
