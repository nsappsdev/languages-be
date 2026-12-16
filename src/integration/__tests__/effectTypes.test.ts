import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import { config, createTestAdminUser, prisma, startTestServer, TestServer } from './helpers/authoringTestApp';

describe('admin effect types', () => {
  let server: TestServer;
  let adminToken: string;
  let learnerToken: string;

  before(async () => {
    server = await startTestServer();
    adminToken = (await createTestAdminUser()).token;
    const learner = await prisma.user.create({
      data: { email: `effect-${randomUUID()}@example.test`, name: 'Test learner', role: 'learner' },
    });
    learnerToken = jwt.sign({ sub: learner.id }, config.jwtSecret, { expiresIn: '1h' });
  });

  after(async () => {
    await server.close();
    await prisma.$disconnect();
  });

  function request(token: string, name?: string) {
    return fetch(`${server.baseUrl}/api/admin/effect-types`, {
      method: name === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
      body: name === undefined ? undefined : JSON.stringify({ name }),
    });
  }

  it('lists the two built-in effects with stable IDs', async () => {
    const response = await request(adminToken);
    assert.equal(response.status, 200);
    const { effectTypes } = await response.json();
    assert.ok(effectTypes.some((e: { id: string; name: string }) => e.id === 'heartbeat' && e.name === 'Heartbeat'));
    assert.ok(effectTypes.some((e: { id: string; name: string }) => e.id === 'color_change' && e.name === 'Color Change'));
  });

  it('stores a custom name once even when two admins submit it concurrently', async () => {
    const name = `Լույս ${randomUUID()}`;
    const results = await Promise.all([request(adminToken, `  ${name}  `), request(adminToken, name)]);
    assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
    const { effectType } = await results.find(r => r.status === 201)!.json();
    assert.equal(effectType.name, name);
    const list = await (await request(adminToken)).json();
    assert.deepEqual(list.effectTypes.filter((e: { id: string }) => e.id === effectType.id), [effectType]);
  });

  it('rejects blank or oversized names and duplicates of seeded names', async () => {
    assert.equal((await request(adminToken, '  ')).status, 400);
    assert.equal((await request(adminToken, 'a'.repeat(101))).status, 400);
    assert.equal((await request(adminToken, '  color   CHANGE  ')).status, 409);
  });

  it('requires admin access for both listing and adding', async () => {
    for (const name of [undefined, 'New effect']) {
      assert.equal((await request('', name)).status, 401);
      assert.equal((await request(learnerToken, name)).status, 403);
    }
  });

  it('sends selected effect IDs to learners and preserves them on older admin edits', async () => {
    type Mode = { id: string; unknownWordEffectTypeId?: string };
    const settingsUrl = `${server.baseUrl}/api/settings`;
    const readModes = async (token: string): Promise<Mode[]> => {
      const res = await fetch(settingsUrl, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(res.status, 200);
      return (await res.json()).settings.readingModes;
    };
    const saveModes = (readingModes: Mode[], token = adminToken) => fetch(settingsUrl, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ readingModes }),
    });
    const existing = await readModes(adminToken);
    const created = await request(adminToken, `Glow ${randomUUID()}`);
    assert.equal(created.status, 201);
    const { effectType } = await created.json();
    const ids: Record<string, string> = { introduction: 'heartbeat', teaching: effectType.id, deep_learning: 'color_change' };
    const modes = existing.map(mode => ({ ...mode, unknownWordEffectTypeId: ids[mode.id] })).reverse();
    try {
      assert.equal((await saveModes(modes, learnerToken)).status, 403);
      assert.equal((await saveModes(modes)).status, 200);
      assert.deepEqual(await readModes(adminToken), modes);
      const legacyModes = modes.map(({ unknownWordEffectTypeId, ...mode }) => mode);
      assert.deepEqual(await readModes(learnerToken), modes);
      assert.equal((await saveModes([...legacyModes].reverse())).status, 200);
      const expected = [...modes].reverse();
      assert.deepEqual(await readModes(adminToken), expected);
      assert.deepEqual(await readModes(learnerToken), expected);
      assert.equal((await saveModes(modes.map(mode => ({ ...mode, unknownWordEffectTypeId: 'missing-id' })))).status, 400);
      assert.deepEqual(await readModes(adminToken), expected);
    } finally {
      await prisma.appSettings.update({ where: { id: 'global' }, data: { readingModes: existing } });
    }
  });
});
