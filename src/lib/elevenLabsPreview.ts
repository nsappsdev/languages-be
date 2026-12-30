import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config';
import { resolveAssetStorageKey } from './audioAssetStorage';
import { ELEVEN_LABS_MODEL, ELEVEN_LABS_OUTPUT_FORMAT, generateNarration, ProviderError } from './elevenLabsNarration';
import { listElevenLabsVoices } from './elevenLabsVoices';
import { decodeWav, encodeWav } from './pcmWav';
import { ReaderReleaseError } from './readerRelease';

const DEFAULT_SAMPLE = 'Hello world';
const pending = new Map<string, Promise<{ bytes: Buffer; cached: boolean }>>();

async function synthesize(voiceId: string, text: string) {
  try {
    const { audio } = await generateNarration({ voiceId, text }, { apiKey: config.elevenLabs.apiKey });
    if (!audio.frameCount) throw new Error('Empty recording');
    return encodeWav(audio);
  } catch (error) {
    if (error instanceof ProviderError && !error.possibleCharge)
      throw new ReaderReleaseError(error.code === 'PROVIDER_RATE_LIMITED' ? 429 : 502, error.message);
    throw new ReaderReleaseError(502, 'The preview may have used credits. Check ElevenLabs history before trying again.', { possibleCharge: true });
  }
}

async function readSample(file: string) {
  try {
    const bytes = await fs.readFile(file);
    if (!decodeWav(bytes).frameCount) throw new Error('Empty recording');
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ReaderReleaseError(500, 'The saved sample could not be read. Check the private audio storage.');
  }
}

async function defaultSample(file: string, voiceId: string) {
  const existing = await readSample(file);
  if (existing) return { bytes: existing, cached: true };
  await fs.mkdir(path.dirname(file), { recursive: true });
  // An exclusive staging file also prevents a second server on the same
  // volume from starting a duplicate paid request.
  const staging = file + '.pending';
  const handle = await fs.open(staging, 'wx', 0o600).catch(async error => {
    if (error.code !== 'EEXIST') throw error;
    // The provider timeout is two minutes. Don't silently charge for a
    // second take if a server crashed after dispatching the first.
    const lock = await fs.stat(staging).catch(() => null);
    if (lock && Date.now() - lock.mtimeMs > 180_000)
      throw new ReaderReleaseError(409, `Sample generation appears interrupted. Check ElevenLabs history, then ask the server administrator to clear voice-previews/${path.basename(staging)} if no request is running.`);
    throw new ReaderReleaseError(409, 'This sample is already being prepared. Check again shortly.');
  });
  let releaseStaging = true;
  try {
    const completed = await readSample(file);
    if (completed) return { bytes: completed, cached: true };
    // Selecting a voice auto-plays this sample. Keep the reservation after an
    // ambiguous dispatch or a storage failure so a second click cannot rebill.
    const bytes = await synthesize(voiceId, DEFAULT_SAMPLE).catch(error => {
      releaseStaging = error instanceof ReaderReleaseError && !error.details.possibleCharge;
      throw error;
    });
    releaseStaging = false;
    try {
      await handle.writeFile(bytes);
      await handle.sync();
      await fs.rename(staging, file);
    } catch {
      throw new ReaderReleaseError(500, 'The sample was generated but could not be saved. Check the private audio storage before generating again.');
    }
    return { bytes, cached: false };
  } finally {
    await handle.close();
    if (releaseStaging) await fs.rm(staging, { force: true });
  }
}

export async function previewElevenLabsVoice(voiceId: string, text: string) {
  const voices = await listElevenLabsVoices(true);
  if (!voices.some(voice => voice.voiceId === voiceId))
    throw new ReaderReleaseError(400, 'Choose an available ElevenLabs voice.');
  if (text !== DEFAULT_SAMPLE) return { bytes: await synthesize(voiceId, text), cached: false };

  const digest = createHash('sha256').update(JSON.stringify([voiceId, text, ELEVEN_LABS_MODEL, ELEVEN_LABS_OUTPUT_FORMAT, 1])).digest('hex');
  const file = resolveAssetStorageKey(`voice-previews/${digest}.wav`)!;
  const active = pending.get(file);
  if (active) return active;
  const sample = defaultSample(file, voiceId).finally(() => pending.delete(file));
  pending.set(file, sample);
  return sample;
}
