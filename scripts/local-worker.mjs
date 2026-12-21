import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import path from 'node:path';
export function localWorker(options = {}) {
  const root = process.cwd();
  return new Miniflare(
    convertV4MiniflareOptions({
      name: 'edge-asr-test',
      modules: [
        { type: 'ESModule', path: path.join(root, 'build/index.js') },
        ...['ort', 'codecs'].map((name) => ({
          type: 'CompiledWasm',
          path: path.join(root, `build/${name}.wasm`),
        })),
      ],
      modulesRoot: path.join(root, 'build'),
      compatibilityDate: '2026-12-16',
      durableObjects: { ASR: { className: 'AsrEngine', useSQLite: true } },
      bindings: {
        ASR_API_KEY: 'local-key',
        DAILY_ATTEMPTS: '1000',
        DAILY_RESERVED_SECONDS: '10000',
      },
      assets: {
        directory: path.join(root, 'models'),
        binding: 'ASSETS',
        run_worker_first: true,
        routerConfig: { has_user_worker: true },
      },
      inspectorPort: 0,
      ...options,
    }),
  );
}
export async function upload(target, file, filename, fields = {}) {
  const form = new FormData();
  form.set('model', 'zipformer-zh');
  form.set('file', new Blob([file]), filename);
  for (const [key, value] of Object.entries(fields)) form.set(key, String(value));
  const request = new Request('https://asr.test/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: 'Bearer local-key' },
    body: form,
  });
  return target.dispatchFetch(request.url, {
    method: 'POST',
    headers: Object.fromEntries(request.headers),
    body: await request.arrayBuffer(),
  });
}
