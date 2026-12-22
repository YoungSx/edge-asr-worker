// Kaldi-compatible 80-bin Fbank: 25 ms Povey window, 10 ms shift,
// dither=0, snip_edges=false, low_freq=20, high_freq=7600, normalized samples.
const N = 512,
  W = 400,
  SHIFT = 160,
  BINS = 80;
const mel = (hz) => 1127 * Math.log(1 + hz / 700);
const window = Float64Array.from({ length: W }, (_, i) =>
  Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (W - 1)), 0.85),
);
const low = mel(20),
  high = mel(7600),
  step = (high - low) / (BINS + 1);
const filters = Array.from({ length: BINS }, (_, b) => {
  const left = low + b * step,
    center = left + step,
    right = center + step;
  const weights = [];
  for (let k = 0; k < N / 2; k++) {
    const m = mel((k * 16000) / N);
    if (m > left && m < right)
      weights.push([
        k,
        m <= center ? (m - left) / (center - left) : (right - m) / (right - center),
      ]);
  }
  return weights;
});
function fft(re, im) {
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= N; size *= 2) {
    const a = (-2 * Math.PI) / size,
      c = Math.cos(a),
      s = Math.sin(a);
    for (let start = 0; start < N; start += size) {
      let wr = 1,
        wi = 0;
      for (let j = 0; j < size / 2; j++) {
        const p = start + j,
          q = p + size / 2,
          tr = wr * re[q] - wi * im[q],
          ti = wr * im[q] + wi * re[q];
        re[q] = re[p] - tr;
        im[q] = im[p] - ti;
        re[p] += tr;
        im[p] += ti;
        const t = wr * c - wi * s;
        wi = wr * s + wi * c;
        wr = t;
      }
    }
  }
}
function featureAt(read, f, length, result, offset, scratch) {
  const { re, im, frame } = scratch;
  re.fill(0);
  im.fill(0);
  const start = f * SHIFT + SHIFT / 2 - W / 2;
  let mean = 0;
  for (let j = 0; j < W; j++) {
    let index = start + j;
    while (index < 0 || index >= length) index = index < 0 ? -index - 1 : 2 * length - 1 - index;
    frame[j] = read(index);
    mean += frame[j];
  }
  mean /= W;
  for (let j = 0; j < W; j++) frame[j] -= mean;
  for (let j = W - 1; j > 0; j--) frame[j] -= 0.97 * frame[j - 1];
  frame[0] *= 0.03;
  for (let j = 0; j < W; j++) re[j] = frame[j] * window[j];
  fft(re, im);
  for (let b = 0; b < BINS; b++) {
    let energy = 0;
    for (const [k, w] of filters[b]) energy += (re[k] * re[k] + im[k] * im[k]) * w;
    result[offset + b] = Math.log(Math.max(energy, 1.1920928955078125e-7));
  }
}

// Retains only samples needed by the next 25 ms window. Padding occurs once at EOS.
export class StreamingFbank {
  constructor(tailSeconds = 0.3) {
    // Reuse FFT/frame storage instead of allocating ~11 KiB per feature frame.
    this.scratch = { re: new Float64Array(N), im: new Float64Array(N), frame: new Float64Array(W) };
    this.tail = Math.round(tailSeconds * 16000);
    this.samples = new Float32Array();
    this.base = 0;
    this.total = 0;
    this.frame = 0;
    this.done = false;
  }
  push(samples, final = false) {
    if (this.done) throw new Error('Feature stream is already finished.');
    const joined = new Float32Array(this.samples.length + samples.length);
    joined.set(this.samples);
    joined.set(samples, this.samples.length);
    this.samples = joined;
    this.total += samples.length;
    const length = this.total + (final ? this.tail : 0);
    const last = final
      ? Math.floor((length + SHIFT / 2) / SHIFT)
      : Math.max(0, Math.floor((this.total - 280) / SHIFT) + 1);
    const frames = Math.max(0, last - this.frame),
      data = new Float32Array(frames * BINS);
    const read = (i) => (i >= this.total ? 0 : this.samples[i - this.base]);
    for (let i = 0; i < frames; i++)
      featureAt(read, this.frame++, length, data, i * BINS, this.scratch);
    const discardTo = Math.min(this.total, Math.max(0, this.frame * SHIFT - 120));
    this.samples = this.samples.slice(discardTo - this.base);
    this.base = discardTo;
    if (final) {
      this.done = true;
      this.samples = new Float32Array();
    }
    return { data, frames };
  }
}
export function fbank(samples, tailSeconds = 0.3) {
  return new StreamingFbank(tailSeconds).push(samples, true);
}
