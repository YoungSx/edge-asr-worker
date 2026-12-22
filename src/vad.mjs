import { ApiError } from './errors.mjs';
import { unsupportedCapability } from './capabilities.mjs';

export const DEFAULT_VAD_CONFIG = {
  type: 'server_vad',
  threshold: 0.5,
  prefix_padding_ms: 300,
  silence_duration_ms: 500,
};

export function parseVadConfig(value, current = DEFAULT_VAD_CONFIG, param = 'chunking_strategy') {
  if (value?.type === 'semantic_vad')
    throw unsupportedCapability('Semantic VAD requires a separate model.', param);
  const fields = ['type', 'threshold', 'prefix_padding_ms', 'silence_duration_ms'];
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !fields.includes(key))
  )
    throw new ApiError(400, 'Use a server_vad configuration object.', 'invalid_parameter', param);
  const result = { ...DEFAULT_VAD_CONFIG, ...current, ...value };
  if (
    result.type !== 'server_vad' ||
    !Number.isFinite(result.threshold) ||
    result.threshold < 0 ||
    result.threshold > 1 ||
    !Number.isInteger(result.prefix_padding_ms) ||
    result.prefix_padding_ms < 0 ||
    result.prefix_padding_ms > 1000 ||
    !Number.isInteger(result.silence_duration_ms) ||
    result.silence_duration_ms < 20 ||
    result.silence_duration_ms > 5000
  )
    throw new ApiError(
      400,
      'Use server_vad, threshold 0–1, prefix 0–1000 ms and silence 20–5000 ms.',
      'invalid_parameter',
      param,
    );
  return result;
}

// Energy endpointing with an adaptive noise floor and configurable hangover.
// This is deliberately not a neural speech/noise classifier.
export class VoiceActivityDetector {
  constructor(options = {}) {
    this.thresholdOffset = ((options.threshold ?? 0.5) - 0.5) * 40;
    this.silenceSamples = (options.silence_duration_ms ?? 600) * 16;
    this.noise = -65;
    this.silence = 0;
    this.speech = 0;
    this.active = false;
  }
  push(frame) {
    let sum = 0;
    for (const sample of frame) sum += sample * sample;
    const db = 10 * Math.log10(sum / Math.max(1, frame.length) + 1e-12);
    const voiced = db > Math.max(-45, Math.min(-30, this.noise + 12)) + this.thresholdOffset;
    if (!this.active && !voiced) this.noise = this.noise * 0.98 + db * 0.02;
    this.speech = voiced ? this.speech + frame.length : 0;
    this.silence = voiced ? 0 : this.silence + frame.length;
    const start = !this.active && this.speech >= 640;
    if (start) this.active = true;
    const end = this.active && this.silence >= this.silenceSamples;
    if (end) {
      this.active = false;
      this.speech = 0;
    }
    return { start, end, voiced };
  }
}
