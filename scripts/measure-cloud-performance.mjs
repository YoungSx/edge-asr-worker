// Deploy separate bounded baseline/candidate workers first. Never changes quotas.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const targets = JSON.parse(await readFile(process.env.ASR_PERFORMANCE_TARGETS, 'utf8'));
const key = (await readFile(process.env.ASR_API_KEY_FILE ?? 'private/api-key', 'utf8')).trim();
const wav = await readFile('research/upstream/test_wavs/0.wav');
const records = [];
for (const [label, origin] of Object.entries(targets)) {
  if (new URL(origin).protocol !== 'https:') throw new Error('Use HTTPS test workers');
  for (let i = 0; i < 6; i++) {
    const form = new FormData();
    form.set('file', new Blob([wav]), 'speech.wav');
    form.set('model', 'zipformer-zh');
    form.set('response_format', 'verbose_json');
    const started = performance.now(),
      response = await fetch(new URL('/v1/audio/transcriptions', origin), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key },
        body: form,
        signal: AbortSignal.timeout(45000),
      });
    const result = await response.json(),
      wallMs = performance.now() - started;
    assert.equal(response.status, 200, JSON.stringify(result));
    const transcript = { text: result.text, duration: result.duration, segments: result.segments };
    const resultSha256 = createHash('sha256').update(JSON.stringify(transcript)).digest('hex');
    if (records.length)
      assert.equal(resultSha256, records[0].resultSha256, 'Changed transcript/timestamps/scores');
    records.push({
      label,
      request: i,
      firstRequest: i === 0,
      wallMs,
      audioSeconds: result.duration,
      wasmBytes: Number(response.headers.get('X-Wasm-Memory-Bytes')),
      resultSha256,
    });
    console.log(JSON.stringify(records.at(-1)));
  }
}
await mkdir('test/output', { recursive: true });
await writeFile(
  'test/output/cloud-performance.json',
  JSON.stringify(
    {
      checkedUtc: new Date().toISOString(),
      scope:
        'One first observed request and five warm requests per separate freshly deployed Cloudflare test worker; client wall includes network; no p95 or universal cold-start claim',
      records,
    },
    null,
    2,
  ) + '\n',
);
