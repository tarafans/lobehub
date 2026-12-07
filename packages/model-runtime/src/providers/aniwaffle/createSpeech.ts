import { AgentRuntimeErrorType } from '@lobechat/types';
import createDebug from 'debug';
import type { TTSAudioFormat } from 'model-bank';
import {
  ANIWAFFLE_DEFAULT_VOICE_ID,
  ANIWAFFLE_EMOTIONS,
  ANIWAFFLE_VOICE_IDS,
  validateTTSParams,
} from 'model-bank';
import aniwaffleModels from 'model-bank/aniwaffle';

import { convertTextToSpeechUsage } from '../../core/usageConverters/tts';
import type { ILobeAgentRuntimeErrorType } from '../../types/error';
import type {
  TextToSpeechOptions,
  TextToSpeechPayload,
  TextToSpeechResponse,
} from '../../types/tts';
import { resolveTextToSpeechParams } from '../../types/tts';
import type { ChatCompletionErrorPayload } from '../../types/type';
import { AgentRuntimeError } from '../../utils/createError';
import { getModelPricing } from '../../utils/getModelPricing';
import type { ModelIdMappingOptions } from '../../utils/modelIdMapping';
import { resolveMappedModelId } from '../../utils/modelIdMapping';
import { encodeMp3, encodeWav, toArrayBuffer } from '../google/speechAudio';

const log = createDebug('lobe-tts:aniwaffle');

export const DEFAULT_ANIWAFFLE_BASE_URL = 'https://aniwaffle.com';

/** PCM rate when none is requested: the highest quality Waffle offers. */
const DEFAULT_SAMPLE_RATE = 48_000;

/** Bitrate of MP3 encoded from Waffle PCM, the same as Waffle's own AAC output. */
const MP3_KBPS = 128;

export interface AniwaffleSpeechOptions extends ModelIdMappingOptions, TextToSpeechOptions {
  apiKey: string;
  /** API host, e.g. `https://aniwaffle.com` or `https://jp.aniwaffle.com`. */
  baseURL: string;
  /** Provider id used for pricing lookup and error payloads. */
  provider: string;
}

const HTTP_ERROR_TYPES: Record<number, ILobeAgentRuntimeErrorType> = {
  401: AgentRuntimeErrorType.InvalidProviderAPIKey,
  402: AgentRuntimeErrorType.InsufficientQuota,
  403: AgentRuntimeErrorType.PermissionDenied,
  429: AgentRuntimeErrorType.RateLimitExceeded,
};

/** Thrown inside the request flow and unwrapped into a runtime error payload. */
class AniwaffleSpeechError extends Error {
  constructor(
    message: string,
    readonly errorType: ILobeAgentRuntimeErrorType,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Strip trailing `char`s with a linear scan (a `/x+$/` regex backtracks quadratically). */
const trimTrailing = (value: string, char: string) => {
  let end = value.length;
  while (end > 0 && value[end - 1] === char) end--;
  return value.slice(0, end);
};

/** Accepts the host with or without a trailing `/v1`, since users often paste either. */
export const normalizeAniwaffleBaseURL = (baseURL?: string | null) => {
  const url = trimTrailing(baseURL?.trim() || DEFAULT_ANIWAFFLE_BASE_URL, '/');
  return url.endsWith('/v1') ? url.slice(0, -3) : url;
};

/**
 * Waffle tags. Paired spans nest position › emotion › delivery; one-shot sounds take
 * brackets, and `[happy]` / `[whispering]` are the bracket-cue form of a span.
 * @see https://aniwaffle.com/docs/emotion-tags
 */
const EMOTION_TAGS = new Set<string>(ANIWAFFLE_EMOTIONS);
const SPAN_TAGS = new Set([...EMOTION_TAGS, 'whispering', 'shouting']);
const POSITION_TAGS = new Set(['center', 'left:near', 'left:far', 'right:near', 'right:far']);
const SOUND_TAGS = new Set([
  'sighing',
  'gasping',
  'sniffing',
  'laughing',
  'groaning',
  'crying',
  'coughing',
]);

/** Models that take position tags. */
const STEREO_MODELS = new Set(['waffle:0.1-stereo-preview']);

/**
 * In order: an escape the user already wrote (`\\`, `\[`, `\]`, `\<` or `\>`, as in
 * `Press \[Enter\]`); a `<think>` block; a `<tag>`; a `[cue]`; markdown bold; a stray `\`, `[`
 * or `<`.
 */
const MARKUP =
  /\\[<>[\\\]]|<think>[\S\s]*?<\/think>|<(\/?)([^\n<>]*)>|\[([^\n[\]]*)]|\*\*|[<[\\]/gi;

/**
 * Text sent to Aniwaffle. Waffle rejects the whole request on an unknown tag, so markup that
 * is not a Waffle tag for this model is dropped (`[笑]`, `<think>…</think>`, `**bold**`) and a
 * stray `[`, `<` or `\` is escaped to be spoken. `emotion` wraps the text in an emotion span
 * unless it already carries emotion or position tags, which a wrapper would break.
 */
export const buildAniwaffleText = (input: string, model: string, emotion?: string) => {
  const positions = STEREO_MODELS.has(model);
  let directed = false;

  const text = input
    .replaceAll(MARKUP, (match, _slash, tag?: string, cue?: string) => {
      if (tag !== undefined) {
        if (SPAN_TAGS.has(tag) || (positions && POSITION_TAGS.has(tag))) {
          directed ||= !['whispering', 'shouting'].includes(tag);
          return match;
        }
        // HTML-like markup is dropped; `a < b > c` is spoken.
        return /^\/?[a-z]/i.test(tag) ? '' : `\\${match}`;
      }
      if (cue !== undefined) {
        if (SPAN_TAGS.has(cue)) directed = true;
        return SPAN_TAGS.has(cue) || SOUND_TAGS.has(cue) ? match : '';
      }
      if (match.length === 1) return `\\${match}`;
      // Keep an escape; drop a `<think>` block or `**`.
      return match.startsWith('\\') ? match : '';
    })
    .trim();

  if (!text || !emotion || emotion === 'neutral' || directed) return text;
  return `<${emotion}>${text}</${emotion}>`;
};

/**
 * Map the standard TTS payload onto a `POST /v1/tts` request. `aac` is Waffle's own
 * `aac_44100_128`; `mp3`, `wav` and `pcm` request 16-bit PCM, 48 kHz unless `sampleRate`
 * says otherwise.
 * @see https://aniwaffle.com/docs/output-formats
 */
export const buildAniwaffleSpeechRequest = (
  payload: TextToSpeechPayload,
  requestModel: string,
): { body: Record<string, unknown>; format: TTSAudioFormat; sampleRate?: number } => {
  const params = resolveTextToSpeechParams(payload);

  // The TTS service validates against the card of the id it was given; a mapped alias
  // matches none, so check the resolved model's card here.
  const card = aniwaffleModels.find((model) => model.id === requestModel);
  const issues = card?.parameters ? validateTTSParams(card.parameters, params) : [];
  if (issues.length > 0) {
    throw new AniwaffleSpeechError(
      `Aniwaffle ${requestModel}: ${issues.map(({ key, reason }) => `params.${key} ${reason}`).join('; ')}`,
      AgentRuntimeErrorType.ProviderBizError,
    );
  }

  const format = params.format ?? card?.parameters?.format?.default ?? 'mp3';
  if (format === 'aac' && params.sampleRate !== undefined && params.sampleRate !== 44_100) {
    throw new AniwaffleSpeechError(
      `Aniwaffle aac is always 44100 Hz; use mp3, wav or pcm for ${params.sampleRate} Hz`,
      AgentRuntimeErrorType.ProviderBizError,
    );
  }

  const sampleRate = format === 'aac' ? undefined : (params.sampleRate ?? DEFAULT_SAMPLE_RATE);
  const text = buildAniwaffleText(payload.input, requestModel, params.emotion);
  if (!text) {
    throw new AniwaffleSpeechError(
      'Aniwaffle speech input is empty',
      AgentRuntimeErrorType.ProviderBizError,
    );
  }

  // A caller-omitted voice may have been filled from another vendor's default (e.g. a routed
  // alias without a static card gets `alloy`); use the Aniwaffle default instead.
  const voice =
    (payload.voiceIsDefault && !ANIWAFFLE_VOICE_IDS.has(payload.voice)
      ? undefined
      : payload.voice?.trim()) || ANIWAFFLE_DEFAULT_VOICE_ID;

  return {
    body: {
      model: requestModel,
      output_format: sampleRate ? `pcm_${sampleRate}` : 'aac_44100_128',
      text,
      voice_id: voice,
    },
    format,
    sampleRate,
  };
};

interface AniwaffleErrorBody {
  code?: string;
  detail?: string | null;
  request_id?: string;
  retryable?: boolean;
}

/** Turn a failed `/v1/tts` response into a typed error with a readable message. */
const toSpeechError = async (response: Response): Promise<AniwaffleSpeechError> => {
  const raw = await response.text().catch(() => '');
  let body: AniwaffleErrorBody | undefined;
  try {
    body = JSON.parse(raw);
  } catch {
    // Edge proxies answer 413 / 5xx in plain text.
  }

  const reason =
    [body?.code, body?.detail].filter(Boolean).join(': ') ||
    raw.slice(0, 500) ||
    response.statusText ||
    'request failed';

  return new AniwaffleSpeechError(
    `Aniwaffle API error (${response.status}): ${reason}`,
    HTTP_ERROR_TYPES[response.status] ?? AgentRuntimeErrorType.ProviderBizError,
    { detail: body ?? raw, status: response.status },
  );
};

/**
 * Synthesize speech with Aniwaffle's `POST /v1/tts`, which returns the audio bytes directly:
 * AAC as is, or 16-bit little-endian PCM that is wrapped in WAV or encoded to MP3 here.
 * @see https://aniwaffle.com/docs/api-tts
 */
export async function createAniwaffleSpeech(
  payload: TextToSpeechPayload,
  options: AniwaffleSpeechOptions,
): Promise<TextToSpeechResponse> {
  const { apiKey, provider } = options;
  const baseURL = normalizeAniwaffleBaseURL(options.baseURL);
  const requestModel = resolveMappedModelId(payload.model, options);

  let result: TextToSpeechResponse;
  try {
    const { body, format, sampleRate } = buildAniwaffleSpeechRequest(payload, requestModel);
    const pricing = await getModelPricing(payload.model, provider, options.pricingContext);

    log('tts request: model=%s voice=%s format=%s', requestModel, body.voice_id, format);

    const response = await fetch(`${baseURL}/v1/tts`, {
      body: JSON.stringify(body),
      headers: {
        ...options.headers,
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      method: 'POST',
      signal: options.signal,
    });

    if (!response.ok) throw await toSpeechError(response);

    const data = Buffer.from(await response.arrayBuffer());
    if (data.byteLength === 0) {
      throw new AniwaffleSpeechError(
        'Aniwaffle returned empty audio',
        AgentRuntimeErrorType.ProviderBizError,
      );
    }

    // The model decides the channel count; the response headers report what was delivered.
    const pcm = {
      bitsPerSample: 16,
      channels: response.headers.get('x-audio-channels') === '2' ? 2 : 1,
      data,
      sampleRate:
        Number(/^pcm_(\d+)$/.exec(response.headers.get('x-audio-format') ?? '')?.[1]) ||
        sampleRate ||
        DEFAULT_SAMPLE_RATE,
    };
    const audio =
      format === 'mp3' ? await encodeMp3(pcm, MP3_KBPS) : format === 'wav' ? encodeWav(pcm) : data;

    log('tts done: %d bytes, %d channels', audio.byteLength, pcm.channels);

    result = {
      audio: toArrayBuffer(audio),
      format,
      usage: convertTextToSpeechUsage(body.text as string, pricing),
    };
  } catch (error) {
    log('createAniwaffleSpeech error: %O', error);

    if ((error as Error)?.name === 'AbortError') throw error;

    throw AgentRuntimeError.chat({
      error: {
        message: (error as Error)?.message ?? String(error),
        ...(error instanceof AniwaffleSpeechError ? error.detail : undefined),
      },
      errorType:
        error instanceof AniwaffleSpeechError
          ? error.errorType
          : AgentRuntimeErrorType.ProviderBizError,
      provider,
    } satisfies ChatCompletionErrorPayload);
  }

  await options.onUsage?.(result.usage!);

  return result;
}
