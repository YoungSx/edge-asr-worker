// Whisper Tiny's 16 kHz front end: centered 400-point Hann STFT, 160-sample
// hop, 80 Slaney filters, 30 seconds of right padding and log compression.
const size = 400,
  hop = 160,
  frames = 3000,
  bins = 80;
const logStep = Math.log(6.4) / 27;
const hz = (mel) => (mel < 15 ? (mel * 200) / 3 : 1000 * Math.exp(logStep * (mel - 15)));
const maxMel = 15 + Math.log(8) / logStep;
const window = Float64Array.from(
  { length: size },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size),
);
const filters = Array.from({ length: bins }, (_, i) => {
  const lo = hz((i * maxMel) / 81),
    mid = hz(((i + 1) * maxMel) / 81),
    hi = hz(((i + 2) * maxMel) / 81);
  const weights = [];
  for (let k = Math.ceil(lo / 40); k <= Math.floor(hi / 40); k++)
    weights.push([
      k,
      (2 / (hi - lo)) * Math.min((40 * k - lo) / (mid - lo), (hi - 40 * k) / (hi - mid)),
    ]);
  return weights;
});
const table = new Map();
for (let n = size; n > 1; n /= n % 2 === 0 ? 2 : 5)
  table.set(n, {
    re: Float64Array.from({ length: n }, (_, k) => Math.cos((-2 * Math.PI * k) / n)),
    im: Float64Array.from({ length: n }, (_, k) => Math.sin((-2 * Math.PI * k) / n)),
  });

export function whisperFeatures(samples) {
  if (samples.length > frames * hop) throw new RangeError('Whisper input exceeds 30 seconds');
  const result = new Float32Array(bins * frames).fill(-10);
  const signal = new Float64Array(size),
    re = new Float64Array(size),
    im = new Float64Array(size);
  const a = new Float64Array(5),
    b = new Float64Array(5),
    power = new Float64Array(size / 2 + 1);
  function fft(n, start, stride, out) {
    if (n === 1) {
      re[out] = signal[start];
      im[out] = 0;
      return;
    }
    const radix = n % 2 === 0 ? 2 : 5,
      step = n / radix;
    for (let j = 0; j < radix; j++) fft(step, start + j * stride, stride * radix, out + j * step);
    const w = table.get(n);
    for (let k = 0; k < step; k++) {
      for (let j = 0; j < radix; j++) {
        a[j] = re[out + j * step + k];
        b[j] = im[out + j * step + k];
      }
      for (let j = 0; j < radix; j++) {
        const bin = j * step + k;
        let x = 0,
          y = 0;
        for (let q = 0; q < radix; q++) {
          const angle = (q * bin) % n;
          x += a[q] * w.re[angle] - b[q] * w.im[angle];
          y += a[q] * w.im[angle] + b[q] * w.re[angle];
        }
        re[out + bin] = x;
        im[out + bin] = y;
      }
    }
  }
  let peak = -10;
  const padded = frames * hop;
  const active =
    samples.length > padded - size
      ? frames
      : Math.min(frames, Math.ceil((samples.length + size / 2) / hop));
  for (let f = 0; f < active; f++) {
    for (let i = 0; i < size; i++) {
      const at = f * hop + i - size / 2;
      const reflected = at < 0 ? -at : at >= padded ? 2 * padded - at - 2 : at;
      signal[i] = (samples[reflected] ?? 0) * window[i];
    }
    fft(size, 0, 1, 0);
    for (let k = 0; k < power.length; k++) power[k] = re[k] ** 2 + im[k] ** 2;
    for (let i = 0; i < bins; i++) {
      let energy = 0;
      for (const [k, w] of filters[i]) energy += power[k] * w;
      const value = Math.log10(Math.max(1e-10, energy));
      result[i * frames + f] = value;
      peak = Math.max(peak, value);
    }
  }
  for (let i = 0; i < result.length; i++) result[i] = (Math.max(result[i], peak - 8) + 4) / 4;
  return result;
}
