// Streaming port of the codec's 32-tap windowed-sinc resampler.
export class RealtimeResampler {
  constructor(rate = 24000) {
    if (![8000, 24000].includes(rate)) throw new Error('Unsupported realtime rate.');
    this.ratio = rate / 16000;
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
    const end = Math.max(this.next, Math.ceil((this.total - (final ? 0 : 16)) / this.ratio));
    const output = new Float32Array(end - this.next);
    // Upsampling needs reconstruction at the source Nyquist frequency; the
    // antialias transition margin belongs only to the downsampling path.
    const cutoff = this.ratio < 1 ? 1 : (1 / this.ratio) * 0.94;
    for (let at = 0; this.next < end; this.next++, at++) {
      const center = this.next * this.ratio;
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
    const discard = Math.max(
      0,
      Math.min(this.total, Math.floor(this.next * this.ratio) - 16) - this.base,
    );
    this.samples = this.samples.slice(discard);
    this.base += discard;
    this.finished = final;
    return output;
  }
}
