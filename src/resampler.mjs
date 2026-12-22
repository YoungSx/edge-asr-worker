// Streaming port of the codec's 32-tap windowed-sinc resampler, for 24 kHz PCM.
export class RealtimeResampler {
  constructor() {
    this.samples = new Float32Array();
    this.base = 0;
    this.total = 0;
    this.next = 0;
    this.finished = false;
  }
  push(input, final = false) {
    if (this.finished) throw new Error('Resampler is finished.');
    const samples = new Float32Array(this.samples.length + input.length);
    samples.set(this.samples);
    samples.set(input, this.samples.length);
    this.samples = samples;
    this.total += input.length;
    const end = Math.max(this.next, Math.ceil((this.total - (final ? 0 : 16)) / 1.5));
    const output = new Float32Array(end - this.next);
    const cutoff = (16000 / 24000) * 0.94;
    for (let at = 0; this.next < end; this.next++, at++) {
      const center = this.next * 1.5;
      let sum = 0,
        weight = 0;
      for (let i = -15; i <= 16; i++) {
        const position = Math.floor(center) + i;
        const distance = center - position;
        const sinc =
          Math.abs(distance) < 1e-10
            ? cutoff
            : Math.sin(Math.PI * distance * cutoff) / (Math.PI * distance);
        const coefficient = sinc * (0.5 + 0.5 * Math.cos((Math.PI * distance) / 16));
        const index = Math.max(0, Math.min(this.total - 1, position));
        sum += this.samples[index - this.base] * coefficient;
        weight += coefficient;
      }
      output[at] = sum / weight;
    }
    const discard = Math.max(0, Math.min(this.total, Math.floor(this.next * 1.5) - 16) - this.base);
    this.samples = this.samples.slice(discard);
    this.base += discard;
    this.finished = final;
    return output;
  }
}
