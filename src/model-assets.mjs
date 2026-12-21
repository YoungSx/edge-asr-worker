import { ort, getRuntime } from './runtime.mjs';

let maxAssetChunkBytes = 0;
export const modelLoadMaxChunkBytes = () => maxAssetChunkBytes;

export async function loadSession(assets, entry, signal) {
  const wasm = getRuntime();
  const ptr = wasm._malloc(entry.bytes);
  if (!ptr) throw new Error('Model memory allocation failed');
  let handedToOrt = false;
  try {
    let total = 0;
    for (const part of entry.parts) {
      const response = await assets.fetch('https://assets.internal' + part.path, { signal });
      if (!response.ok || !response.body) throw new Error('Model asset is unavailable');
      const reader = response.body.getReader();
      let count = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          maxAssetChunkBytes = Math.max(maxAssetChunkBytes, value.length);
          if (count + value.length > part.bytes)
            throw new Error('Model asset exceeds manifest size');
          // Reacquire HEAPU8 after every read: memory growth invalidates old views.
          wasm.HEAPU8.set(value, ptr + total + count);
          count += value.length;
        }
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
      if (count !== part.bytes) throw new Error('Model asset is truncated');
      total += count;
    }
    if (total !== entry.bytes) throw new Error('Model size does not match manifest');
    const view = new Uint8Array(wasm.HEAPU8.buffer, ptr, entry.bytes);
    // ORT 1.23.2 detects a view into its heap and frees it after session creation.
    handedToOrt = true;
    return await ort.InferenceSession.create(view, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      executionMode: 'sequential',
      enableCpuMemArena: false,
      enableMemPattern: false,
    });
  } finally {
    if (!handedToOrt) wasm._free(ptr);
  }
}
