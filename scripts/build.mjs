import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import sourceManifest from '../config/model.json' with { type: 'json' };
import moonshineSource from '../config/moonshine.json' with { type: 'json' };
import whisperSource from '../config/whisper.json' with { type: 'json' };

const root = process.cwd();
const probe = process.argv.includes('--model-probe');
const whisperWorker = process.argv.includes('--whisper');
const output = whisperWorker
  ? 'research/whisper-build'
  : probe
    ? 'research/model-probe-build'
    : 'build';
const ort = path.join(root, 'node_modules/onnxruntime-web');
if (JSON.parse(await readFile(path.join(ort, 'package.json'), 'utf8')).version !== '1.23.2')
  throw new Error('Adapter requires onnxruntime-web@1.23.2');
await mkdir(output, { recursive: true });
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
if (!whisperWorker) {
  const derived = JSON.parse(await readFile('models/runtime-manifest.json', 'utf8'));
  if (
    derived.recipe?.sourceManifestSha256 !== digest(await readFile('config/model.json')) ||
    derived.recipe?.converterSha256 !== digest(await readFile('scripts/optimize-models.py')) ||
    derived.recipe?.onnxruntime !== '1.23.2' ||
    derived.recipe?.onnx !== '1.20.1' ||
    derived.recipe?.numpy !== '2.5.5' ||
    derived.recipe?.batchSize !== 1 ||
    derived.recipe?.optimization !== 'extended' ||
    derived.id !== sourceManifest.id ||
    derived.revision !== sourceManifest.revision
  )
    throw new Error('Run prepare:models for the current conversion recipe');
  for (const [role, original] of Object.entries(sourceManifest.models)) {
    const entry = derived.models[role];
    if (
      entry?.sourceSha256 !== original.sha256 ||
      entry.format !== 'ort' ||
      !Array.isArray(entry.parts) ||
      !entry.parts.length
    )
      throw new Error('Invalid derived model provenance');
    const whole = createHash('sha256');
    let total = 0;
    for (const part of entry.parts) {
      if (!/^\/[a-z]+-ort\.part\d+$/.test(part.path)) throw new Error('Invalid derived asset path');
      const bytes = await readFile('models' + part.path);
      if (bytes.length !== part.bytes || digest(bytes) !== part.sha256)
        throw new Error('Derived model part differs from manifest');
      total += bytes.length;
      whole.update(bytes);
    }
    if (total !== entry.bytes || whole.digest('hex') !== entry.sha256)
      throw new Error('Derived model differs from manifest');
  }
  const moonshine = JSON.parse(await readFile('models/moonshine-manifest.json', 'utf8'));
  for (const source of moonshineSource.models) {
    const prepared = moonshine[source.id];
    if (
      prepared?.revision !== source.revision ||
      prepared.catalogRevision !== moonshineSource.catalogRevision ||
      prepared.language !== source.language
    )
      throw new Error('Run prepare:models for the current Moonshine manifest');
    for (const original of source.files) {
      if (original.filename.endsWith('.ort')) {
        const role = original.filename.replace('.ort', '').replace('.', '-');
        const entry = prepared.models[role];
        if (
          entry?.format !== 'ort' ||
          entry.bytes !== original.bytes ||
          entry.sha256 !== original.sha256 ||
          !Array.isArray(entry.parts) ||
          !entry.parts.length
        )
          throw new Error('Invalid Moonshine model provenance');
        const hash = createHash('sha256');
        let size = 0;
        for (const part of entry.parts) {
          if (!/^\/moonshine-(?:zh|en)-[a-z_-]+\.part\d+$/.test(part.path))
            throw new Error('Invalid Moonshine asset path');
          const bytes = await readFile('models' + part.path);
          if (bytes.length !== part.bytes || digest(bytes) !== part.sha256)
            throw new Error('Moonshine model part differs from manifest');
          hash.update(bytes);
          size += bytes.length;
        }
        if (size !== entry.bytes || hash.digest('hex') !== entry.sha256)
          throw new Error('Moonshine model differs from pinned SHA256');
      } else {
        const entry = prepared[original.filename === 'tokenizer.bin' ? 'tokenizer' : 'config'];
        if (entry?.path !== `/${source.id}-${original.filename}`)
          throw new Error('Invalid Moonshine metadata path');
        const bytes = await readFile('models' + entry.path);
        if (bytes.length !== original.bytes || digest(bytes) !== original.sha256)
          throw new Error('Moonshine metadata differs from pinned SHA256');
      }
    }
  }
}
if (whisperWorker) {
  const whisper = JSON.parse(
    await readFile('research/whisper-assets/whisper-manifest.json', 'utf8'),
  );
  if (
    whisper.id !== whisperSource.id ||
    whisper.language !== whisperSource.language ||
    whisper.revision !== whisperSource.source.revision ||
    whisper.recipe?.converterSha256 !== digest(await readFile('scripts/prepare-whisper.py')) ||
    whisper.recipe?.onnx !== '1.20.1' ||
    whisper.recipe?.onnxruntime !== '1.23.2' ||
    whisper.recipe?.numpy !== '2.5.5'
  )
    throw new Error('Run prepare:whisper for the current Whisper conversion recipe');
  for (const [name, source] of Object.entries(whisperSource.source.files)) {
    const prepared = whisper.sourceFiles?.[name];
    if (prepared?.bytes !== source.bytes || prepared.sha256 !== source.sha256)
      throw new Error('Whisper source differs from the pinned model manifest');
  }
  for (const role of ['encoder', 'decoder', 'projection']) {
    const entry = whisper[role];
    if (!Array.isArray(entry?.parts) || !entry.parts.length)
      throw new Error(`Invalid Whisper ${role} asset manifest`);
    const whole = createHash('sha256');
    let total = 0;
    for (const [index, part] of entry.parts.entries()) {
      if (
        part.path !== `/whisper-${role}.part${index}` ||
        part.bytes < 1 ||
        part.bytes > 16 * 1024 * 1024
      )
        throw new Error('Invalid Whisper asset path');
      const bytes = await readFile('research/whisper-assets' + part.path);
      if (bytes.length !== part.bytes || digest(bytes) !== part.sha256)
        throw new Error(`Whisper asset differs from manifest: ${part.path}`);
      total += bytes.length;
      whole.update(bytes);
    }
    if (total !== entry.bytes || whole.digest('hex') !== entry.sha256)
      throw new Error(`Whisper model differs from manifest: ${role}`);
  }
  const tokenEntry = whisper.tokens;
  if (tokenEntry?.path !== '/whisper-tokens.json')
    throw new Error('Invalid Whisper tokenizer path');
  const whisperTokens = await readFile('research/whisper-assets' + tokenEntry.path);
  if (whisperTokens.length !== tokenEntry.bytes || digest(whisperTokens) !== tokenEntry.sha256)
    throw new Error('Whisper tokenizer differs from its manifest');
}
if (!whisperWorker) {
  execFileSync(
    'cargo',
    [
      'build',
      '--locked',
      '--manifest-path',
      'codecs/Cargo.toml',
      '--release',
      '--target',
      'wasm32-unknown-unknown',
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        CARGO_TARGET_DIR: path.join(root, 'research/codec-target'),
        RUSTFLAGS: '-C link-arg=--max-memory=16777216',
      },
    },
  );
  await copyFile(
    'research/codec-target/wasm32-unknown-unknown/release/edge_asr_codecs.wasm',
    `${output}/codecs.wasm`,
  );
}
await copyFile(path.join(ort, 'dist/ort-wasm-simd-threaded.wasm'), `${output}/ort.wasm`);
await build({
  entryPoints: [
    whisperWorker
      ? 'src/whisper-worker.mjs'
      : probe
        ? 'scripts/model-probe-worker.mjs'
        : 'src/worker.mjs',
  ],
  outfile: `${output}/index.js`,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  define: {
    process: 'undefined',
    'BUILD_DEFS.DISABLE_WEBGL': 'true',
    'BUILD_DEFS.DISABLE_WEBGPU': 'true',
    'BUILD_DEFS.DISABLE_WASM': 'false',
    'BUILD_DEFS.DISABLE_WASM_PROXY': 'true',
    'BUILD_DEFS.DISABLE_WASM_THREAD': 'true',
    'BUILD_DEFS.DISABLE_TRAINING': 'true',
    'BUILD_DEFS.DISABLE_JSEP': 'true',
    'BUILD_DEFS.IS_ESM': 'true',
    'BUILD_DEFS.DISABLE_WEBNN': 'true',
    'BUILD_DEFS.ENABLE_BUNDLE_WASM_JS': 'true',
    'BUILD_DEFS.ESM_IMPORT_META_URL': 'undefined',
    'BUILD_DEFS.BUNDLE_FILENAME': '"index.js"',
  },
  external: ['cloudflare:workers', 'node:*', 'module'],
  plugins: [
    {
      name: 'precompiled-single-thread-wasm',
      setup(b) {
        b.onLoad({ filter: /wasm-core-impl\.ts$/ }, async (args) => {
          const source = await readFile(args.path, 'utf8');
          const free = 'wasm._free(modelDataOffset);';
          if (source.split(free).length !== 2) throw new Error('Pinned model ownership changed');
          const copy = `        dataByteLength = data.byteLength;
        rawData = wasm._malloc(dataByteLength);
        allocs.push(rawData);
        wasm.HEAPU8.set(new Uint8Array(data.buffer, data.byteOffset, dataByteLength), rawData);`;
          if (source.split(copy).length !== 2)
            throw new Error('Pinned CPU tensor ownership changed');
          return {
            loader: 'ts',
            contents: source
              .replace(
                free,
                "if (options?.extra?.session?.use_ort_model_bytes_directly !== '1') wasm._free(modelDataOffset);",
              )
              .replace(
                copy,
                `        dataByteLength = data.byteLength;
        if (data.buffer === wasm.HEAPU8.buffer ||
            (data.__edgeAsrWasmPointer === data.byteOffset &&
             data.buffer instanceof SharedArrayBuffer &&
             data.byteOffset + dataByteLength <= wasm.HEAPU8.byteLength)) {
          rawData = data.byteOffset;
        } else {
          rawData = wasm._malloc(dataByteLength);
          allocs.push(rawData);
          wasm.HEAPU8.set(new Uint8Array(data.buffer, data.byteOffset, dataByteLength), rawData);
        }`,
              ),
          };
        });
        b.onLoad({ filter: /ort-wasm-simd-threaded\.mjs$/ }, async (args) => {
          const source = await readFile(args.path, 'utf8');
          const bootstrap =
            "if (isNode) isPthread = (await import('worker_threads')).workerData === 'em-pthread';";
          if (source.split(bootstrap).length !== 2)
            throw new Error('Pinned thread bootstrap changed');
          const allocation = 'new WebAssembly.Memory({initial:256,maximum:65536,shared:!0})';
          if (source.split(allocation).length !== 2)
            throw new Error('Pinned memory allocation changed');
          const growth = 'b*(1+.2/c)';
          if (whisperWorker && source.split(growth).length !== 2)
            throw new Error('Pinned memory growth policy changed');
          return {
            loader: 'js',
            contents: source
              .replace(growth, whisperWorker ? 'b' : growth)
              .replace(bootstrap, 'isPthread = false;')
              .replace(allocation, 'new WebAssembly.Memory({initial:256,maximum:1536,shared:!0})'),
          };
        });
        b.onResolve({ filter: /^compiled-codec-wasm$/ }, () => ({
          path: './codecs.wasm',
          external: true,
        }));
        b.onResolve({ filter: /^ort-compiled-wasm$/ }, () => ({
          path: './ort.wasm',
          external: true,
        }));
        b.onLoad({ filter: /wasm-utils-import\.ts$/ }, () => ({
          loader: 'js',
          resolveDir: path.join(ort, 'lib/wasm'),
          contents: `
      import factory from '../../dist/ort-wasm-simd-threaded.mjs';
      import compiled from 'ort-compiled-wasm';
      export const scriptSrc = undefined;
      export const isEsmImportMetaUrlHardcodedAsFileUri = false;
      export const inferWasmPathPrefixFromScriptSrc = () => undefined;
      export const importProxyWorker = () => { throw new Error('Proxy disabled'); };
      export const importWasmModule = async () => [undefined, config => {
        return factory({...config, instantiateWasm(imports, ready) {
          const instance = new WebAssembly.Instance(compiled, imports);
          ready(instance, compiled);
          return instance.exports;
        }});
      }];
    `,
        }));
      },
    },
  ],
});
const js = await readFile(`${output}/index.js`);
const wasm = await readFile(`${output}/ort.wasm`);
const codec = whisperWorker ? Buffer.alloc(0) : await readFile(`${output}/codecs.wasm`);
const evidence = {
  codecBytes: codec.length,
  jsBytes: js.length,
  wasmBytes: wasm.length,
  gzip9Bytes:
    gzipSync(js, { level: 9 }).length +
    gzipSync(wasm, { level: 9 }).length +
    gzipSync(codec, { level: 9 }).length,
  uncompressedBundleBytes: js.length + wasm.length + codec.length,
  freeBundleLimitBytes: 64 * 1024 * 1024,
  wasmMemoryCapBytes: 96 * 1024 * 1024,
  codecMemoryCapBytes: 16 * 1024 * 1024,
  ortWasmSha256: digest(wasm),
};
await writeFile(`${output}/build-info.json`, JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify(evidence));
