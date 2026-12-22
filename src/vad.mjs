// Energy endpointing with a noise floor, 200 ms pre-roll and 600 ms hangover.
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
