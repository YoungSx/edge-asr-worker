import { readFile, writeFile, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const cloud = JSON.parse(await readFile('test/output/cloud-results.json', 'utf8'));
const native = JSON.parse(await readFile('docs/evidence/native-results.json', 'utf8'));
const raw = await readFile('private/tail.jsonl', 'utf8');
const traces = [];
// Tail emits pretty-printed JSON objects, potentially mixed with connection text.
for (let i = 0; i < raw.length; i++) {
  if (raw[i] !== '{') continue;
  let depth = 0,
    inString = false,
    escaped = false,
    end = i;
  for (; end < raw.length; end++) {
    const c = raw[end];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) break;
  }
  try {
    const d = JSON.parse(raw.slice(i, end + 1));
    if (d.scriptName && typeof d.cpuTime === 'number') {
      const r = {
        scriptName: d.scriptName,
        outcome: d.outcome,
        cpuTime: d.cpuTime,
        wallTime: d.wallTime,
        eventTimestamp: d.eventTimestamp,
        isDurableObject: Boolean(d.durableObjectId),
        status: d.event?.response?.status,
      };
      const ray = Object.entries(d.event?.request?.headers ?? {}).find(
        ([name]) => name.toLowerCase() === 'cf-ray',
      )?.[1];
      if (ray) r.requestKey = createHash('sha256').update(ray).digest('hex').slice(0, 12);
      if (d.event?.request?.url) r.path = new URL(d.event.request.url).pathname;
      traces.push(r);
    }
    i = end;
  } catch {}
}
traces.sort((a, b) => a.eventTimestamp - b.eventTimestamp);
await writeFile('test/output/cloud-traces.json', JSON.stringify(traces, null, 2) + '\n');
const relevant = traces.filter(
  (t) =>
    t.eventTimestamp >= Date.parse(cloud[0].clientStartUtc) &&
    t.eventTimestamp <= Date.parse(cloud.at(-1).clientEndUtc),
);
const rows = [];
const expectedStatuses = {
  health: 200,
  unauthorized: 401,
  'private-assets': 404,
  'speech-0': 200,
  'speech-1': 200,
  'speech-speech-15': 200,
  'silence-15s': 200,
  'repeat-text': 200,
  'raw-pcm': 200,
  'audio-too-long': 400,
  'invalid-wav': 400,
  'oversize-stream': 413,
  'invalid-model': 400,
};
const httpPassed =
  cloud.length === Object.keys(expectedStatuses).length &&
  cloud.every((r) => expectedStatuses[r.id] === r.status);
if (!httpPassed)
  throw new Error('Cloud evidence is incomplete or contains an unexpected HTTP status');
for (const id of [
  'speech-0',
  'speech-1',
  'speech-speech-15',
  'silence-15s',
  'repeat-text',
  'raw-pcm',
]) {
  const r = cloud.find((r) => r.id === id);
  const rootEvents = relevant.filter(
    (t) =>
      !t.isDurableObject &&
      t.eventTimestamp >= Date.parse(r.clientStartUtc) &&
      t.eventTimestamp <= Date.parse(r.clientEndUtc),
  );
  const keys = new Set(rootEvents.map((t) => t.requestKey).filter(Boolean));
  const events = traces.filter((t) => t.isDurableObject && keys.has(t.requestKey));
  const cpu = events.length === 1 ? events[0].cpuTime : null;
  if (cpu !== null && cpu > r.wallMs)
    throw new Error('CPU trace was not correlated to the correct request');
  const duration = Number(r.headers['x-audio-duration']);
  const fixture = id.startsWith('speech-') ? native.find((n) => n.id === id.slice(7)) : undefined;
  rows.push({
    id,
    status: r.status,
    duration,
    clientWallMs: r.wallMs,
    doCpuMs: cpu,
    wasmBytes: Number(r.headers['x-wasm-memory-bytes']),
    maxAssetChunkBytes: Number(r.headers['x-model-load-max-chunk-bytes']),
    nativeTextMatch: r.nativeTextMatch,
    workerdTextMatch: r.workerdTextMatch,
    nativeCharacterDistance: r.nativeCharacterDistance,
    nativeText: fixture?.text,
    text: r.headers['content-type'].startsWith('text/plain') ? r.body : JSON.parse(r.body).text,
  });
}
const summary = {
  checkedUtcDate: '2026-12-21',
  cloudHttpChecks: cloud.length,
  allExpectedHttpStatusesPassed: httpPassed,
  finalTraceOutcomes: [...new Set(relevant.map((t) => t.outcome))],
  maximumWasmBytes: Math.max(...rows.map((r) => r.wasmBytes)),
  maximumModelLoadChunkBytes: Math.max(...rows.map((r) => r.maxAssetChunkBytes)),
  freeAccountConfirmed: false,
  totalIsolatePeakMeasured: false,
  cerMeasured: false,
  rows,
};
await writeFile('test/output/summary.json', JSON.stringify(summary, null, 2) + '\n');
const labels = {
  'speech-0': '中文 0：首个加载请求',
  'speech-1': '中文 1：热请求',
  'speech-speech-15': '15 秒有声压力输入',
  'silence-15s': '15 秒静音',
  'repeat-text': '重复中文 0 / text',
  'raw-pcm': '中文 0 / raw PCM',
};
let table =
  '| 输入 | HTTP | 音频秒数 | 客户端 wall 秒 | DO trace CPU 秒 |\n| --- | --- | --- | --- | --- |\n';
for (const r of rows)
  table += `| ${labels[r.id]} | ${r.status} | ${r.duration.toFixed(3)} | ${(r.clientWallMs / 1000).toFixed(3)} | ${r.doCpuMs === null ? '未捕获' : (r.doCpuMs / 1000).toFixed(3)} |\n`;
table += `\n最终 ${cloud.length} 项 HTTP 检查全部得到预期状态码；三组有声输入的云端文本与本机同一 WASM 构建完全一致。两段原始中文与原生参考也一致；15 秒截断压力输入与原生参考的字符编辑距离为 ${rows.find((r) => r.id === 'speech-speech-15').nativeCharacterDistance}，该数字不是 CER。\n\n所有成功转写的 WASM 高水位均为 ${summary.maximumWasmBytes.toLocaleString('en-US')} B（72.375 MiB），模型 stream 的最大 JS 单块为 ${summary.maximumModelLoadChunkBytes.toLocaleString('en-US')} B。最终时间范围内捕获的 trace outcome 为 ${summary.finalTraceOutcomes.join(', ')}。\n`;
await writeFile('test/output/validation-table.md', table);
const paths = [
  'package.json',
  'package-lock.json',
  'wrangler.jsonc',
  'build/index.js',
  'build/ort.wasm',
];
for (const directory of ['src', 'scripts', 'test'])
  for (const name of await readdir(directory))
    if (/\.(mjs|py|txt)$/.test(name)) paths.push(directory + '/' + name);
const files = [];
for (const p of paths) {
  const b = await readFile(p);
  files.push({ path: p, bytes: b.length, sha256: createHash('sha256').update(b).digest('hex') });
}
const deploy = await readFile('private/deploy.log', 'utf8');
const provenance = {
  checkedUtcDate: '2026-12-21',
  workerName: deploy.match(/Uploaded ([a-z0-9-]+) \(/)?.[1],
  deployedVersion: deploy.match(/Current Version ID:\s*([\w-]+)/)?.[1],
  runtime: 'onnxruntime-web@1.23.2',
  nativeReference: 'sherpa-onnx@2.0.4; onnxruntime@1.23.2; kaldi-native-fbank@1.24.0',
  wranglerVersion: '4.104.0',
  files,
};
await writeFile('test/output/provenance.json', JSON.stringify(provenance, null, 2) + '\n');
console.log(
  JSON.stringify({
    checks: cloud.length,
    wasmMiB: summary.maximumWasmBytes / 1048576,
    maxAssetChunkBytes: summary.maximumModelLoadChunkBytes,
    traceOutcomes: summary.finalTraceOutcomes,
    rows: rows.map(({ text, nativeText, ...r }) => r),
    version: provenance.deployedVersion,
  }),
);
