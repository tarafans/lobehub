import { describe, expect, it } from 'vitest';

import aniwaffleModels from '../../aiModels/aniwaffle';
import {
  TTSVoiceSchema,
  validateTTSModelParamsSchema,
  validateTTSParams,
} from '../../standard-parameters';
import type { AITTSModelCard } from '../../types/aiModel';
import { ANIWAFFLE_DEFAULT_VOICE_ID } from '../ttsParameters';

const cards = aniwaffleModels as AITTSModelCard[];
const byId = Object.fromEntries(cards.map((card) => [card.id, card]));

describe('Aniwaffle TTS model cards', () => {
  it('lists Waffle Mono, Mono Flash and Stereo', () => {
    expect(cards.map((card) => card.id)).toEqual([
      'waffle:0.1-preview',
      'waffle:0.1-flash-preview',
      'waffle:0.1-stereo-preview',
    ]);
  });

  it.each(cards.map((card) => [card.id, card]))(
    '%s declares parameters and the built-in voice catalog',
    (_id, card) => {
      expect(card.type).toBe('tts');
      expect(() => validateTTSModelParamsSchema(card.parameters)).not.toThrow();
      for (const voice of card.voices!) expect(() => TTSVoiceSchema.parse(voice)).not.toThrow();

      const voiceIds = card.voices!.map((voice) => voice.id);
      expect(card.parameters!.voice!.default).toBe(ANIWAFFLE_DEFAULT_VOICE_ID);
      expect(voiceIds).toContain(ANIWAFFLE_DEFAULT_VOICE_ID);
      expect(new Set(voiceIds).size).toBe(voiceIds.length);
      expect(voiceIds.every((id) => id.startsWith('builtin_voice_'))).toBe(true);
    },
  );

  it('carries no pricing: Aniwaffle bills by audio duration', () => {
    expect(cards.every((card) => !card.pricing && !card.isOfficial)).toBe(true);
  });

  it('offers aac on the mono models only, since Waffle Stereo is PCM only', () => {
    expect(byId['waffle:0.1-preview'].parameters!.format).toEqual({
      default: 'aac',
      enum: ['aac', 'mp3', 'wav', 'pcm'],
    });
    expect(byId['waffle:0.1-stereo-preview'].parameters!.format).toEqual({
      default: 'mp3',
      enum: ['mp3', 'wav', 'pcm'],
    });
  });

  it('accepts Waffle emotions and sample rates, and nothing Waffle lacks', () => {
    const schema = byId['waffle:0.1-flash-preview'].parameters!;

    expect(validateTTSParams(schema, { emotion: 'embarrassed', sampleRate: 24_000 })).toEqual([]);
    expect(validateTTSParams(schema, { emotion: 'neutral' })).toEqual([]);
    expect(validateTTSParams(schema, { emotion: 'calm' })).not.toEqual([]);
    expect(validateTTSParams(schema, { sampleRate: 16_000 })).not.toEqual([]);
    expect(validateTTSParams(schema, { speed: 1.2 })).not.toEqual([]);
    expect(validateTTSParams(schema, { instructions: 'calm' })).not.toEqual([]);
  });
});
