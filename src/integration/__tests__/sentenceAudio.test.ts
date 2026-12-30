import { Prisma } from '@prisma/client';
import { strict as assert } from 'node:assert';
import { after, before, describe, it } from 'node:test';
import { startTestServer, createTestAdminUser, prisma, config, TestServer } from './helpers/authoringTestApp';
import { installFakeElevenLabsFetch } from './helpers/fakeElevenLabsFetch';
import { runGenerateNarrationJob } from '../../lib/textAudioPipeline';
import { computeRequestHash, failExpiredVocabularyJobs } from '../../lib/audioJobs';
import { readAudioAssetRange } from '../../lib/audioAssetStorage';
import * as wordClipExtraction from '../../lib/wordClipExtraction';
import { decodeWav } from '../../lib/pcmWav';
import { runGenerateVocabularyJob, type VocabularyAudioPayload } from '../../lib/standaloneVocabulary';

describe('sentence generation through authoring API', () => {
  let server: TestServer;
  let token: string;
  let restore: () => void;
  let calls: { text: string; voiceId: string; previous_text?: string; next_text?: string }[] = [];
  let failText = '';
  let uncertain = false;
  let misaligned = '';
  let malformed = '';
  let repairRequests = 0;
  let repairFailure = false;
  let budgetUsed = 100;
  const alternate = 'AlternateVoice000001';
  before(async () => {
    config.elevenLabs.apiKey = 'synthetic-test';
    config.elevenLabs.defaultVoiceId = 'synthetic-test';
    server = await startTestServer();
    token = (await createTestAdminUser()).token;
    restore = installFakeElevenLabsFetch();
    const synthetic = global.fetch;
    global.fetch = async (url, init) => {
      if (String(url).startsWith('https://api.elevenlabs.io/v2/voices?'))
        return Response.json({ voices: [{ voice_id: alternate, name: 'Alternate' }], has_more: false });
      if (String(url).endsWith('/user/subscription')) return new Response(JSON.stringify({ character_count: budgetUsed, character_limit: 1000000 }), { status: 200 });
      if (String(url).endsWith('/forced-alignment')) {
        repairRequests++;
        if (repairFailure) throw new Error('Connection lost after alignment dispatch');
        if ((init?.body as FormData).get('text') === misaligned) return new Response('{}', { status: 422 });
      }
      if (String(url).includes('/text-to-speech/')) {
        const body = JSON.parse(String(init?.body));
        calls.push({ ...body, voiceId: new URL(String(url)).pathname.split('/')[3] });
        if (body.text === failText) {
          failText = '';
          if (uncertain) throw new Error('Connection lost after dispatch');
          return new Response('{}', { status: 429 });
        }
      }
      const response = await synthetic(url, init);
      if (String(url).includes('/text-to-speech/') && JSON.parse(String(init?.body)).text === misaligned) {
        const body = await response.json();
        body.alignment.characters[0] = '#';
        return new Response(JSON.stringify(body), { status: 200 });
      }
      if (String(url).includes('/text-to-speech/') && JSON.parse(String(init?.body)).text === malformed) {
        const body = await response.json();
        body.alignment = { characters: ['A'] };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return response;
    };
  });
  after(async () => { restore(); await server.close(); await prisma.$disconnect(); });
  async function api(path: string, method = 'GET', body?: unknown, key = crypto.randomUUID()) {
    const response = await fetch(server.baseUrl + '/api' + path, { method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': key },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  async function create(text: string) {
    const lesson = (await api('/lessons', 'POST', { title: 'Sentence test', items: [{ text }] })).body.lesson;
    const base = `/admin/lessons/${lesson.id}/texts/${lesson.items[0].id}`;
    return { base, lesson, workspace: (await api(base)).body.text };
  }
  async function execute(id: string) {
    const job = await prisma.audioJob.update({ where: { id }, data: { status: 'RUNNING' } });
    await runGenerateNarrationJob(prisma, job);
    return prisma.audioJob.findUniqueOrThrow({ where: { id } });
  }

  it('uses the punctuation setting for new texts and only previews changes for existing drafts', async () => {
    const initial = (await api('/settings')).body.settings.lessonSplitPunctuation;
    const patch = (lessonSplitPunctuation: string) => api('/settings', 'PATCH', { lessonSplitPunctuation });
    const text = 'First, listen: wait; go. Done.';
    const periods = [text.indexOf('.') + 1, text.length];
    const subset = [text.indexOf(':') + 1, text.indexOf(';') + 1, ...periods];
    calls = [];
    try {
      assert.equal(initial, '.,:;');
      assert.equal((await patch('.')).status, 200);
      for (const invalid of ['', ',:;', '.!', '.,,']) assert.equal((await patch(invalid)).status, 400);
      assert.equal((await api('/settings')).body.settings.lessonSplitPunctuation, '.');
      const existing = await create(text);
      assert.deepEqual(existing.workspace.sentenceEndOffsets, periods);
      const saved = () => prisma.textWorkspace.findUniqueOrThrow({ where: { textId: existing.workspace.id } });
      const before = await saved();
      assert.deepEqual(before.sentenceEndOffsets, periods);

      const changed = await patch('.:;');
      assert.equal(changed.status, 200);
      assert.equal(changed.body.settings.lessonSplitPunctuation, '.:;');
      const preview = (await api(existing.base)).body.text;
      assert.deepEqual(preview.automaticSentenceEndOffsets, subset);
      assert.deepEqual(preview.sentenceEndOffsets, periods);
      assert.deepEqual(preview.sentences, existing.workspace.sentences);
      assert.deepEqual(await saved(), before);

      const { base, workspace } = await create(text);
      assert.deepEqual(workspace.sentenceEndOffsets, subset);
      assert.deepEqual(workspace.automaticSentenceEndOffsets, subset);
      const joined = await api(base + '/sentences', 'PUT', { contentRevisionId: workspace.contentRevision.id,
        expectedDraftVersion: workspace.draftVersion, sentenceEndOffsets: periods });
      assert.equal(joined.status, 200);
      const prefix = 'Start: here. ';
      assert.equal((await api(base + '/content-revisions', 'POST', { text: prefix + text })).status, 201);
      const edited = (await api(base)).body.text;
      const newEnds = [prefix.indexOf(':') + 1, prefix.indexOf('.') + 1];
      assert.deepEqual(edited.sentenceEndOffsets, [...newEnds, ...periods.map(end => end + prefix.length)]);
      assert.deepEqual(edited.automaticSentenceEndOffsets, [...newEnds, ...subset.map(end => end + prefix.length)]);
      assert.equal(await prisma.audioJob.count({ where: { textId: { in: [existing.workspace.id, workspace.id] } } }), 0);
      assert.equal(calls.length, 0);
    } finally {
      assert.equal((await patch(initial)).status, 200);
    }
  });

  it('selects and imports before audio, generates one sentence first, and preserves translations through a saved split', async () => {
    calls = [];
    const text = 'We look after cats. They look after dogs.';
    const { base, lesson, workspace } = await create(text);
    const source = (await api(base + '/occurrences')).body;
    assert.equal(source.occurrences.length, 8);
    assert.ok(source.occurrences.every((word: any) => word.speechStartSample === null));
    const imported = await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
      entries: [{ occurrenceId: source.occurrences[1].id, endOccurrenceId: source.occurrences[2].id, translation: 'հոգ տանել' }] });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal((await api(base + '/vocabulary/audio-plan')).status, 200);
    const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id, sentenceIndex: 1 });
    assert.equal((await execute(request.body.job.id)).status, 'SUCCEEDED');
    assert.deepEqual(calls.map(call => call.text), ['They look after dogs.']);
    const partial = (await api(base)).body.text;
    assert.equal(partial.sentences[0].assetId, null);
    assert.ok(partial.sentences[1].assetId);
    assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 422);
    assert.equal((await api(base + '/occurrences')).body.occurrences[1].translations[0].translation, 'հոգ տանել');
    const plan = await api(base + '/sentences', 'PUT', { contentRevisionId: workspace.contentRevision.id,
      expectedDraftVersion: partial.draftVersion, sentenceEndOffsets: [text.length] });
    assert.equal(plan.status, 200);
    const joined = (await api(base)).body.text;
    assert.equal(joined.sentences.length, 1);
    assert.equal(calls.length, 1, 'saving sentence breaks never dispatches speech generation');
    assert.equal((await api(base + '/occurrences')).body.occurrences[1].translations[0].translation, 'հոգ տանել');
    const finish = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
    assert.equal((await execute(finish.body.job.id)).status, 'SUCCEEDED');
    assert.equal(calls.at(-1)!.text, text, 'generation uses the saved sentence plan');
    assert.equal((await api(base + '/readiness')).body.readiness.readyForPublication, true);
    assert.equal(await prisma.audioAsset.count({ where: { textId: lesson.items[0].id, kind: 'NARRATION' } }), 0);
  });

  it('imports more than 500 matching occurrences before any audio exists', async () => {
    const { base, lesson } = await create(Array.from({ length: 501 }, () => 'cat').join(' ') + '.');
    const source = (await api(base + '/occurrences')).body;
    const imported = await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
      entries: source.occurrences.map((word: any) => ({ occurrenceId: word.id, translation: 'կատու' })) });
    assert.equal(imported.status, 200, JSON.stringify(imported.body));
    assert.equal(imported.body.importedCount, 501);
    assert.equal(await prisma.audioJob.count({ where: { textId: lesson.items[0].id } }), 0);
  });

  it('reports the specific sentence with bad timing while keeping the whole text selectable', async () => {
    const { base, lesson, workspace } = await create('A clear sentence. A mismatched sentence.');
    misaligned = 'A mismatched sentence.';
    const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
    assert.equal((await execute(request.body.job.id)).status, 'SUCCEEDED');
    misaligned = '';
    const current = (await api(base)).body.text;
    assert.ok(current.sentences[1].alignmentIssue);
    assert.ok(!current.sentences[0].alignmentIssue);
    const source = (await api(base + '/occurrences')).body;
    assert.equal(source.occurrences.length, 6);
    assert.equal(source.occurrences[0].mappingStatus, 'MAPPED');
    assert.equal(source.occurrences[4].mappingStatus, 'UNMAPPED');
    assert.equal((await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
      entries: [{ occurrenceId: source.occurrences[4].id, translation: 'անհամապատասխան' }] })).status, 200);
    assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 422);
  });

  it('reuses existing audio with rounded end timestamps and publishes without another provider request', async () => {
    calls = [];
    const { base, lesson, workspace } = await create('SPY');
    const input = { contentRevisionId: workspace.contentRevision.id };
    const requested = await api(base + '/narration-jobs', 'POST', input);
    assert.equal((await execute(requested.body.job.id)).status, 'SUCCEEDED');
    assert.equal(calls.length, 1);
    const saved = await prisma.sentenceAudio.findFirstOrThrow({ where: { textId: lesson.items[0].id }, include: { asset: true } });
    const asset = saved.asset!;
    const originalAudio = Buffer.from(readAudioAssetRange(asset.storageKey, 0, asset.byteLength)!.buffer);
    const alignment = saved.rawAlignment as { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] };
    alignment.character_end_times_seconds[alignment.characters.length - 1] = (asset.frameCount! + 6) / asset.sampleRate!;
    await prisma.sentenceAudio.update({ where: { id: saved.id }, data: { rawAlignment: alignment } });
    await prisma.audioTiming.deleteMany({ where: { assetId: asset.id } });
    const oldWorkspace = await prisma.textWorkspace.findUniqueOrThrow({ where: { textId: lesson.items[0].id } });
    await prisma.textAlignment.update({ where: { id: oldWorkspace.currentAlignmentId! }, data: { algorithmVersion: 2, status: 'NEEDS_REVIEW' } });
    const cached = (await api(base)).body.text;
    assert.equal(cached.sentences[0].alignmentIssue, undefined);
    const refresh = await api(base + '/narration-jobs', 'POST', input);
    assert.equal((await execute(refresh.body.job.id)).status, 'SUCCEEDED');
    assert.equal(calls.length, 1, 'existing audio is reused, not regenerated');
    const occurrence = (await api(base + '/occurrences')).body.occurrences[0];
    assert.equal(occurrence.speechEndSample, asset.frameCount);
    const after = await prisma.sentenceAudio.findUniqueOrThrow({ where: { id: saved.id } });
    assert.equal(after.assetId, asset.id);
    assert.deepEqual(after.rawAlignment, alignment, 'provider timestamps remain unchanged');
    assert.deepEqual(readAudioAssetRange(asset.storageKey, 0, asset.byteLength)!.buffer, originalAudio);
    const published = await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {});
    assert.equal(published.status, 201, JSON.stringify(published.body));
    assert.equal(calls.length, 1, 'publication also makes no provider request');
  });

  it('automatically repairs malformed new timings once while preserving the generated recording', async () => {
    calls = []; repairRequests = 0;
    malformed = 'Repair this sentence.';
    const { base, lesson, workspace } = await create(malformed);
    const requested = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
    assert.equal((await execute(requested.body.job.id)).status, 'SUCCEEDED');
    malformed = '';
    assert.equal(calls.length, 1);
    assert.equal(repairRequests, 1);
    const saved = await prisma.sentenceAudio.findFirstOrThrow({ where: { textId: lesson.items[0].id } });
    assert.deepEqual(saved.rawAlignment, { characters: ['A'] });
    const current = (await api(base)).body.text;
    assert.equal(current.sentences[0].assetId, saved.assetId);
    assert.equal(current.sentences[0].alignmentIssue, undefined);
    assert.equal(current.alignmentSummary.status, 'OK');
    const repair = await api(base + '/timing-repair-jobs', 'POST', { contentRevisionId: current.contentRevision.id, expectedDraftVersion: current.draftVersion });
    assert.equal((await execute(repair.body.job.id)).status, 'SUCCEEDED');
    assert.equal(repairRequests, 1);
    assert.equal(calls.length, 1);
    assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 201);
  });

  it('honors the usage ceiling and repairs existing timings without generating missing sentences', async () => {
    calls = []; repairRequests = 0; budgetUsed = 300000;
    malformed = 'Saved audio.';
    const { base, workspace } = await create('Saved audio. Missing audio.');
    const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id, sentenceIndex: 0 });
    assert.equal((await execute(request.body.job.id)).status, 'SUCCEEDED');
    malformed = '';
    assert.equal(repairRequests, 0);
    const current = (await api(base)).body.text;
    assert.match(current.sentences[0].repairError, /usage limit/);
    assert.equal(current.sentences[1].assetId, null);
    budgetUsed = 100;
    const key = crypto.randomUUID();
    const input = { contentRevisionId: current.contentRevision.id, expectedDraftVersion: current.draftVersion };
    const repair = await api(base + '/timing-repair-jobs', 'POST', input, key);
    assert.equal((await execute(repair.body.job.id)).status, 'SUCCEEDED');
    assert.equal((await api(base + '/timing-repair-jobs', 'POST', input, key)).body.job.id, repair.body.job.id);
    const after = (await api(base)).body.text;
    assert.equal(after.sentences[0].alignmentIssue, undefined);
    assert.equal(after.sentences[0].assetId, current.sentences[0].assetId);
    assert.equal(after.sentences[1].assetId, null);
    assert.equal(calls.length, 1, 'repair never generates a missing sentence');
    assert.equal(repairRequests, 1);
  });

  it('does not repeat an uncertain alignment request or break the text editor', async () => {
    calls = []; repairRequests = 0; repairFailure = true;
    malformed = 'Keep this audio.';
    const { base, workspace } = await create(malformed);
    const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
    assert.equal((await execute(request.body.job.id)).status, 'SUCCEEDED');
    malformed = ''; repairFailure = false;
    const current = (await api(base)).body.text;
    assert.equal(current.sentences[0].canRepair, false);
    assert.ok(current.sentences[0].assetId);
    assert.equal((await api(base + '/occurrences')).body.occurrences.length, 3);
    const repair = await api(base + '/timing-repair-jobs', 'POST', { contentRevisionId: current.contentRevision.id, expectedDraftVersion: current.draftVersion });
    assert.equal((await execute(repair.body.job.id)).status, 'SUCCEEDED');
    assert.equal(calls.length, 1);
    assert.equal(repairRequests, 1);
  });

  it('upgrades existing drafts without losing translations, clips or immutable publications', async () => {
    calls = []; repairRequests = 0;
    const { base, lesson, workspace } = await create('Keep my words.');
    const source = (await api(base + '/occurrences')).body;
    await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
      entries: [{ occurrenceId: source.occurrences[2].id, translation: 'բառեր' }] });
    const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
    await execute(request.body.job.id);
    const plan = (await api(base + '/vocabulary/audio-plan')).body;
    const wordJob = (await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: plan.draftVersion })).body.job;
    await runGenerateVocabularyJob(prisma, await prisma.audioJob.update({ where: { id: wordJob.id }, data: { status: 'RUNNING' } }));
    const published = await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {});
    assert.equal(published.status, 201);
    const immutable = await prisma.lessonPublication.findUniqueOrThrow({ where: { id: published.body.publicationId } });
    const before = (await api(base)).body.text;
    await prisma.textAlignment.update({ where: { id: before.alignmentSummary.id }, data: { algorithmVersion: 2 } });
    assert.equal((await api(base)).body.text.alignmentSummary.id, before.alignmentSummary.id, 'correct older timings retain their identities');
    assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 200, 'unchanged publication is reused');
    await prisma.textWorkspace.update({ where: { textId: lesson.items[0].id }, data: { timingValidationKey: null } });
    await prisma.textAlignment.update({ where: { id: before.alignmentSummary.id }, data: { algorithmVersion: 2, status: 'NEEDS_REVIEW' } });
    const after = (await api(base)).body.text;
    assert.equal(after.alignmentSummary.status, 'OK');
    assert.notEqual(after.alignmentSummary.id, before.alignmentSummary.id);
    assert.equal(after.sentences[0].assetId, before.sentences[0].assetId);
    const words = (await api(base + '/occurrences')).body.occurrences;
    assert.equal(words[2].translations[0].translation, 'բառեր');
    assert.equal(words[2].selected, true);
    assert.ok(words[2].clipAssetId);
    assert.equal((await api(base + '/readiness')).body.readiness.readyForPublication, true);
    assert.deepEqual(await prisma.lessonPublication.findUniqueOrThrow({ where: { id: immutable.id } }), immutable);
    assert.equal(calls.length, 1); assert.equal(repairRequests, 0);
    assert.equal((await api(base)).body.text.alignmentSummary.id, after.alignmentSummary.id, 'upgrade runs once');
  });

  it('does not dispatch a repair after the source text changes', async () => {
    calls = []; repairRequests = 0;
    const { base, workspace } = await create('Original audio.');
    await execute((await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id })).body.job.id);
    const current = (await api(base)).body.text;
    const input = { contentRevisionId: current.contentRevision.id, expectedDraftVersion: current.draftVersion };
    assert.equal((await api(base + '/timing-repair-jobs', 'POST', { ...input, expectedDraftVersion: -1 })).status, 400);
    assert.equal((await api(base + '/timing-repair-jobs', 'POST', { ...input, expectedDraftVersion: current.draftVersion - 1 })).status, 409);
    const repair = await api(base + '/timing-repair-jobs', 'POST', input);
    await api(base + '/content-revisions', 'POST', { text: 'Changed source.', sourceLanguage: 'en' });
    assert.equal((await execute(repair.body.job.id)).status, 'FAILED');
    assert.equal(calls.length, 1); assert.equal(repairRequests, 0);
  });

  it('repairs an existing full recording without converting it to sentence generation', async () => {
    calls = []; repairRequests = 0;
    const { base, lesson, workspace } = await create('Legacy audio.');
    const job = await prisma.audioJob.create({ data: { textId: lesson.items[0].id, kind: 'GENERATE_NARRATION', actorId: 'legacy-test',
      idempotencyKey: crypto.randomUUID(), requestHash: crypto.randomUUID(), requestPayload: { contentRevisionId: workspace.contentRevision.id, voiceId: 'synthetic-test' } } });
    assert.equal((await execute(job.id)).status, 'SUCCEEDED');
    const old = await prisma.textWorkspace.findUniqueOrThrow({ where: { textId: lesson.items[0].id } });
    const narration = await prisma.textNarration.findUniqueOrThrow({ where: { id: old.currentNarrationId! } });
    await prisma.textAlignment.update({ where: { id: old.currentAlignmentId! }, data: { algorithmVersion: 1 } });
    await prisma.textNarration.update({ where: { id: narration.id }, data: { rawAlignment: { characters: ['invalid'] } } });
    const current = (await api(base)).body.text;
    assert.equal(current.alignmentSummary.status, 'NEEDS_REVIEW');
    const repair = await api(base + '/timing-repair-jobs', 'POST', { contentRevisionId: current.contentRevision.id, expectedDraftVersion: current.draftVersion });
    assert.equal((await execute(repair.body.job.id)).status, 'SUCCEEDED');
    const after = (await api(base)).body.text;
    assert.equal(after.narration.assetId, narration.assetId);
    assert.equal(after.alignmentSummary.status, 'OK');
    assert.equal(calls.length, 1); assert.equal(repairRequests, 1);
    assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 201);
  });

  it('saves and prepares 20,000 characters as independent requests and rejects 20,001', async () => {
    const limit = (await api('/settings')).body.settings.maxLessonTextCharacters;
    try {
      assert.equal((await api('/settings', 'PATCH', { maxLessonTextCharacters: 20_000 })).status, 200);
      const short = await create('A phrase. '.repeat(2000));
      assert.equal(short.workspace.sentences.length, 2000);
      const plan = await api(short.base + '/narration-jobs', 'POST', {
        contentRevisionId: short.workspace.contentRevision.id, sentenceIndex: 1500,
        sentenceEndOffsets: Array.from({ length: 2000 }, (_, i) => (i + 1) * 10),
      });
      assert.equal(plan.status, 202);
      calls = [];
      assert.equal((await execute(plan.body.job.id)).status, 'SUCCEEDED');
      assert.equal(calls.length, 1);
      const lines = Array.from({ length: 100 }, (_, i) => ('Line ' + i + ' ').padEnd(198, 'a') + '.');
      const text = lines.join(' ') + ' ';
      assert.equal(text.length, 20_000);
      const { base, workspace, lesson } = await create(text);
      assert.equal(workspace.contentRevision.text, text);
      assert.equal((await api(base + '/content-revisions', 'POST', { text: text + 'x' })).status, 400);
      calls = [];
      const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
      assert.equal(request.status, 202);
      assert.equal((await execute(request.body.job.id)).status, 'SUCCEEDED');
      assert.deepEqual(calls.map(c => c.text), lines);
      assert.equal((await api('/admin/lessons/' + lesson.id + '/publish', 'POST', {})).status, 201);
    } finally {
      await api('/settings', 'PATCH', { maxLessonTextCharacters: limit });
    }
  });

  it('keeps the selected voice and latest take through moves, neighbor edits and a return to the old text', async () => {
    const source = 'Start. Keep me. End.';
    const { base, workspace } = await create(source);
    const generate = async (contentRevisionId: string, extra = {}) => {
      const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId, ...extra });
      const job = await execute(request.body.job.id);
      assert.equal(job.status, 'SUCCEEDED');
      return (await api(base)).body.text.sentences as { assetId: string }[];
    };
    const original = await generate(workspace.contentRevision.id, { voiceProfileId: 'chosen' });
    // Simulate an existing recording created with both neighbors in its key.
    const legacy = computeRequestHash({ text: 'Keep me.', voiceId: 'chosen', previousText: 'Start.', nextText: 'End.',
      model: 'eleven_multilingual_v2', format: 'wav_24000', settingsVersion: 1 });
    await prisma.sentenceAudio.updateMany({ where: { assetId: original[1].assetId }, data: { requestHash: legacy } });
    calls = [];
    const edit = await api(base + '/content-revisions', 'POST', { text: 'Keep me. New. Start.' });
    const draft = (await api(base)).body.text;
    assert.equal(draft.sentences[0].assetId, original[1].assetId);
    const changed = await generate(edit.body.revision.id);
    assert.deepEqual(calls.map(c => c.text), ['New.']);
    assert.equal(changed[2].assetId, original[0].assetId);
    const take = await generate(edit.body.revision.id, { regenerateSentenceIndex: 0 });
    assert.notEqual(take[0].assetId, original[1].assetId);
    const undo = await api(base + '/content-revisions', 'POST', { text: source });
    const restored = await generate(undo.body.revision.id);
    assert.deepEqual(restored.map(s => s.assetId), [original[0].assetId, take[0].assetId, original[2].assetId]);
    assert.deepEqual(calls.map(c => c.text), ['New.', 'Keep me.']);
  });

  it('regenerates only the selected occurrence of a repeated line', async () => {
    const { base, workspace } = await create('Go. Go. Go. Go.');
    const generate = async (extra = {}) => {
      const request = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id, ...extra });
      assert.equal((await execute(request.body.job.id)).status, 'SUCCEEDED');
      return (await api(base)).body.text.sentences.map((s: { assetId: string }) => s.assetId);
    };
    const before = await generate();
    calls = [];
    const after = await generate({ regenerateSentenceIndex: 1 });
    assert.notEqual(before[1], after[1]);
    assert.deepEqual(after, [before[0], after[1], before[2], before[3]]);
    assert.equal(calls.length, 1);
  });

  it('saves edited sentence one with reviewed breaks and retains shifted vocabulary, notes and audio', async () => {
    const { base, workspace } = await create('Birds sing at dawn. We look up.');
    const request = await api(base + '/narration-jobs', 'POST', {
      contentRevisionId: workspace.contentRevision.id, sentenceEndOffsets: [11, 20, 31],
    });
    assert.equal((await execute(request.body.job.id)).status, 'SUCCEEDED');
    const occ = (await api(base + '/occurrences')).body;
    assert.equal((await api(base + '/vocabulary/import', 'POST', {
      alignmentId: occ.alignmentId, expectedDraftVersion: occ.draftVersion,
      entries: [{ occurrenceId: occ.occurrences[3].id, translation: 'լուսաբաց' },
        { occurrenceId: occ.occurrences[5].id, endOccurrenceId: occ.occurrences[6].id, translation: 'վեր նայել' }],
    })).status, 200);
    const saved = (await api(base)).body.text;
    assert.equal((await api(base + '/sentences/sentence-1/explanation', 'PUT', {
      contentRevisionId: saved.contentRevision.id, expectedDraftVersion: saved.draftVersion,
      sentenceId: 'sentence-1', explanation: 'Morning', showToLearners: true,
    })).status, 200);
    const current = (await api(base)).body.text;
    const text = 'The birds sing at dawn. We look up.';
    const edit = { text, expectedDraftVersion: current.draftVersion, sentenceEndOffsets: [15, 24, 35] };
    calls = [];
    assert.equal((await api(base + '/content-revisions', 'POST', { ...edit, sentenceEndOffsets: [2,35] })).status, 422);
    assert.equal((await api(base + '/content-revisions', 'POST', edit)).status, 201);
    assert.equal((await api(base + '/content-revisions', 'POST', edit)).status, 409);
    const updated = (await api(base)).body.text;
    assert.deepEqual(updated.sentences.map((s: {text: string}) => s.text), ['The birds sing', 'at dawn.', 'We look up.']);
    assert.deepEqual(updated.sentences.map((s: {assetId: string}) => s.assetId),
      [null, current.sentences[1].assetId, current.sentences[2].assetId]);
    assert.equal(updated.sentenceExplanations[0].explanation, 'Morning');
    const words = (await api(base + '/occurrences')).body.occurrences;
    assert.equal(words[4].translations[0].translation, 'լուսաբաց');
    assert.equal(words[6].translations[0].translation, 'վեր նայել');
    assert.equal(words[6].endOccurrenceId, words[7].id);
    assert.equal(calls.length, 0);
  });

  it('keeps a translation and explanation on the intact unit after inserting the same opening words', async () => {
    const text = 'The bank approves loans, and we pay.';
    const prefix = 'The bank of the river is wet, ';
    const { base } = await create(text);
    const original = (await api(base + '/occurrences')).body;
    assert.equal((await api(base + '/vocabulary/import', 'POST', {
      alignmentId: original.alignmentId, expectedDraftVersion: original.draftVersion,
      entries: [{ occurrenceId: original.occurrences[1].id, translation: 'բանկ' }],
    })).status, 200);
    const saved = (await api(base)).body.text;
    assert.equal((await api(base + '/sentences/sentence-0/explanation', 'PUT', {
      contentRevisionId: saved.contentRevision.id, expectedDraftVersion: saved.draftVersion,
      sentenceId: 'sentence-0', explanation: 'Financial institution', showToLearners: true,
    })).status, 200);
    assert.equal((await api(base + '/content-revisions', 'POST', { text: prefix + text })).status, 201);
    const updated = (await api(base)).body.text;
    assert.equal(updated.sentenceExplanations[0].charStart, prefix.length);
    assert.equal(updated.sentenceExplanations[0].explanation, 'Financial institution');
    const words = (await api(base + '/occurrences')).body.occurrences;
    assert.equal(words[1].selected, false);
    assert.equal(words[8].translations[0].translation, 'բանկ');
  });

  it('retains a phrase and explanation between two large replacements and rejects an unsafe remap', async () => {
    const passage = (word: string) => word.repeat(260).trim() + '.';
    const source = (word: string) => [passage(word), 'We look up.', passage(word)].join(' ');
    const { base } = await create(source('Old '));
    const original = (await api(base + '/occurrences')).body;
    const look = original.occurrences[261];
    const up = original.occurrences[262];
    assert.equal((await api(base + '/vocabulary/import', 'POST', {
      alignmentId: original.alignmentId, expectedDraftVersion: original.draftVersion,
      entries: [{ occurrenceId: look.id, endOccurrenceId: up.id, translation: 'վեր նայել' }],
    })).status, 200);
    const saved = (await api(base)).body.text;
    assert.equal((await api(base + '/sentences/sentence-1/explanation', 'PUT', {
      contentRevisionId: saved.contentRevision.id, expectedDraftVersion: saved.draftVersion,
      sentenceId: 'sentence-1', explanation: 'Look upwards', showToLearners: true,
    })).status, 200);
    assert.equal((await api(base + '/content-revisions', 'POST', { text: source('Longer ') })).status, 201);
    const updated = (await api(base)).body.text;
    assert.equal(updated.sentenceExplanations[0].explanation, 'Look upwards');
    const words = (await api(base + '/occurrences')).body.occurrences;
    assert.equal(words[261].translations[0].translation, 'վեր նայել');
    assert.equal(words[261].endOccurrenceId, words[262].id);
    const unsafe = await api(base + '/content-revisions', 'POST', { text: passage('Other ') + ' ' + passage('Other ') });
    assert.equal(unsafe.status, 422);
    assert.match(unsafe.body.message, /smaller edits/);
    assert.equal((await api(base)).body.text.contentRevision.id, updated.contentRevision.id);
  });

  it('reuses previous recordings after two edits and publishes with only two new speech requests', async () => {
    const source = 'A first line. A red fox. The middle, still here. A green tree. The end.';
    const { base, lesson, workspace } = await create(source);
    const ends = ['line.', 'fox.', 'middle,', 'here.', 'tree.', 'end.'].map(value => source.indexOf(value) + value.length);
    const generate = async (contentRevisionId: string, extra = {}) => {
      const result = await api(base + '/narration-jobs', 'POST', { contentRevisionId, ...extra });
      assert.equal(result.status, 202);
      assert.equal((await execute(result.body.job.id)).status, 'SUCCEEDED');
      return (await api(base)).body.text.sentences as { assetId: string | null }[];
    };
    const initial = await generate(workspace.contentRevision.id, { sentenceEndOffsets: ends });
    const text = source.replace('red', 'bright orange').replace('green', 'blue');
    calls = [];
    const edit = await api(base + '/content-revisions', 'POST', { text, sourceLanguage: 'en' });
    const revision = edit.body.revision.id;
    const draft = (await api(base)).body.text;
    assert.deepEqual(draft.sentences.map((s: { assetId: string | null }) => s.assetId),
      initial.map((s, index) => [1, 4].includes(index) ? null : s.assetId));
    assert.equal(calls.length, 0);
    const single = await generate(revision, { sentenceIndex: 1 });
    assert.equal(single[4].assetId, null);
    const final = await generate(revision);
    assert.deepEqual(calls.map(call => call.text), ['A bright orange fox.', 'A blue tree.']);
    for (const i of [0, 2, 3, 5]) assert.equal(final[i].assetId, initial[i].assetId);
    const published = await api('/admin/lessons/' + lesson.id + '/publish', 'POST', {});
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const forced = await generate(revision, { regenerateSentenceIndex: 2 });
    assert.notEqual(forced[2].assetId, initial[2].assetId);
    assert.equal(calls.length, 3);
  });

  it('recovers reviewed breaks for an already edited draft and never borrows a different voice', async () => {
    const { base, workspace } = await create('Start. One, two. End.');
    const run = async (body: object) => {
      const result = await api(base + '/narration-jobs', 'POST', body);
      assert.equal(result.status, 202);
      assert.equal((await execute(result.body.job.id)).status, 'SUCCEEDED');
    };
    await run({ contentRevisionId: workspace.contentRevision.id, sentenceEndOffsets: [6, 11, 16, 21] });
    const text = 'New start. One, two. End.';
    const edit = await api(base + '/content-revisions', 'POST', { text });
    const revision = edit.body.revision;
    await prisma.textWorkspace.update({ where: { textId: revision.textId }, data: { sentenceEndOffsets: Prisma.DbNull } });
    const draft = (await api(base)).body.text;
    assert.deepEqual(draft.sentences.map((s: { assetId: string | null }) => !!s.assetId), [false, true, true, true]);
    const secondEdit = await api(base + '/content-revisions', 'POST', { text: 'Updated start. One, two. End.' });
    assert.equal(secondEdit.status, 201);
    const recovered = (await api(base)).body.text;
    assert.deepEqual(recovered.sentenceEndOffsets, [14, 19, 24, 29]);
    calls = [];
    await run({ contentRevisionId: secondEdit.body.revision.id, sentenceEndOffsets: recovered.sentenceEndOffsets, voiceProfileId: 'another-voice' });
    assert.deepEqual(calls.map(call => call.text), ['Updated start.', 'One,', 'two.', 'End.']);
  });

  it('generates every sentence separately, publishes only sentence assets, and regenerates only the chosen sentence', async () => {
    calls = [];
    const { base, lesson, workspace } = await create('She felt overwhelmed. The noise faded. It was quiet.');
    const input = { contentRevisionId: workspace.contentRevision.id };
    const key = crypto.randomUUID();
    const requested = await api(base + '/narration-jobs', 'POST', input, key);
    assert.equal(requested.status, 202);
    assert.equal((await api(base + '/narration-jobs', 'POST', input, key)).body.job.id, requested.body.job.id);
    assert.equal((await execute(requested.body.job.id)).status, 'SUCCEEDED');
    assert.equal(calls.length, 3);
    assert.equal(calls[1].previous_text, undefined);
    assert.equal(calls[1].next_text, undefined);
    const first = (await api(base)).body.text;
    assert.equal(first.narration.sentences.length, 3);
    assert.equal(first.narration.assetId, null);
    assert.equal(await prisma.audioAsset.count({ where: { textId: lesson.items[0].id, kind: 'NARRATION' } }), 0);
    for (const sentence of first.sentences) {
      const asset = await prisma.audioAsset.findUniqueOrThrow({ where: { id: sentence.assetId } });
      assert.equal(asset.kind, 'SENTENCE');
      assert.equal(sentence.endSample - sentence.startSample, asset.frameCount);
    }
    const published = await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {});
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const immutable = await prisma.lessonPublication.findUniqueOrThrow({ where: { id: published.body.publicationId } });
    assert.equal((immutable.manifest as any).schemaVersion, 3);
    assert.equal((immutable.manifest as any).texts[0].narration.kind, 'sentences');
    assert.deepEqual(new Set(immutable.assetIds), new Set(first.sentences.map((s: { assetId: string }) => s.assetId)));
    const audio = await fetch(`${server.baseUrl}/api/learner/audio-assets/${first.sentences[0].assetId}/content?publicationId=${immutable.id}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(audio.status, 200);
    assert.ok((await audio.arrayBuffer()).byteLength > 44);
    assert.equal((immutable.manifest as any).texts[0].narrationSource, 'SENTENCES');
    const occurrences = (await api(base + '/occurrences')).body;
    await api(base + '/vocabulary/import', 'POST', { alignmentId: occurrences.alignmentId, expectedDraftVersion: occurrences.draftVersion,
      entries: [{ occurrenceId: occurrences.occurrences[2].id, translation: 'ճնշված' },
        { occurrenceId: occurrences.occurrences[4].id, translation: 'աղմուկ' },
        { occurrenceId: occurrences.occurrences[8].id, translation: 'լուռ' }] });
    const plan = (await api(base + '/vocabulary/audio-plan')).body;
    const wordJob = (await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: plan.draftVersion })).body.job;
    await runGenerateVocabularyJob(prisma, await prisma.audioJob.update({ where: { id: wordJob.id }, data: { status: 'RUNNING' } }));
    const originalWords = (await api(base + '/occurrences')).body.occurrences;
    assert.ok([2, 4, 8].every(i => originalWords[i].clipAssetId));
    const beforeRegeneration = calls.length;
    const secondJob = await api(base + '/narration-jobs', 'POST', { ...input, regenerateSentenceIndex: 1 });
    assert.equal((await execute(secondJob.body.job.id)).status, 'SUCCEEDED');
    const second = (await api(base)).body.text;
    assert.equal(calls.length, beforeRegeneration + 1);
    assert.equal(calls[calls.length - 1].text, 'The noise faded.');
    assert.equal(first.narration.sentences[0].assetId, second.narration.sentences[0].assetId);
    assert.notEqual(first.narration.sentences[1].assetId, second.narration.sentences[1].assetId);
    assert.equal((await api(base + '/occurrences')).body.occurrences[2].translations[0].translation, 'ճնշված');
    const words = (await api(base + '/occurrences')).body.occurrences;
    assert.equal(words[2].clipAssetId, originalWords[2].clipAssetId);
    assert.equal(words[4].clipAssetId, originalWords[4].clipAssetId, 'retaking a sentence preserves saved vocabulary audio');
    assert.equal(words[8].clipAssetId, originalWords[8].clipAssetId);
    assert.equal((await api(base + '/readiness')).body.readiness.readyForPublication, true);
    const refreshedPlan = (await api(base + '/vocabulary/audio-plan')).body;
    assert.equal(refreshedPlan.reuseCount, 3);
    assert.equal(refreshedPlan.extractCount, 0);
    assert.equal(calls.length, beforeRegeneration + 1, 'extraction makes no provider request');
    assert.deepEqual(await prisma.lessonPublication.findUniqueOrThrow({ where: { id: immutable.id } }), immutable);
    assert.equal((await api(base + '/narration-jobs', 'POST', { ...input, expectedDraftVersion: workspace.draftVersion })).status, 409);
  });

  it('keeps paid narration if local extraction fails and retries each phrase without TTS', async t => {
    const { base, lesson, workspace } = await create('Same phrase begins. We hear same phrase.');
    const initial = (await api(base + '/occurrences')).body;
    await api(base + '/vocabulary/import', 'POST', { alignmentId: initial.alignmentId, expectedDraftVersion: initial.draftVersion,
      entries: [0, 5].map(index => ({ occurrenceId: initial.occurrences[index].id, endOccurrenceId: initial.occurrences[index + 1].id, translation: 'նույն արտահայտությունը' })) });
    const pending = (await api(base + '/vocabulary/audio-plan')).body;
    assert.equal(pending.source, 'sentences');
    assert.equal(pending.canPrepare, false);
    assert.equal((await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: pending.draftVersion })).status, 422);
    const cut = t.mock.method(wordClipExtraction, 'extractWordClip', () => { throw new Error('Synthetic clip failure'); }, { times: 1 });
    const narration = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
    assert.equal((await execute(narration.body.job.id)).status, 'SUCCEEDED');
    assert.equal(cut.mock.callCount(), 1);
    assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 422);
    const before = calls.length;
    const plan = (await api(base + '/vocabulary/audio-plan')).body;
    assert.equal(plan.extractCount, 2);
    assert.equal(plan.generateCount, 0);
    const providerKey = config.elevenLabs.apiKey;
    config.elevenLabs.apiKey = '';
    try {
      const queued = await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: plan.draftVersion });
      const job = await prisma.audioJob.update({ where: { id: queued.body.job.id }, data: { status: 'RUNNING' } });
      assert.equal(job.reservedCharacters, 0);
      await runGenerateVocabularyJob(prisma, job);
      assert.equal((await prisma.audioJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'SUCCEEDED');
    } finally { config.elevenLabs.apiKey = providerKey; }
    assert.equal(calls.length, before);
    const clips = await prisma.wordClip.findMany({ where: { textId: lesson.items[0].id }, include: { asset: true } });
    assert.equal(clips.length, 2);
    assert.notEqual(clips[0].assetId, clips[1].assetId, 'repeated phrases retain occurrence-specific recordings');
    const current = (await api(base)).body.text;
    for (const clip of clips) {
      const sentence = current.sentences.find((s: any) => clip.startSample >= s.startSample && clip.endSample <= s.endSample);
      const source = await prisma.audioAsset.findUniqueOrThrow({ where: { id: sentence.assetId } });
      const original = decodeWav(readAudioAssetRange(source.storageKey, 0, source.byteLength)!.buffer);
      const extracted = decodeWav(readAudioAssetRange(clip.asset.storageKey, 0, clip.asset.byteLength)!.buffer);
      assert.deepEqual(extracted.samples, original.samples.slice(clip.startSample - sentence.startSample, clip.endSample - sentence.startSample));
    }
    const ready = (await api(base + '/vocabulary/audio-plan')).body;
    assert.equal(ready.reuseCount, 2);
    assert.equal(ready.extractCount, 0);
    const published = await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {});
    assert.equal(published.status, 201);
    const immutable = await prisma.lessonPublication.findUniqueOrThrow({ where: { id: published.body.publicationId } });
    assert.ok((immutable.manifest as any).texts[0].occurrences.filter((word: any) => word.learning).every((word: any) => !word.learning.clipSource));
    const regenerate = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id, regenerateSentenceIndex: 1 });
    assert.equal((await execute(regenerate.body.job.id)).status, 'SUCCEEDED');
    const regenerated = (await api(base + '/vocabulary/audio-plan')).body;
    assert.equal(regenerated.extractCount, 0);
    assert.equal(regenerated.reuseCount, 2);
    assert.deepEqual(await prisma.lessonPublication.findUniqueOrThrow({ where: { id: immutable.id } }), immutable);
    for (const clip of clips) assert.ok(readAudioAssetRange(clip.asset.storageKey, 0, clip.asset.byteLength));
  });

  describe('word and phrase audio defaults', () => {
    const narrator = 'NarrationVoice000001';
    const setMode = (vocabularyAudioMode: string) => api('/settings', 'PATCH', { vocabularyAudioMode });
    async function selectVoice() {
      const saved = await api('/settings', 'PATCH', { vocabularyAudioMode: 'selected_voice', vocabularyVoiceId: alternate });
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.settings.vocabularyVoiceId, alternate);
    }
    async function run(id: string, status = 'SUCCEEDED') {
      const job = await prisma.audioJob.update({ where: { id }, data: { status: 'RUNNING' } });
      await runGenerateVocabularyJob(prisma, job);
      const result = await prisma.audioJob.findUniqueOrThrow({ where: { id } });
      assert.equal(result.status, status, result.errorMessage ?? '');
      return result;
    }
    const dispatched = () => calls.map(({ text, voiceId }) => [text, voiceId]);

    it('defaults to cuts and requires a voice only for selected-voice generation', async t => {
      const settings = (await api('/settings')).body.settings;
      assert.equal(settings.vocabularyAudioMode, 'cut');
      assert.equal(settings.vocabularyVoiceId, null);
      t.after(async () => { await setMode('cut'); });
      assert.equal((await setMode('other')).status, 400);
      assert.equal((await setMode('selected_voice')).status, 400);
      await selectVoice();
      const changed = await setMode('same_voice');
      assert.equal(changed.status, 200);
      assert.equal(changed.body.settings.vocabularyAudioMode, 'same_voice');
      assert.equal((await api('/settings')).body.settings.vocabularyVoiceId, null);
    });

    it('waits for explicit approval before generating each occurrence in the actual narration voice', async t => {
      t.after(async () => { await setMode('cut'); });
      assert.equal((await setMode('same_voice')).status, 200);
      calls = [];
      const text = 'We look up and look up again.';
      const { base, workspace, lesson } = await create(text);
      const source = (await api(base + '/occurrences')).body;
      const imported = await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
        entries: [1, 4].map(i => ({ occurrenceId: source.occurrences[i].id, endOccurrenceId: source.occurrences[i + 1].id, translation: 'վեր նայել' })) });
      assert.equal(imported.status, 200);
      const narration = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id, voiceProfileId: narrator });
      assert.equal((await execute(narration.body.job.id)).status, 'SUCCEEDED');
      const plan = (await api(base + '/vocabulary/audio-plan')).body;
      assert.equal(plan.mode, 'same_voice');
      assert.equal(plan.voiceId, narrator);
      assert.equal(plan.generateCount, 2);
      assert.equal(plan.extractCount, 0);
      assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 422);
      const path = base + '/vocabulary/audio-jobs';
      const approval = { expectedDraftVersion: plan.draftVersion, expectedMode: plan.mode, expectedVoiceId: plan.voiceId };
      assert.equal((await api(path, 'POST', { expectedDraftVersion: plan.draftVersion })).status, 409);
      const providerKey = config.elevenLabs.apiKey;
      config.elevenLabs.apiKey = '';
      try { assert.equal((await api(path, 'POST', approval)).status, 503); }
      finally { config.elevenLabs.apiKey = providerKey; }
      assert.deepEqual(dispatched(), [[text, narrator]]);
      const key = crypto.randomUUID();
      const queued = await api(path, 'POST', approval, key);
      assert.equal(queued.status, 202, JSON.stringify(queued.body));
      const job = await run(queued.body.job.id);
      assert.equal(job.reservedCharacters, 2 * 'look up'.length);
      assert.equal((await api(path, 'POST', approval, key)).body.job.id, job.id);
      assert.deepEqual(dispatched(), [[text, narrator], ['look up', narrator], ['look up', narrator]]);
      const words = (await api(base + '/occurrences')).body.occurrences;
      assert.ok(words[1].clipAssetId && words[4].clipAssetId);
      assert.notEqual(words[1].clipAssetId, words[4].clipAssetId);
      assert.equal((await api(base + '/vocabulary/audio-plan')).body.generateCount, 0);
    });

    it('keeps completed words after a partial failure and only charges for the missing word on retry', async t => {
      t.after(async () => { failText = ''; await setMode('cut'); });
      await selectVoice();
      const { base, workspace } = await create('Embers glow.');
      const narration = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
      assert.equal((await execute(narration.body.job.id)).status, 'SUCCEEDED');
      const source = (await api(base + '/occurrences')).body;
      const imported = await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
        entries: ['ածուխներ', 'փայլում են'].map((translation, i) => ({ occurrenceId: source.occurrences[i].id, translation })) });
      assert.equal(imported.status, 200);
      const plan = async () => (await api(base + '/vocabulary/audio-plan')).body;
      const request = async (draftVersion: number) => {
        const queued = await api(base + '/vocabulary/audio-jobs', 'POST', {
          expectedDraftVersion: draftVersion, expectedMode: 'selected_voice', expectedVoiceId: alternate,
        });
        assert.equal(queued.status, 202, JSON.stringify(queued.body));
        return queued.body.job.id;
      };
      const first = await plan();
      assert.equal(first.generateCount, 2);
      const id = await request(first.draftVersion);
      const queued = await prisma.audioJob.findUniqueOrThrow({ where: { id } });
      const [saved, failed] = (queued.requestPayload as unknown as VocabularyAudioPayload).entries;
      calls = [];
      failText = failed.text;
      await run(id, 'FAILED');
      const remaining = await plan();
      assert.equal(remaining.reuseCount, 1);
      assert.equal(remaining.generateCount, 1);
      const asset = remaining.entries.find((entry: { entryId: string }) => entry.entryId === saved.entryId).assetId;
      assert.ok(asset);
      // A translation edit in another tab during synthesis must not waste
      // the paid take or overwrite the updated translation.
      const originalFetch = global.fetch;
      global.fetch = async (url, init) => {
        if (String(url).includes('/text-to-speech/')) {
          const update = await api(base + '/vocabulary/' + failed.entryId, 'PATCH', {
            translations: [{ languageCode: 'hy', translation: 'շողում են' }],
          });
          assert.equal(update.status, 200);
        }
        return originalFetch(url, init);
      };
      const retry = await run(await request(remaining.draftVersion)).finally(() => { global.fetch = originalFetch; });
      assert.equal(retry.reservedCharacters, failed.text.length);
      const finished = await plan();
      assert.equal(finished.generateCount, 0);
      assert.equal(finished.entries[1].translation, 'շողում են');
      assert.equal(finished.entries.find((entry: { entryId: string }) => entry.entryId === saved.entryId).assetId, asset);
      assert.deepEqual(dispatched(), [[saved.text, alternate], [failed.text, alternate], [failed.text, alternate]]);
    });

    it('preserves existing cuts and publishes a new word in the selected voice without changing narration', async t => {
      t.after(async () => { await setMode('cut'); });
      calls = [];
      const text = 'One ember glows.';
      const { base, workspace, lesson } = await create(text);
      const words = async () => (await api(base + '/occurrences')).body;
      const add = async (index: number, translation: string) => {
        const source = await words();
        const imported = await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
          entries: [{ occurrenceId: source.occurrences[index].id, translation }] });
        assert.equal(imported.status, 200);
      };
      await add(2, 'փայլում է');
      const narration = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id, voiceProfileId: narrator });
      assert.equal((await execute(narration.body.job.id)).status, 'SUCCEEDED');
      const original = (await api(base)).body.text.sentences[0].assetId;
      const cut = (await words()).occurrences[2].clipAssetId;
      assert.ok(cut);
      await add(1, 'ածուխ');
      const plan = async () => (await api(base + '/vocabulary/audio-plan')).body;
      const free = await plan();
      assert.equal(free.extractCount, 1);
      assert.equal(free.generateCount, 0);
      await selectVoice();
      const paid = await plan();
      assert.equal(paid.mode, 'selected_voice');
      assert.equal(paid.voiceId, alternate);
      assert.equal(paid.reuseCount, 1);
      assert.equal(paid.generateCount, 1);
      assert.equal(paid.extractCount, 0);
      const queue = (expectedMode: string, expectedVoiceId: string) => api(base + '/vocabulary/audio-jobs', 'POST',
        { expectedDraftVersion: paid.draftVersion, expectedMode, expectedVoiceId });
      assert.equal((await queue(free.mode, free.voiceId)).status, 409);
      assert.equal((await queue(paid.mode, narrator)).status, 409);
      const queued = await queue(paid.mode, paid.voiceId);
      assert.equal(queued.status, 202, JSON.stringify(queued.body));
      assert.equal((await run(queued.body.job.id)).reservedCharacters, 'ember'.length);
      const ember = (await words()).occurrences[1];
      assert.ok(ember.clipAssetId);
      const path = base + '/vocabulary/' + ember.entryId + '/clip';
      const info = (await api(path)).body;
      assert.equal(info.voiceId, alternate);
      assert.equal(info.narrationVoiceId, narrator);
      const preview = (voiceId: string) => api(path + '/previews', 'POST',
        { expectedDraftVersion: info.draftVersion, pronunciation: 'EMber', voiceId });
      assert.equal((await preview('unauthorized-voice')).status, 400);
      await run((await preview(narrator)).body.job.id);
      assert.equal((await words()).occurrences[1].clipAssetId, ember.clipAssetId, 'previewing another voice does not replace the clip');
      assert.equal((await setMode('cut')).status, 200);
      assert.equal((await plan()).reuseCount, 2);
      assert.equal((await words()).occurrences[2].clipAssetId, cut);
      assert.equal((await api(base)).body.text.sentences[0].assetId, original);
      const published = await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {});
      assert.equal(published.status, 201, JSON.stringify(published.body));
      const recording = await prisma.vocabularyRecording.findFirstOrThrow({ where: { assetId: ember.clipAssetId } });
      assert.equal(recording.voiceId, alternate);
      const retake = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id, regenerateSentenceIndex: 0 });
      assert.equal((await execute(retake.body.job.id)).status, 'SUCCEEDED');
      const refreshed = (await words()).occurrences;
      assert.equal(refreshed[1].clipAssetId, ember.clipAssetId, 'standalone speech survives a new take');
      assert.equal(refreshed[2].clipAssetId, cut, 'the existing word clip survives a sentence retake');
      assert.deepEqual(dispatched(), [[text, narrator], ['ember', alternate], ['EMber', narrator], [text, narrator]]);
    });
  });

  it('keeps sentence clips across text-only saves, shifted timings and reuse of saved recordings', async () => {
    const { base, lesson, workspace } = await create('It rains. Birds sing. We look up.');
    const generate = async (contentRevisionId: string) => {
      const queued = await api(base + '/narration-jobs', 'POST', { contentRevisionId });
      assert.equal(queued.status, 202);
      assert.equal((await execute(queued.body.job.id)).status, 'SUCCEEDED');
    };
    const selected = async () => (await api(base + '/occurrences')).body.occurrences.filter((word: any) => word.selected);
    const plan = async () => (await api(base + '/vocabulary/audio-plan')).body;
    const prepare = async () => {
      const job = (await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: (await plan()).draftVersion })).body.job;
      await runGenerateVocabularyJob(prisma, await prisma.audioJob.update({ where: { id: job.id }, data: { status: 'RUNNING' } }));
    };
    await generate(workspace.contentRevision.id);
    const source = (await api(base + '/occurrences')).body;
    const id = (i: number) => source.occurrences[i].id;
    await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
      entries: [{ occurrenceId: id(1), translation: 'անձրևում է' }, { occurrenceId: id(2), translation: 'թռչուններ' },
        { occurrenceId: id(3), translation: 'երգել' }, { occurrenceId: id(5), endOccurrenceId: id(6), translation: 'վեր նայել' }] });
    await prepare();
    const original = await selected();
    assert.equal(original.length, 4);
    assert.ok(original.every((word: any) => word.clipAssetId));
    calls = [];
    await generate(workspace.contentRevision.id);
    assert.equal((await plan()).reuseCount, 4);
    assert.equal(calls.length, 0);

    for (const text of ['It rains. Birds sing softly. We look up.', 'It rains. Birds sing very softly. We look up.']) {
      assert.equal((await api(base + '/content-revisions', 'POST', { text })).status, 201);
      const pending = await plan();
      assert.equal(pending.canPrepare, false);
      assert.equal(pending.reuseCount, 4);
      assert.equal(pending.extractCount, 0);
      assert.deepEqual((await selected()).map((w: any) => w.clipAssetId), original.map((word: any) => word.clipAssetId));
    }
    await generate((await api(base)).body.text.contentRevision.id);
    assert.deepEqual(calls.map(c => c.text), ['Birds sing very softly.']);
    const shifted = await selected();
    assert.equal(shifted[0].clipAssetId, original[0].clipAssetId);
    assert.equal(shifted[3].clipAssetId, original[3].clipAssetId);
    for (const i of [1, 2]) assert.equal(shifted[i].clipAssetId, original[i].clipAssetId);
    const delta = shifted[3].speechStartSample - original[3].speechStartSample;
    assert.ok(delta > 0);
    assert.equal(shifted[3].cutStartSample, original[3].cutStartSample + delta);
    assert.equal(shifted[3].cutEndSample, original[3].cutEndSample + delta);
    assert.equal((await plan()).extractCount, 0);
    const published = await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {});
    assert.equal(published.status, 201, JSON.stringify(published.body));
    const release = await prisma.lessonPublication.findUniqueOrThrow({ where: { id: published.body.publicationId } });
    assert.ok(release.assetIds.includes(original[0].clipAssetId) && release.assetIds.includes(original[3].clipAssetId));
    assert.ok(release.assetIds.includes(original[1].clipAssetId) && release.assetIds.includes(original[2].clipAssetId));

    const saved = (await api(base)).body.text;
    assert.equal((await api(base + '/sentences/sentence-2/explanation', 'PUT', {
      contentRevisionId: saved.contentRevision.id, expectedDraftVersion: saved.draftVersion,
      sentenceId: 'sentence-2', explanation: 'Look upwards', showToLearners: true,
    })).status, 200);
    const draft = (await api(base)).body.text;
    const text = draft.contentRevision.text;
    const contentRevisionId = draft.contentRevision.id;
    const split = await api(base + '/sentences', 'PUT', { contentRevisionId, expectedDraftVersion: draft.draftVersion,
      sentenceEndOffsets: [text.indexOf('Birds'), text.indexOf('very'), text.indexOf('We'), text.length] });
    assert.equal(split.status, 200);
    calls = [];
    const partial = await api(base + '/narration-jobs', 'POST', { contentRevisionId, sentenceIndex: 1 });
    assert.equal((await execute(partial.body.job.id)).status, 'SUCCEEDED');
    assert.equal((await plan()).canPrepare, false);
    assert.deepEqual((await selected()).map((w: any) => w.clipAssetId), original.map((word: any) => word.clipAssetId));
    assert.equal((await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {})).status, 422);
    await generate(contentRevisionId);
    assert.deepEqual(calls.map(c => c.text), ['Birds sing', 'very softly.']);
    const finished = (await api(base)).body.text;
    assert.equal(finished.sentences[0].assetId, draft.sentences[0].assetId);
    assert.equal(finished.sentences[3].assetId, draft.sentences[2].assetId);
    assert.equal(finished.sentenceExplanations[0].explanation, 'Look upwards');
    assert.equal(finished.sentenceExplanations[0].sentenceId, 'sentence-3');
    const restored = await selected();
    const translations = (words: any[]) => words.map(w => w.translations[0].translation);
    assert.deepEqual(translations(restored), translations(original));
    for (const i of [0, 3]) assert.equal(restored[i].clipAssetId, original[i].clipAssetId);
    for (const i of [1, 2]) assert.equal(restored[i].clipAssetId, shifted[i].clipAssetId);
    const republished = await api(`/admin/lessons/${lesson.id}/publish`, 'POST', {});
    assert.equal(republished.status, 201, JSON.stringify(republished.body));
    assert.equal((await plan()).reuseCount, 4);
    assert.equal((await plan()).extractCount, 0);
  });

  it('previews and replaces only one occurrence, keeping the original narration and old releases', async () => {
    const { base, lesson, workspace } = await create('We look up today. We look up again.');
    const generate = async (index?: number) => {
      const result = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id,
        voiceProfileId: 'lesson-voice', regenerateSentenceIndex: index });
      assert.equal((await execute(result.body.job.id)).status, 'SUCCEEDED');
    };
    await generate();
    const source = (await api(base + '/occurrences')).body;
    await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
      entries: [1,5].map(i => ({ occurrenceId: source.occurrences[i].id, endOccurrenceId: source.occurrences[i+1].id, translation: 'վեր նայել' })) });
    const plan = async () => (await api(base + '/vocabulary/audio-plan')).body;
    const run = async (id: string) => {
      await runGenerateVocabularyJob(prisma, await prisma.audioJob.update({ where: { id }, data: { status: 'RUNNING' } }));
      return prisma.audioJob.findUniqueOrThrow({ where: { id } });
    };
    await run((await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: (await plan()).draftVersion })).body.job.id);
    const words = async () => (await api(base + '/occurrences')).body.occurrences;
    const initial = await words();
    const path = (i: number) => base + '/vocabulary/' + initial[i].entryId + '/clip';
    const info = (await api(path(5))).body;
    assert.equal(info.word, 'look up');
    assert.equal(info.voiceId, 'lesson-voice');
    assert.equal(info.minimumLength, 960);
    const narration = await prisma.textNarration.findFirstOrThrow({ where: { textId: lesson.items[0].id } });
    await prisma.textNarration.update({ where: { id: narration.id }, data: { model: 'imported' } });
    assert.equal((await api(path(5))).body.voiceId, null);
    assert.equal((await api(path(5) + '/previews', 'POST', {
      expectedDraftVersion: info.draftVersion, pronunciation: info.word,
    })).status, 422);
    await prisma.textNarration.update({ where: { id: narration.id }, data: { model: narration.model } });
    const publish = async () => {
      const p = await api('/admin/lessons/' + lesson.id + '/publish', 'POST', {});
      assert.equal(p.status, 201, JSON.stringify(p.body));
      return prisma.lessonPublication.findUniqueOrThrow({ where: { id: p.body.publicationId } });
    };
    const original = await publish();
    const cut = { mode: 'trim', expectedDraftVersion: info.draftVersion, startSample: Math.max(0, info.original.startSample - 2400),
      endSample: info.original.endSample - 1 };
    assert.equal((await api(path(5), 'PUT', { ...cut, endSample: info.max + 1 })).status, 422);
    assert.equal((await api(path(5), 'PUT', { ...cut, startSample: cut.endSample })).status, 422);
    assert.equal((await api(path(5), 'PUT', { ...cut, startSample: cut.endSample - 1 })).status, 422);
    const trimmed = await api(path(5), 'PUT', cut);
    assert.equal(trimmed.status, 200);
    const pcm = async (id: string) => {
      const asset = await prisma.audioAsset.findUniqueOrThrow({ where: { id } });
      return decodeWav(readAudioAssetRange(asset.storageKey, 0, asset.byteLength)!.buffer).samples;
    };
    assert.deepEqual(await pcm(trimmed.body.assetId), (await pcm(info.sourceAssetId)).slice(cut.startSample,cut.endSample));
    assert.equal((await words())[1].clipAssetId, initial[1].clipAssetId);
    assert.equal((await api(path(5), 'PUT', cut)).status, 409);
    const draft = await plan();
    assert.equal(draft.extractCount, 0);
    const body = { expectedDraftVersion: draft.draftVersion, pronunciation: 'look UP' };
    const key = crypto.randomUUID();
    const preview = () => api(path(5) + '/previews', 'POST', body, key);
    failText = 'failed take';
    const failure = await api(path(5) + '/previews', 'POST', { ...body, pronunciation: failText });
    const failed = await run(failure.body.job.id);
    assert.equal(failed.status, 'FAILED');
    assert.ok(failed.errorMessage);
    assert.equal((await words())[5].clipAssetId, trimmed.body.assetId);
    calls = [];
    assert.equal((await api(path(5) + '/previews', 'POST', { ...body, voiceId: 'wrong' })).status, 400);
    const job = await run((await preview()).body.job.id);
    assert.equal(job.status, 'SUCCEEDED');
    assert.equal((await preview()).body.job.id, job.id);
    assert.equal((job.requestPayload as {voiceId: string}).voiceId, info.voiceId);
    assert.deepEqual(calls.map(c => c.text), ['look UP']);
    assert.equal((await words())[5].clipAssetId, trimmed.body.assetId);
    const save = { mode: 'speech', jobId: job.id, expectedDraftVersion: draft.draftVersion };
    assert.equal((await api(path(1), 'PUT', save)).status, 409);
    assert.equal((await api(path(5), 'PUT', save)).status, 200);
    const edited = await words();
    assert.equal(edited[5].clipAssetId, job.resultAssetId);
    assert.equal(edited[5].cutEndSample, initial[5].cutEndSample);
    assert.equal(edited[1].clipAssetId, initial[1].clipAssetId);
    const release = await publish();
    const text = (release.manifest as any).texts[0];
    assert.deepEqual(text.sentences, (original.manifest as any).texts[0].sentences);
    assert.equal(text.occurrences.find((o: any) => o.id === edited[5].id).learning.clipSource, 'EDITED');
    assert.deepEqual(await prisma.lessonPublication.findUniqueOrThrow({ where: { id: original.id } }), original);
    await generate(0);
    assert.equal((await words())[5].clipAssetId, job.resultAssetId);
    await generate(1);
    const refreshed = (await words())[5];
    assert.equal(refreshed.clipAssetId, job.resultAssetId);
  });

  describe('saved vocabulary protection', () => {
    async function fixture(text: string, ranges: number[][]) {
      const { base, lesson } = await create(text);
      const draft = async () => (await api(base + '/occurrences')).body;
      const selected = async () => (await draft()).occurrences.filter((w: any) => w.selected);
      const generate = async () => {
        const contentRevisionId = (await api(base)).body.text.contentRevision.id;
        const job = await api(base + '/narration-jobs', 'POST', { contentRevisionId });
        assert.equal((await execute(job.body.job.id)).status, 'SUCCEEDED');
      };
      const edit = async (value: string) => api(base + '/content-revisions', 'POST', {
        text: value, expectedDraftVersion: (await draft()).draftVersion, sourceLanguage: 'EN',
      });
      const publish = () => api('/admin/lessons/' + lesson.id + '/publish', 'POST', {});
      await generate();
      const data = await draft();
      const imported = await api(base + '/vocabulary/import', 'POST', {
        alignmentId: data.alignmentId, expectedDraftVersion: data.draftVersion,
        entries: ranges.map(([first, last]) => ({ occurrenceId: data.occurrences[first].id,
          endOccurrenceId: last === undefined ? null : data.occurrences[last].id, translation: 'բառ' + first })),
      });
      assert.equal(imported.status, 200);
      const q = await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: (await draft()).draftVersion });
      await runGenerateVocabularyJob(prisma, await prisma.audioJob.update({ where: { id: q.body.job.id }, data: { status: 'RUNNING' } }));
      assert.equal((await publish()).status, 201);
      const original = await selected();
      assert.equal(original.length, ranges.length);
      assert.ok(original.every((word: any) => word.clipAssetId));
      const restore = async () => api(base + '/vocabulary/restore', 'POST', { expectedDraftVersion: (await draft()).draftVersion });
      return { base, draft, original, selected, generate, edit, publish, restore };
    }
    const identity = (words: any[]) => words.map(w => [w.translations[0].translation, w.clipAssetId]).sort();

    it('keeps 30 translations and their exact audio on an unchanged duplicate through publication', async () => {
      const line = Array.from({ length: 30 }, (_, i) => 'Item' + i).join(' ') + '.';
      const f = await fixture(line + ' ' + line, Array.from({ length: 30 }, (_, i) => [30 + i]));
      assert.equal((await f.edit('We stand. ' + line)).status, 201);
      assert.deepEqual(identity(await f.selected()), identity(f.original));
      await f.generate();
      assert.deepEqual(identity(await f.selected()), identity(f.original));
      const published = await f.publish();
      assert.equal(published.status, 201, JSON.stringify(published.body));
      const release = (await api('/learner/publications/' + published.body.publicationId)).body.manifest.texts[0];
      const words = release.occurrences.filter((w: any) => w.learning);
      assert.deepEqual(words.map((w: any) => [w.learning.translations[0].translation, w.learning.clip.id]).sort(), identity(f.original));
    });

    it('protects whole phrases, including their interior, and rejects an implicit range change', async () => {
      const f = await fixture('We look it up. We wait.', [[1, 3], [5]]);
      const before = await f.draft();
      const changed = await f.edit('We look him up. We wait.');
      assert.equal(changed.status, 422);
      assert.deepEqual(changed.body.affectedWords, ['look it up']);
      assert.equal((await f.draft()).draftVersion, before.draftVersion);
      const change = { alignmentId: before.alignmentId, changes: [{ occurrenceId: f.original[0].id, selected: true }] };
      assert.equal((await api(f.base + '/selection', 'PATCH', change)).status, 422);
      assert.equal((await api(f.base + '/selection', 'PATCH', { ...change, expectedDraftVersion: before.draftVersion - 1 })).status, 409);
      assert.deepEqual(identity(await f.selected()), identity(f.original));
    });

    it('preserves vocabulary through normalized typography, moved sentences and re-recording', async () => {
      const f = await fixture('We look up. They’re here. Sky is blue.', [[1, 2], [3], [5]]);
      for (const next of ["We LOOK  up. They're here. Sky is blue.", "Sky is blue. We LOOK  up. They're here."]) {
        assert.equal((await f.edit(next)).status, 201);
        assert.deepEqual(identity(await f.selected()), identity(f.original));
        await f.generate();
        assert.deepEqual(identity(await f.selected()), identity(f.original));
        assert.equal((await f.publish()).status, 201);
      }
    });

    it('restores an incomplete legacy draft but never overwrites new edits or intentional deletions', async () => {
      const f = await fixture('We look up. They wait.', [[0], [1, 2], [4]]);
      await f.edit('Now we look up. They wait.');
      await f.generate();
      const d = await f.draft();
      const [removed, lost, existing] = await f.selected();
      // Simulate a pre-upgrade draft that failed to copy a phrase.
      await prisma.wordClip.deleteMany({ where: { entryId: lost.entryId } });
      await prisma.textVocabularyEntry.delete({ where: { id: lost.entryId } });
      assert.equal((await f.publish()).status, 422);
      assert.equal((await api(f.base + '/selection', 'PATCH', { alignmentId: d.alignmentId, expectedDraftVersion: d.draftVersion,
        changes: [{ occurrenceId: removed.id, selected: false }] })).status, 200);
      const path = f.base + '/vocabulary/' + existing.entryId;
      const update = { translations: [{ languageCode: 'hy', translation: 'նոր' }] };
      assert.equal((await api(path, 'PATCH', { ...update, expectedDraftVersion: d.draftVersion })).status, 409);
      assert.equal((await api(path, 'PATCH', update)).status, 200);
      assert.equal((await api(f.base + '/vocabulary/restore', 'POST', { expectedDraftVersion: d.draftVersion })).status, 409);
      const result = await f.restore();
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.restoredCount, 1);
      const recovered = await f.selected();
      assert.equal(recovered.length, 2);
      assert.equal(recovered[0].endOccurrenceId, lost.endOccurrenceId);
      assert.equal(recovered[0].clipAssetId, lost.clipAssetId);
      assert.equal(recovered[0].translations[0].translation, lost.translations[0].translation);
      assert.equal(recovered[1].translations[0].translation, 'նոր');
      assert.equal((await f.publish()).status, 201);
      assert.equal((await f.restore()).status, 422);
    });
  });

  it('rejects sentence clip preparation after the draft changes', async () => {
    const { base, lesson, workspace } = await create('A stable sentence.');
    const requested = await api(base + '/narration-jobs', 'POST', { contentRevisionId: workspace.contentRevision.id });
    await execute(requested.body.job.id);
    const source = (await api(base + '/occurrences')).body;
    await api(base + '/vocabulary/import', 'POST', { alignmentId: source.alignmentId, expectedDraftVersion: source.draftVersion,
      entries: [{ occurrenceId: source.occurrences[1].id, translation: 'կայուն' }] });
    const plan = (await api(base + '/vocabulary/audio-plan')).body;
    const queued = (await api(base + '/vocabulary/audio-jobs', 'POST', { expectedDraftVersion: plan.draftVersion })).body.job;
    await prisma.textWorkspace.update({ where: { textId: lesson.items[0].id }, data: { draftVersion: { increment: 1 } } });
    const before = calls.length;
    await runGenerateVocabularyJob(prisma, await prisma.audioJob.update({ where: { id: queued.id }, data: { status: 'RUNNING' } }));
    assert.equal((await prisma.audioJob.findUniqueOrThrow({ where: { id: queued.id } })).status, 'FAILED');
    assert.equal(await prisma.wordClip.count({ where: { textId: lesson.items[0].id } }), 0);
    assert.equal(calls.length, before);
  });

  it('reuses completed sentences after a rate limit and rejects invalid sentence breaks', async () => {
    calls = [];
    const { base, workspace } = await create('First sentence. Second sentence. Third sentence.');
    const input = { contentRevisionId: workspace.contentRevision.id };
    assert.equal((await api(base + '/narration-jobs', 'POST', { ...input, sentenceEndOffsets: [2] })).status, 422);
    failText = 'Second sentence.';
    const requested = await api(base + '/narration-jobs', 'POST', input);
    const failed = await execute(requested.body.job.id);
    assert.equal(failed.status, 'FAILED');
    assert.equal(failed.retryable, true);
    assert.match(failed.errorMessage!, /Sentence 2/);
    const partial = (await api(base)).body.text.sentences;
    assert.ok(partial[0].assetId && partial[2].assetId);
    assert.match(partial[1].generationError, /rate-limited/);
    assert.equal(partial[1].requiresRegeneration, false);
    assert.equal((await api(`/admin/audio-jobs/${failed.id}/retry`, 'POST', {})).status, 202);
    assert.equal((await execute(failed.id)).status, 'SUCCEEDED');
    assert.deepEqual(calls.map(call => call.text), ['First sentence.', 'Second sentence.', 'Third sentence.', 'Second sentence.']);
  });

  it('preserves definite failures on reload and allows ordinary generation once corrected', async () => {
    calls = [];
    const { base, workspace } = await create('First part. Last part.');
    const input = { contentRevisionId: workspace.contentRevision.id };
    const job = await api(base + '/narration-jobs', 'POST', input);
    // The API checks configuration before queueing. Simulate an unconfigured worker.
    const key = config.elevenLabs.apiKey;
    config.elevenLabs.apiKey = '';
    try {
      const failed = await execute(job.body.job.id);
      assert.match(failed.errorMessage!, /2 sentences failed/);
      for (const row of (await api(base)).body.text.sentences) {
        assert.match(row.generationError, /ELEVENLABS_API_KEY/);
        assert.equal(row.requiresRegeneration, false);
      }
      assert.equal(calls.length, 0);
    } finally { config.elevenLabs.apiKey = key; }
    const retry = await api(base + '/narration-jobs', 'POST', input);
    assert.equal((await execute(retry.body.job.id)).status, 'SUCCEEDED');
    assert.equal(calls.length, 2);
    assert.ok((await api(base)).body.text.sentences.every((s: any) => s.assetId && !s.generationError));
  });

  it('keeps the previous preview and exposes failed regeneration alongside it', async () => {
    const { base, workspace } = await create('Still playable.');
    const input = { contentRevisionId: workspace.contentRevision.id };
    await execute((await api(base + '/narration-jobs', 'POST', input)).body.job.id);
    const saved = (await api(base)).body.text.sentences[0].assetId;
    failText = 'Still playable.';
    uncertain = true;
    await execute((await api(base + '/narration-jobs', 'POST', { ...input, regenerateSentenceIndex: 0 })).body.job.id);
    const row = (await api(base)).body.text.sentences[0];
    assert.equal(row.assetId, saved);
    assert.match(row.generationError, /Connection lost after dispatch/);
    assert.equal(row.requiresRegeneration, true);
    uncertain = false;
  });

  it('blocks uncertain dispatches until explicit sentence regeneration and expires crashed jobs', async () => {
    calls = [];
    const { base, workspace } = await create('One sentence. Another sentence.');
    const input = { contentRevisionId: workspace.contentRevision.id };
    failText = 'One sentence.';
    uncertain = true;
    const first = await api(base + '/narration-jobs', 'POST', input);
    assert.equal((await execute(first.body.job.id)).retryable, false);
    const partial = (await api(base)).body.text.sentences;
    assert.equal(partial[0].requiresRegeneration, true);
    assert.ok(partial[1].assetId);
    assert.match(partial[0].generationError, /Connection lost after dispatch/);
    const retry = await api(base + '/narration-jobs', 'POST', input);
    assert.match((await execute(retry.body.job.id)).errorMessage!, /Sentence 1.*Connection lost after dispatch/);
    assert.equal(calls.length, 2);
    const regenerate = await api(base + '/narration-jobs', 'POST', { ...input, regenerateSentenceIndex: 0 });
    assert.equal((await execute(regenerate.body.job.id)).status, 'SUCCEEDED');
    assert.equal(calls.length, 3);
    const crash = await api(base + '/narration-jobs', 'POST', input);
    await prisma.audioJob.update({ where: { id: crash.body.job.id }, data: { status: 'RUNNING', leaseUntil: new Date(0) } });
    await failExpiredVocabularyJobs(prisma);
    assert.equal((await prisma.audioJob.findUniqueOrThrow({ where: { id: crash.body.job.id } })).status, 'FAILED');
  });

  it('respects reviewed breaks and rejects a break through a selected phrase before dispatch', async () => {
    calls = [];
    const text = 'She took a deep breath. Then she smiled.';
    const { base, workspace } = await create(text);
    const input = { contentRevisionId: workspace.contentRevision.id, sentenceEndOffsets: [text.length] };
    const first = await api(base + '/narration-jobs', 'POST', input);
    assert.equal((await execute(first.body.job.id)).status, 'SUCCEEDED');
    assert.deepEqual(calls.map(call => call.text), [text]);
    const occurrences = (await api(base + '/occurrences')).body;
    const deep = occurrences.occurrences.find((word: { text: string }) => word.text === 'deep');
    const breath = occurrences.occurrences.find((word: { text: string }) => word.text === 'breath');
    const selected = await api(base + '/selection', 'PATCH', { alignmentId: occurrences.alignmentId,
      changes: [{ occurrenceId: deep.id, endOccurrenceId: breath.id, selected: true }] });
    assert.equal(selected.status, 200);
    const invalid = await api(base + '/narration-jobs', 'POST', { ...input, sentenceEndOffsets: [text.indexOf('breath'), text.length] });
    assert.equal(invalid.status, 422);
    assert.match(invalid.body.message, /learning phrase/);
    assert.equal(calls.length, 1);
  });
});
