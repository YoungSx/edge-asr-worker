import { ApiError } from './errors.mjs';

export function parseNoiseReduction(value, current = null) {
  if (value === null) return null;
  const invalid = () =>
    new ApiError(
      400,
      'Use near_field or far_field and strength 0–1.',
      'invalid_parameter',
      'session.audio.input.noise_reduction',
    );
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !['type', 'strength'].includes(k))
  )
    throw invalid();
  const next = { strength: 1, ...current, ...value };
  if (
    !['near_field', 'far_field'].includes(next.type) ||
    !Number.isFinite(next.strength) ||
    next.strength < 0 ||
    next.strength > 1
  )
    throw invalid();
  return next;
}

// Opt-in deterministic DSP: DC/high-pass filtering plus a smoothly varying
// noise gate. This does not estimate speech probabilities or use a learned model.
export class NoiseReducer {
  constructor({ type, strength = 1 }) {
    this.strength = strength;
    this.pole = Math.exp((-2 * Math.PI * (type === 'near_field' ? 80 : 120)) / 16000);
    this.previous = 0;
    this.filtered = 0;
    this.energy = 0;
    this.noise = 1e-6;
    this.gain = 1;
  }
  push(input) {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const x = input[i];
      const y = x - this.previous + this.pole * this.filtered;
      this.previous = x;
      this.filtered = y;
      this.energy += 0.006 * (y * y - this.energy);
      const tracking = this.energy < this.noise ? 0.006 : 0.00001;
      this.noise = Math.max(1e-8, this.noise + tracking * (this.energy - this.noise));
      const target = this.energy < Math.max(1e-6, this.noise * 3) ? 0.15 : 1;
      this.gain += (target > this.gain ? 0.04 : 0.002) * (target - this.gain);
      out[i] = (1 - this.strength) * x + this.strength * y * this.gain;
    }
    return out;
  }
}
