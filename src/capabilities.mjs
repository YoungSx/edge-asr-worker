import { ApiError } from './errors.mjs';

export const MODEL_ID = 'zipformer-zh';
export const WHISPER_ID = 'whisper-tiny-en-int8';
export const WHISPER_MAX_AUDIO_SECONDS = 30;
export const model = Object.freeze({
  id: MODEL_ID,
  object: 'model',
  created: Date.UTC(2023, 1, 23) / 1000,
  owned_by: 'edge-asr-worker',
  // Service extension: clients may inspect actual capabilities without loading weights.
  capabilities: {
    languages: ['zh'],
    transcription: true,
    streaming: true,
    realtime_transcription: true,
    logprobs: 'greedy_alignment_conditional',
    timestamps: 'token_emission',
    noise_reduction: 'deterministic_dsp',
    diarization: false,
    translation: false,
    language_detection: false,
    semantic_vad: false,
    no_speech_probability: false,
    sampling_temperatures: [0],
    file_formats: [
      'wav',
      'mp3',
      'm4a',
      'mp4',
      'ogg',
      'opus',
      'webm',
      'flac',
      'pcm',
      'mulaw',
      'alaw',
    ],
    realtime_formats: ['audio/pcm', 'audio/pcmu', 'audio/pcma'],
  },
});

export const models = Object.freeze([
  model,
  ...['zh', 'en'].map((language) =>
    Object.freeze({
      ...model,
      id: 'moonshine-' + language,
      created: Date.UTC(2026, language === 'zh' ? 7 : 10, language === 'zh' ? 24 : 2) / 1000,
      capabilities: {
        ...model.capabilities,
        languages: [language],
        logprobs: 'autoregressive_conditional',
        timestamps: 'token_commit',
        contextual_biasing: false,
        max_segment_audio_seconds: 10,
      },
    }),
  ),
  Object.freeze({
    ...model,
    id: WHISPER_ID,
    created: Date.UTC(2022, 8, 21) / 1000,
    capabilities: {
      ...model.capabilities,
      languages: ['en'],
      streaming: false,
      realtime_transcription: false,
      logprobs: false,
      timestamps: false,
      contextual_biasing: false,
      noise_reduction: false,
      vad: false,
      punctuation: false,
      realtime_formats: [],
      response_formats: ['json', 'text'],
      max_audio_seconds: WHISPER_MAX_AUDIO_SECONDS,
    },
  }),
]);

export function resolveModel(id = MODEL_ID, param = 'model') {
  const found = models.find((entry) => entry.id === id);
  if (!found)
    throw new ApiError(
      400,
      'Use model=zipformer-zh, moonshine-zh, moonshine-en or whisper-tiny-en-int8.',
      'invalid_model',
      param,
    );
  return found;
}

export function resolveRealtimeModel(id, param = 'model') {
  const selected = resolveModel(id, param);
  if (selected.capabilities.realtime_transcription === false)
    throw unsupportedCapability('Realtime transcription is unavailable for this model.', param);
  return selected;
}

export function validateModelLanguage(selected, language, param = 'language') {
  if (language !== undefined && !selected.capabilities.languages.includes(language))
    throw new ApiError(
      400,
      `Only ${selected.capabilities.languages[0]} is supported by ${selected.id}.`,
      'invalid_parameter',
      param,
    );
}

export function unsupportedCapability(message, param = null) {
  return new ApiError(400, message, 'unsupported_model_capability', param);
}
