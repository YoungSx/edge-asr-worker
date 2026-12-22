import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedLogProbability } from '../src/probability.mjs';
import { decodeG711 } from '../src/g711.mjs';
import { NoiseReducer, parseNoiseReduction } from '../src/noise-reduction.mjs';

test('joiner conditional log probabilities are normalized and numerically stable', () => {
  const logits = [10000, 9999, 9998];
  const scores = logits.map((_, i) => selectedLogProbability(logits, i));
  assert.ok(Math.abs(scores.reduce((n, x) => n + Math.exp(x), 0) - 1) < 1e-12);
  assert.ok(Math.abs(scores[0] + Math.log(1 + Math.exp(-1) + Math.exp(-2))) < 1e-12);
  assert.ok(scores.every((x) => x <= 0));
  assert.throws(() => selectedLogProbability([NaN, 0], 1), /Non-finite/);
  assert.equal(selectedLogProbability([0, -10000], 0), 0);
});

test('G.711 decoding preserves reference codewords and signs', () => {
  assert.deepEqual(
    [...decodeG711(Uint8Array.of(255, 127, 0, 128), 'audio/pcmu')].map((x) => x * 32768),
    [0, 0, -32124, 32124],
  );
  assert.deepEqual(
    [...decodeG711(Uint8Array.of(213, 85, 170, 42), 'audio/pcma')].map((x) => x * 32768),
    [8, -8, 32256, -32256],
  );
});

test('noise reduction is packet invariant, rejects bad configuration and bounds distortion', () => {
  const config = parseNoiseReduction({ type: 'near_field' });
  assert.equal(config.strength, 1);
  assert.equal(parseNoiseReduction({ strength: 0.5 }, config).type, 'near_field');
  for (const value of [
    {},
    { type: 'learned' },
    { type: 'far_field', strength: 2 },
    { type: 'near_field', extra: 1 },
  ])
    assert.throws(() => parseNoiseReduction(value), /near_field/);
  const input = Float32Array.from(
    { length: 16000 },
    (_, i) => 0.1 + 0.2 * Math.sin((2 * Math.PI * 440 * i) / 16000),
  );
  const whole = new NoiseReducer(config).push(input);
  const reducer = new NoiseReducer(config),
    parts = [];
  for (let i = 0; i < input.length; i += 137)
    parts.push(...reducer.push(input.subarray(i, i + 137)));
  assert.deepEqual(Float32Array.from(parts), whole);
  assert.ok(Math.abs(whole.slice(8000).reduce((n, x) => n + x, 0) / 8000) < 0.001);
  let rms = 0;
  for (let i = 8000; i < whole.length; i++) rms += whole[i] ** 2;
  assert.ok(Math.sqrt(rms / 8000) > 0.13);
  assert.deepEqual(new NoiseReducer({ ...config, strength: 0 }).push(input), input);
});
