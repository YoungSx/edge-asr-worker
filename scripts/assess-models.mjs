// Opt-in host-only capacity experiment. Never adds candidates to production.
import { readFile, writeFile, mkdir, readdir, copyFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { memoryProfile } from './memory-profile.mjs';

const candidates = [
  {
    id: 'english-20m',
    repository: 'csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17',
    revision: 'd42f2d9f7ca24806fb667456a18a9f1b60f70d16',
    base: false,
    files: [
      [
        'encoder-epoch-99-avg-1.int8.onnx',
        42845182,
        '3810755ce7c3ab26b42a8bcf39d191308fa27fb0f53358823ba46141d03b7eb3',
      ],
      [
        'decoder-epoch-99-avg-1.int8.onnx',
        539499,
        '21e2a2acd961b3ac72f55be2f10f1a285e1b0b0ba010d7c0b6eab141411b163c',
      ],
      [
        'joiner-epoch-99-avg-1.int8.onnx',
        259572,
        'e085d73b593cf9b0707f370dbd656d58327d3fe36d80d849202ef81df02cb01e',
      ],
    ],
  },
  {
    id: 'language-identification',
    repository: 'deepghs/silero-lang95-onnx',
    revision: 'bf21c4f59503dc182ab4d69328889b93c51bf70f',
    base: true,
    files: [
      [
        'lang_classifier_95.onnx',
        16972591,
        '12a91f706ad6ca5a5eba4e84a96739d077e56f121ec71db86a752f62e218a227',
      ],
    ],
    run: { input: [1, 80000] },
    exerciseCodec: true,
    speechInput: true,
  },
  {
    id: 'speaker-embedding',
    repository: 'onnx-community/wespeaker-voxceleb-resnet34-LM',
    revision: '6a61a1833ff2583aabeba044f5c8221f00b67ceb',
    base: true,
    files: [
      [
        'onnx/model_int8.onnx',
        6685123,
        '6416fae0599c33bdaf7188e99695edc5fafde190a102c511c881245a109de4c3',
      ],
    ],
  },
  {
    id: 'speaker-embedding-float32',
    repository: 'onnx-community/wespeaker-voxceleb-resnet34-LM',
    revision: '6a61a1833ff2583aabeba044f5c8221f00b67ceb',
    base: true,
    files: [
      [
        'onnx/model.onnx',
        26535549,
        '3955447b0499dc9e0a4541a895df08b03c69098eba4e56c02b5603e9f7f4fcbb',
      ],
    ],
  },
  {
    id: 'speaker-segmentation',
    repository: 'csukuangfj/sherpa-onnx-pyannote-segmentation-3-0',
    revision: '9403a6902bb58e3d5ae8c7e77c3422de279db2e0',
    base: true,
    files: [
      [
        'model.int8.onnx',
        1540506,
        'd582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d',
      ],
    ],
    run: { x: [1, 1, 160000] },
  },
];
const assets = path.resolve('research/model-probe-assets'),
  build = path.resolve('research/model-probe-build');
await mkdir(assets, { recursive: true });
await mkdir('test/output', { recursive: true });
for (const name of await readdir('models'))
  await copyFile(path.join('models', name), path.join(assets, name));
await copyFile('test/output/codecs/boundary.opus', path.join(assets, 'capacity.opus'));
await copyFile('research/upstream/test_wavs/0.wav', path.join(assets, 'test-speech.wav'));
const records = [];
for (const candidate of candidates) {
  const entries = [],
    hashes = [];
  for (const [filename, size, expectedSha256] of candidate.files) {
    const cache = path.resolve('research/model-probe-downloads', candidate.id, filename);
    await mkdir(path.dirname(cache), { recursive: true });
    let bytes;
    try {
      bytes = await readFile(cache);
    } catch {}
    if (
      bytes?.length !== size ||
      createHash('sha256').update(bytes).digest('hex') !== expectedSha256
    ) {
      const response = await fetch(
        `https://huggingface.co/${candidate.repository}/resolve/${candidate.revision}/${filename}`,
        { signal: AbortSignal.timeout(120000) },
      );
      if (!response.ok) throw new Error(`Candidate download HTTP ${response.status}`);
      bytes = Buffer.from(await response.arrayBuffer());
      if (
        bytes.length !== size ||
        createHash('sha256').update(bytes).digest('hex') !== expectedSha256
      )
        throw new Error('Candidate does not match pinned size and SHA256');
      await writeFile(cache, bytes);
    }
    hashes.push({
      filename,
      bytes: size,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    const parts = [];
    for (let at = 0; at < size; at += 16 * 1024 * 1024) {
      const part = bytes.subarray(at, at + 16 * 1024 * 1024);
      const name = `${candidate.id}-${entries.length}-${parts.length}.part`;
      await writeFile(path.join(assets, name), part);
      parts.push({ path: '/' + name, bytes: part.length });
    }
    entries.push({ bytes: size, parts });
  }
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      name: 'edge-asr-test',
      modules: [
        { type: 'ESModule', path: path.join(build, 'index.js') },
        { type: 'CompiledWasm', path: path.join(build, 'ort.wasm') },
        { type: 'CompiledWasm', path: path.join(build, 'codecs.wasm') },
      ],
      modulesRoot: build,
      compatibilityDate: '2026-12-16',
      durableObjects: { PROBE: { className: 'ModelProbe', useSQLite: true } },
      assets: {
        directory: assets,
        binding: 'ASSETS',
        run_worker_first: true,
        routerConfig: { has_user_worker: true },
      },
      inspectorPort: 0,
    }),
  );
  let profile;
  try {
    await mf.ready;
    profile = await memoryProfile(mf);
    const started = performance.now();
    const r = await mf.dispatchFetch('https://probe.test/', {
      method: 'POST',
      body: JSON.stringify({
        entries,
        base: candidate.base,
        run: candidate.run,
        exerciseCodec: candidate.exerciseCodec,
        speechInput: candidate.speechInput,
      }),
    });
    const result = await r.json();
    const memory = await profile.finish(
      result.wasmBytes,
      JSON.parse(await readFile(path.join(build, 'build-info.json'))).uncompressedBundleBytes,
    );
    profile = null;
    records.push({
      id: candidate.id,
      repository: candidate.repository,
      revision: candidate.revision,
      withChineseAsr: candidate.base,
      files: hashes,
      ...result,
      wallMs: performance.now() - started,
      memory,
    });
    console.log(JSON.stringify(records.at(-1)));
    await writeFile(
      'test/output/model-feasibility.json',
      JSON.stringify(
        {
          checkedUtc: new Date().toISOString(),
          scope:
            'Host workerd, pinned ORT WASM 96 MiB cap; load and configured zero-input inference screening; no quality or cloud certification',
          records,
        },
        null,
        2,
      ) + '\n',
    );
  } finally {
    if (profile) await profile.finish(0, 0);
    await mf.dispose();
  }
}
