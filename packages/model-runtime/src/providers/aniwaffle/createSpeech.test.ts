// @vitest-environment node
import { AgentRuntimeErrorType } from '@lobechat/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getModelPricing } from '../../utils/getModelPricing';
import {
  type AniwaffleSpeechOptions,
  buildAniwaffleText,
  createAniwaffleSpeech,
  normalizeAniwaffleBaseURL,
} from './createSpeech';

vi.mock('../../utils/getModelPricing', () => ({ getModelPricing: vi.fn() }));

const options: AniwaffleSpeechOptions = {
  apiKey: 'waffle-test-key',
  baseURL: 'https://aniwaffle.com',
  provider: 'aniwaffle',
};

const MONO = 'waffle:0.1-preview';
const STEREO = 'waffle:0.1-stereo-preview';
const VOICE = 'builtin_voice_062';
const AAC = new Uint8Array([0xff, 0xf1, 0x50, 0x80]);
// 4 frames of 16-bit stereo PCM
const PCM = new Uint8Array(16).fill(1);

const audioResponse = (body: Uint8Array, headers: Record<string, string> = {}) =>
  new Response(body, { headers, status: 200 });

const pcmResponse = (channels: 1 | 2, rate = 48_000) =>
  audioResponse(PCM, {
    'content-type': `audio/pcm;rate=${rate};channels=${channels}`,
    'x-audio-channels': String(channels),
    'x-audio-format': `pcm_${rate}`,
  });

const errorResponse = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    headers: { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' },
    status,
  });

const lastRequest = (fetchMock: ReturnType<typeof vi.fn>) => {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  return {
    body: JSON.parse(init.body as string),
    headers: init.headers as Record<string, string>,
    url,
  };
};

describe('buildAniwaffleText', () => {
  it('keeps Waffle tags and escapes stray brackets', () => {
    expect(buildAniwaffleText('<happy>Hi!</happy> [laughing] a < b \\[x]', MONO)).toBe(
      '<happy>Hi!</happy> [laughing] a \\< b \\[x]',
    );
    expect(buildAniwaffleText('C:\\path [', MONO)).toBe('C:\\\\path \\[');
  });

  it('keeps escapes the user already wrote', () => {
    expect(buildAniwaffleText('Press \\[Enter\\] or \\<Tab\\>, not \\\\', MONO)).toBe(
      'Press \\[Enter\\] or \\<Tab\\>, not \\\\',
    );
  });

  it('drops markup that is not a Waffle tag, which Waffle would reject', () => {
    expect(buildAniwaffleText('<think>plan</think>[笑] **やった** [face:joy]<b>ね</b>', MONO)).toBe(
      'やった ね',
    );
    expect(buildAniwaffleText('[smiles] <Happy>Hi</Happy>', MONO)).toBe('Hi');
  });

  it('keeps position tags only for Waffle Stereo', () => {
    expect(buildAniwaffleText('<left:near>Here.</left:near>', STEREO)).toBe(
      '<left:near>Here.</left:near>',
    );
    expect(buildAniwaffleText('<left:near>Here.</left:near>', MONO)).toBe('Here.');
  });

  it('wraps the text in the emotion unless it already directs one', () => {
    expect(buildAniwaffleText('Hi. <whispering>Bye.</whispering>', MONO, 'happy')).toBe(
      '<happy>Hi. <whispering>Bye.</whispering></happy>',
    );
    expect(buildAniwaffleText('Hi.', MONO, 'neutral')).toBe('Hi.');
    expect(buildAniwaffleText('<sad>Hi.</sad>', MONO, 'happy')).toBe('<sad>Hi.</sad>');
    expect(buildAniwaffleText('[whispering] Hi.', MONO, 'happy')).toBe('[whispering] Hi.');
    expect(buildAniwaffleText('<right:far>Hi.</right:far>', STEREO, 'happy')).toBe(
      '<right:far>Hi.</right:far>',
    );
  });
});

describe('normalizeAniwaffleBaseURL', () => {
  it('defaults to the global host and accepts a trailing /v1', () => {
    expect(normalizeAniwaffleBaseURL()).toBe('https://aniwaffle.com');
    expect(normalizeAniwaffleBaseURL(' https://jp.aniwaffle.com/v1/ ')).toBe(
      'https://jp.aniwaffle.com',
    );
  });
});

describe('createAniwaffleSpeech', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => audioResponse(AAC, { 'x-audio-format': 'aac_44100_128' }));
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(getModelPricing).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("posts to /v1/tts and returns Waffle's AAC as is for the mono default", async () => {
    const onUsage = vi.fn();
    const result = await createAniwaffleSpeech(
      { input: 'こんにちは', model: MONO, voice: VOICE },
      { ...options, onUsage },
    );

    const { body, headers, url } = lastRequest(fetchMock);
    expect(url).toBe('https://aniwaffle.com/v1/tts');
    expect(headers.Authorization).toBe('Bearer waffle-test-key');
    expect(body).toEqual({
      model: MONO,
      output_format: 'aac_44100_128',
      text: 'こんにちは',
      voice_id: VOICE,
    });
    expect(new Uint8Array(result.audio)).toEqual(AAC);
    expect(result).toMatchObject({ format: 'aac', usage: { inputCharacters: 5 } });
    expect(onUsage).toHaveBeenCalledWith({ inputCharacters: 5 });
  });

  it('replaces a service-filled default voice of another vendor with the Aniwaffle default', async () => {
    await createAniwaffleSpeech(
      { input: 'Hi', model: 'routed-alias', voice: 'alloy', voiceIsDefault: true },
      { ...options, modelIdMapping: { 'routed-alias': MONO } },
    );

    expect(lastRequest(fetchMock).body).toMatchObject({ model: MONO, voice_id: VOICE });
  });

  it('keeps a card default that is an Aniwaffle voice and falls back on a blank voice', async () => {
    await createAniwaffleSpeech(
      { input: 'Hi', model: MONO, voice: 'builtin_voice_068', voiceIsDefault: true },
      options,
    );
    expect(lastRequest(fetchMock).body.voice_id).toBe('builtin_voice_068');

    await createAniwaffleSpeech({ input: 'Hi', model: MONO, voice: '  ' }, options);
    expect(lastRequest(fetchMock).body.voice_id).toBe(VOICE);
  });

  it('sends the emotion as a Waffle span', async () => {
    await createAniwaffleSpeech(
      { input: 'やった！', model: MONO, params: { emotion: 'happy' }, voice: VOICE },
      options,
    );

    expect(lastRequest(fetchMock).body.text).toBe('<happy>やった！</happy>');
  });

  it('wraps 48 kHz PCM in a WAV header with the delivered channel count', async () => {
    fetchMock.mockResolvedValueOnce(pcmResponse(2));

    const result = await createAniwaffleSpeech(
      { input: 'Hi', model: STEREO, params: { format: 'wav' }, voice: VOICE },
      options,
    );

    expect(lastRequest(fetchMock).body.output_format).toBe('pcm_48000');
    const wav = Buffer.from(result.audio);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.readUInt32LE(24)).toBe(48_000);
    expect(wav.subarray(44)).toEqual(Buffer.from(PCM));
    expect(result.format).toBe('wav');
  });

  it('encodes Waffle Stereo PCM to MP3 by default', async () => {
    fetchMock.mockResolvedValueOnce(pcmResponse(2));

    const result = await createAniwaffleSpeech(
      { input: 'Hi', model: STEREO, voice: VOICE },
      options,
    );

    expect(lastRequest(fetchMock).body.output_format).toBe('pcm_48000');
    expect(result.format).toBe('mp3');
    expect(result.audio.byteLength).toBeGreaterThan(0);
  });

  it('returns raw PCM at the requested sample rate', async () => {
    fetchMock.mockResolvedValueOnce(pcmResponse(1, 24_000));

    const result = await createAniwaffleSpeech(
      { input: 'Hi', model: MONO, params: { format: 'pcm', sampleRate: 24_000 }, voice: VOICE },
      options,
    );

    expect(lastRequest(fetchMock).body.output_format).toBe('pcm_24000');
    expect(new Uint8Array(result.audio)).toEqual(PCM);
  });

  describe('rejects before calling Aniwaffle', () => {
    it.each([
      [
        'aac on Waffle Stereo, which is PCM only',
        { model: STEREO, params: { format: 'aac' as const } },
      ],
      [
        'aac at a rate other than 44.1 kHz',
        { params: { format: 'aac' as const, sampleRate: 48_000 } },
      ],
      ['an emotion Waffle has no tag for', { params: { emotion: 'calm' } }],
      ['a parameter Waffle does not take', { params: { speed: 1.2 } }],
      ['input that is only markup', { input: '<think>…</think>' }],
    ])('%s', async (_, override) => {
      await expect(
        createAniwaffleSpeech({ input: 'Hi', model: MONO, voice: VOICE, ...override }, options),
      ).rejects.toMatchObject({ errorType: AgentRuntimeErrorType.ProviderBizError });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('maps upstream errors', () => {
    it.each([
      [400, AgentRuntimeErrorType.ProviderBizError],
      [401, AgentRuntimeErrorType.InvalidProviderAPIKey],
      [402, AgentRuntimeErrorType.InsufficientQuota],
      [403, AgentRuntimeErrorType.PermissionDenied],
      [429, AgentRuntimeErrorType.RateLimitExceeded],
      [503, AgentRuntimeErrorType.ProviderBizError],
    ])('HTTP %d → %s with the Waffle code and detail', async (status, errorType) => {
      fetchMock.mockResolvedValueOnce(errorResponse(status, { code: 'some_code', detail: 'nope' }));

      await expect(
        createAniwaffleSpeech({ input: 'Hi', model: MONO, voice: VOICE }, options),
      ).rejects.toMatchObject({
        error: { message: `Aniwaffle API error (${status}): some_code: nope`, status },
        errorType,
        provider: 'aniwaffle',
      });
    });

    it('reads plain-text bodies from the edge', async () => {
      fetchMock.mockResolvedValueOnce(errorResponse(502, 'bad gateway'));

      await expect(
        createAniwaffleSpeech({ input: 'Hi', model: MONO, voice: VOICE }, options),
      ).rejects.toMatchObject({ error: { message: 'Aniwaffle API error (502): bad gateway' } });
    });

    it('fails on an empty 200 instead of returning silent audio', async () => {
      fetchMock.mockResolvedValueOnce(audioResponse(new Uint8Array()));

      await expect(
        createAniwaffleSpeech({ input: 'Hi', model: MONO, voice: VOICE }, options),
      ).rejects.toMatchObject({ error: { message: 'Aniwaffle returned empty audio' } });
    });

    it('rethrows aborts as is', async () => {
      const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
      fetchMock.mockRejectedValueOnce(abort);

      await expect(
        createAniwaffleSpeech({ input: 'Hi', model: MONO, voice: VOICE }, options),
      ).rejects.toBe(abort);
    });
  });
});
