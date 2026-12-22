import { ApiError } from './errors.mjs';

export const MODEL_ID = 'zipformer-zh';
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

export function unsupportedCapability(message, param = null) {
  return new ApiError(400, message, 'unsupported_model_capability', param);
}
