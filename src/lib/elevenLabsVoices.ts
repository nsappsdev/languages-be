import { z } from 'zod';
import { config } from '../config';
import { ReaderReleaseError } from './readerRelease';

const voicePage = z.object({
  voices: z.array(z.object({ voice_id: z.string().min(1), name: z.string().nullish() })),
  has_more: z.boolean(),
  next_page_token: z.string().nullish(),
});

// Comparing several voices shouldn't re-download the whole catalog for each
// sample. Explicit picker refreshes and saving a setting still check live access.
let recent: { apiKey: string; expires: number; voices: ReturnType<typeof fetchVoices> } | undefined;

export async function listElevenLabsVoices(allowRecent = false) {
  const { apiKey } = config.elevenLabs;
  if (!apiKey) throw new ReaderReleaseError(503, 'Configure the ElevenLabs API key to list voices.');
  if (allowRecent && recent?.apiKey === apiKey && recent.expires > Date.now()) return recent.voices;
  const voices = fetchVoices(apiKey);
  recent = { apiKey, expires: Date.now() + 60_000, voices };
  try {
    return await voices;
  } catch (error) {
    if (recent?.voices === voices) recent = undefined;
    throw error;
  }
}

// Only expose the fields the admin picker needs. Never forward provider errors
// or the account's private voice metadata to the browser.
async function fetchVoices(apiKey: string) {
  const url = new URL('https://api.elevenlabs.io/v2/voices?page_size=100&include_total_count=false');
  const signal = AbortSignal.timeout(15000);
  const voices = new Map<string, string>();
  const visited = new Set<string>();
  try {
    while (true) {
      const response = await fetch(url.href, { headers: { 'xi-api-key': apiKey }, signal, redirect: 'error' });
      if (response.status === 401 || response.status === 403)
        throw new ReaderReleaseError(502, 'Check the ElevenLabs API key and its Voices read permission.');
      if (response.status === 429)
        throw new ReaderReleaseError(503, 'ElevenLabs is rate limiting voice requests. Try again shortly.');
      if (!response.ok) throw new Error();
      const page = voicePage.parse(await response.json());
      for (const voice of page.voices) voices.set(voice.voice_id, voice.name?.trim() || voice.voice_id);
      if (!page.has_more) break;
      const token = page.next_page_token;
      if (!token || visited.has(token)) throw new Error();
      visited.add(token);
      url.searchParams.set('next_page_token', token);
    }
  } catch (error) {
    if (error instanceof ReaderReleaseError) throw error;
    throw new ReaderReleaseError(502, 'Could not load ElevenLabs voices. Try again shortly.');
  }
  return Array.from(voices, ([voiceId, name]) => ({ voiceId, name })).sort((a, b) => a.name.localeCompare(b.name));
}
