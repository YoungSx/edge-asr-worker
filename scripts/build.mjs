import { build } from 'esbuild';
import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import sourceManifest from '../config/model.json' with { type: 'json' };

const root = process.cwd();
const probe = process.argv.includes('--model-probe');
const output = probe ? 'research/model-probe-build' : 'build';
const ort = path.join(root, 'node_modules/onnxruntime-web');
if (JSON.parse(await readFile(path.join(ort, 'package.json'), 'utf8')).version !== '1.23.2')
  throw new Error('Adapter requires onnxruntime-web@1.23.2');
await mkdir(output, { recursive: true });
const derived = JSON.parse(await readFile('models/runtime-manifest.json', 'utf8'));
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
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
await copyFile(path.join(ort, 'dist/ort-wasm-simd-threaded.wasm'), `${output}/ort.wasm`);
await build({
  entryPoints: [probe ? 'scripts/model-probe-worker.mjs' : 'src/worker.mjs'],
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
          return {
            loader: 'ts',
            contents: source.replace(
              free,
              "if (options?.extra?.session?.use_ort_model_bytes_directly !== '1') wasm._free(modelDataOffset);",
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
          return {
            loader: 'js',
            contents: source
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
const codec = await readFile(`${output}/codecs.wasm`);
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
};
await writeFile(`${output}/build-info.json`, JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify(evidence));
