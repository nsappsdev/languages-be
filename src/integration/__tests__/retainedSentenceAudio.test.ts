import { strict as assert } from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { createTestAdminUser, prisma, startTestServer, TestServer } from './helpers/authoringTestApp';
import { installFakeElevenLabsFetch } from './helpers/fakeElevenLabsFetch';
import { runLegacyNarrationTestJob } from './helpers/legacyClips';
import { runGenerateNarrationJob } from '../../lib/textAudioPipeline';
import { runGenerateVocabularyJob } from '../../lib/standaloneVocabulary';

describe('preserving recorded takes through draft changes', () => {
  let server: TestServer, token: string, restore: () => void;
  before(async () => {
    server = await startTestServer();
    token = (await createTestAdminUser()).token;
    restore = installFakeElevenLabsFetch();
  });
  after(async () => { restore(); await server.close(); await prisma.$disconnect(); });

  async function api(route: string, method = 'GET', body?: unknown, expected = 200) {
    const res = await fetch(server.baseUrl + '/api' + route, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, expected, JSON.stringify(result).slice(0, 300));
    return result;
  }
  const run = async (id: string) => {
    const job = await prisma.audioJob.update({ where: { id }, data: { status: 'RUNNING' } });
    if (job.kind === 'GENERATE_NARRATION') await runGenerateNarrationJob(prisma, job);
    else await runGenerateVocabularyJob(prisma, job);
    const result = await prisma.audioJob.findUniqueOrThrow({ where: { id } });
    assert.equal(result.status, 'SUCCEEDED', result.errorMessage ?? '');
  };

  async function fixture(text: string, legacy = false) {
    const { lesson } = await api('/lessons', 'POST', { title: 'Retain recordings', items: [{ text }] }, 201);
    const textId = lesson.items[0].id;
    const base = '/admin/lessons/' + lesson.id + '/texts/' + textId;
    const workspace = async () => (await api(base)).text;
    const edit = async (value: string) => api(base + '/content-revisions', 'POST', {
      text: value, expectedDraftVersion: (await workspace()).draftVersion,
    }, 201);
    const takes = async (): Promise<(string | null)[]> => (await workspace()).sentences.map((s: { assetId: string | null }) => s.assetId);
    const queue = async (options = {}) => (await api(base + '/narration-jobs', 'POST', {
      contentRevisionId: (await workspace()).contentRevision.id, voiceProfileId: 'synthetic-test', ...options,
    }, 202)).job.id;
    const generate = async (options = {}) => run(await queue(options));
    const publish = (status: number) => api('/admin/lessons/' + lesson.id + '/publish', 'POST', {}, status);
    const words = () => api(base + '/occurrences');
    const clips = async () => (await words()).occurrences.filter((w: {selected: boolean}) => w.selected)
      .map((w: {clipAssetId: string}) => w.clipAssetId);
    const select = async (indices: number[]) => {
      const source = await words();
      await api(base + '/vocabulary/import', 'POST', {
        alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
        entries: indices.map(i => ({ occurrenceId: source.occurrences[i].id, translation: 'Հայերեն' + i })),
      });
      const plan = await api(base + '/vocabulary/audio-plan');
      await run((await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: plan.draftVersion }, 202)).job.id);
    };
    if (legacy) {
      const job = await prisma.audioJob.update({ where: { id: await queue() }, data: { status: 'RUNNING' } });
      await runLegacyNarrationTestJob(prisma, job);
    } else await generate();
    return { textId, base, workspace, edit, takes, queue, generate, publish, clips, select };
  }

  it('reserves the second take before allocating a new duplicate and retains it through a retry and undo', async () => {
    const original = 'We look up. We look up.';
    const f = await fixture(original);
    const [first, second] = await f.takes();
    assert.ok(first && second && first !== second);
    await f.select([4]);
    const clips = await f.clips();
    assert.ok(clips[0]);
    const oldAlignment = (await f.workspace()).alignmentSummary.id;
    await f.edit('We stand. We look up.');
    await api(f.base + '/occurrences?alignmentId=' + oldAlignment, 'GET', undefined, 409);
    assert.deepEqual(await f.takes(), [null, second]);
    await f.generate();
    assert.deepEqual(await f.clips(), clips);
    await f.generate({ regenerateSentenceIndex: 0 });
    assert.equal((await f.takes())[1], second);
    await f.edit(original);
    assert.deepEqual(await f.takes(), [first, second]);
    await f.generate();
    assert.deepEqual(await f.clips(), clips);
    await f.publish(201);
  });

  it('keeps clip previews visible while publication is blocked by a retake or a partial split', async () => {
    const text = 'We look up. They wait.';
    const f = await fixture(text);
    await f.select([2, 4]);
    const original = await f.clips();
    const job = await f.queue({ regenerateSentenceIndex: 0 });
    assert.deepEqual(await f.clips(), original);
    await f.publish(422);
    await run(job);
    const current = await f.workspace();
    const both = await f.clips();
    assert.equal(both[1], original[1]);
    await api(f.base + '/sentences', 'PUT', { contentRevisionId: current.contentRevision.id,
      expectedDraftVersion: current.draftVersion, sentenceEndOffsets: [text.indexOf('up'), text.indexOf('They'), text.length] });
    await f.generate({ sentenceIndex: 0 });
    assert.deepEqual(await f.clips(), both);
    await f.publish(422);
    await f.generate();
    assert.deepEqual(await f.clips(), both);
    await f.publish(201);
  });

  it('keeps shared standalone recordings when a legacy lesson switches to sentence narration', async () => {
    const word = 'lantern' + crypto.randomUUID().replace(/-/g, '');
    const f = await fixture(`The ${word} glows.`, true);
    await f.select([1]);
    const clips = await f.clips();
    assert.ok(clips[0]);
    const entry = await prisma.textVocabularyEntry.findFirstOrThrow({ where: { textId: f.textId } });
    assert.ok(entry.recordingId);
    await f.edit(`The ${word} shines.`);
    assert.deepEqual(await f.clips(), clips);
    await f.generate({ voiceProfileId: 'different-narrator' });
    assert.deepEqual(await f.clips(), clips);
    await f.publish(201);
  });

  it('retains valid saved clips when a sentence has no usable timing and still blocks publication', async () => {
    const f = await fixture('We look up. They wait.');
    await f.select([1, 4]);
    const clips = await f.clips();
    assert.ok(clips[0] && clips[1]);
    const alignmentId = (await f.workspace()).alignmentSummary.id;
    await prisma.wordOccurrence.updateMany({ where: { alignmentId, ordinal: 1 }, data: { speechEndSample: null } });
    assert.deepEqual(await f.clips(), clips);
    await f.publish(422);
  });

  it('keeps the active map and previews when legacy narration enters the retry queue', async () => {
    const f = await fixture('The sky is blue.');
    await f.select([1]);
    const current = await f.workspace();
    const old = await f.clips();
    const job = await prisma.audioJob.create({ data: { textId: f.textId, kind: 'GENERATE_NARRATION', actorId: 'legacy-test',
      status: 'FAILED', retryable: true, idempotencyKey: crypto.randomUUID(), requestHash: crypto.randomUUID(),
      requestPayload: { contentRevisionId: current.contentRevision.id, voiceId: 'synthetic-test' } } });
    await api('/admin/audio-jobs/' + job.id + '/retry', 'POST', {}, 202);
    assert.equal((await f.workspace()).alignmentSummary.id, current.alignmentSummary.id);
    assert.deepEqual(await f.clips(), old);
    await f.publish(422);
  });
});
