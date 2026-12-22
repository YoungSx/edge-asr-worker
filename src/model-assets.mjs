import { ort, getRuntime } from './runtime.mjs';
import { loadModelSession } from './model-loader.mjs';
let maxAssetChunkBytes = 0;
export const modelLoadMaxChunkBytes = () => maxAssetChunkBytes;
export const loadSession = (assets, entry, signal) =>
  loadModelSession(
    assets,
    entry,
    signal,
    getRuntime(),
    (view, options) => ort.InferenceSession.create(view, options),
    (bytes) => {
      maxAssetChunkBytes = Math.max(maxAssetChunkBytes, bytes);
    },
  );
