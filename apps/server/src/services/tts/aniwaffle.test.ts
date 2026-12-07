// @vitest-environment node
/**
 * TTSService → initModelRuntimeFromDB → ModelRuntime → LobeAniwaffleAI → fetch, with only
 * the provider row, the server env and the network mocked, so provider='aniwaffle' runs
 * through the same code a tRPC / OpenAPI request does.
 */
import { AgentRuntimeErrorType } from '@lobechat/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const providerRow = vi.hoisted(() => ({ current: undefined as any }));
const llmConfig = vi.hoisted(() => ({ current: {} as Record<string, string | undefined> }));

vi.mock('@/database/models/aiProvider', () => ({
  AiProviderModel: class {
    getAiProviderById = vi.fn(async () => providerRow.current);
  },
}));
vi.mock('@/envs/llm', () => ({ getLLMConfig: () => llmConfig.current }));
vi.mock('@/business/server/model-runtime', () => ({
  getBusinessModelRuntimeHooks: () => undefined,
}));
vi.mock('@/server/services/llmGenerationTracing/hook', () => ({
  createLLMGenerationTracingHook: () => undefined,
}));
vi.mock('@/server/globalConfig', () => ({ getServerAiProviderConfig: vi.fn() }));

const { INLINE_TTS_MAX_INPUT_CHARACTERS, TTSProviderError, TTSService } = await import('./index');

const AAC = new Uint8Array([0xff, 0xf1, 0x50, 0x80]);

const service = new TTSService({} as any, 'user-1');

describe('TTSService with provider aniwaffle', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    providerRow.current = { keyVaults: { apiKey: 'user-waffle-key' } };
    llmConfig.current = {};
    fetchMock = vi.fn(async () => new Response(AAC, { headers: { 'content-type': 'audio/aac' } }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('synthesizes with the key saved in the provider settings and the card default voice', async () => {
    const result = await service.synthesize({
      input: 'おはよう',
      model: 'waffle:0.1-preview',
      params: { emotion: 'happy' },
      provider: 'aniwaffle',
    });

    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('https://aniwaffle.com/v1/tts');
    expect(init.headers.Authorization).toBe('Bearer user-waffle-key');
    expect(JSON.parse(init.body)).toEqual({
      model: 'waffle:0.1-preview',
      output_format: 'aac_44100_128',
      text: '<happy>おはよう</happy>',
      voice_id: 'builtin_voice_062',
    });

    expect(new Uint8Array(result.audio)).toEqual(AAC);
    expect(result).toMatchObject({ format: 'aac', mimeType: 'audio/aac' });
  });

  it('falls back to ANIWAFFLE_API_KEY and ANIWAFFLE_PROXY_URL when the user saved no key', async () => {
    providerRow.current = undefined;
    llmConfig.current = { ANIWAFFLE_API_KEY: 'server-waffle-key' };
    vi.stubEnv('ANIWAFFLE_PROXY_URL', 'https://jp.aniwaffle.com/v1');

    await service.synthesize({
      input: 'Hi',
      model: 'waffle:0.1-flash-preview',
      provider: 'aniwaffle',
    });

    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('https://jp.aniwaffle.com/v1/tts');
    expect(init.headers.Authorization).toBe('Bearer server-waffle-key');
  });

  it('fails with a readable InvalidProviderAPIKey error when no key is configured', async () => {
    providerRow.current = { keyVaults: {} };

    const error = await service
      .synthesize({ input: 'Hi', model: 'waffle:0.1-preview', provider: 'aniwaffle' })
      .catch((e) => e);

    expect(error).toBeInstanceOf(TTSProviderError);
    expect(error.errorType).toBe(AgentRuntimeErrorType.InvalidProviderAPIKey);
    expect(error.message).toBe(
      'Aniwaffle API Key is incorrect or empty, please check your Aniwaffle API Key and try again. Set it in Settings → AI Providers → Aniwaffle, or in the server environment.',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces an upstream 402 as InsufficientQuota with the Waffle code', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 'insufficient_credit',
          detail: 'Balance too low',
          retryable: false,
        }),
        { status: 402 },
      ),
    );

    await expect(
      service.synthesize({ input: 'Hi', model: 'waffle:0.1-preview', provider: 'aniwaffle' }),
    ).rejects.toMatchObject({
      errorType: AgentRuntimeErrorType.InsufficientQuota,
      message: 'Aniwaffle API error (402): insufficient_credit: Balance too low',
    });
  });

  it('rejects params the Waffle cards do not allow before calling the API', async () => {
    for (const [model, params] of [
      ['waffle:0.1-preview', { speed: 1.2 }],
      ['waffle:0.1-preview', { emotion: 'calm' }],
      ['waffle:0.1-stereo-preview', { format: 'aac' as const }],
    ] as const) {
      await expect(
        service.synthesize({ input: 'Hi', model, params, provider: 'aniwaffle' }),
      ).rejects.toMatchObject({ name: 'TTSRequestError', reason: 'invalid_params' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects input over the inline cap before calling the API', async () => {
    await expect(
      service.synthesize({
        input: 'あ'.repeat(INLINE_TTS_MAX_INPUT_CHARACTERS + 1),
        model: 'waffle:0.1-preview',
        provider: 'aniwaffle',
      }),
    ).rejects.toMatchObject({ name: 'TTSRequestError', reason: 'invalid_params' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
