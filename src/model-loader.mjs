export async function loadModelSession(
  assets,
  entry,
  signal,
  wasm,
  createSession,
  onChunk = () => {},
) {
  if (
    !Number.isSafeInteger(entry.bytes) ||
    entry.bytes < 8 ||
    !Array.isArray(entry.parts) ||
    entry.parts.some((p) => !Number.isSafeInteger(p.bytes) || p.bytes < 1) ||
    entry.parts.reduce((n, p) => n + p.bytes, 0) !== entry.bytes
  )
    throw new Error('Invalid model size manifest');
  const ptr = wasm._malloc(entry.bytes);
  if (!ptr) throw new Error('Model memory allocation failed');
  const direct = entry.format === 'ort';
  let handedToOrt = false;
  try {
    let total = 0;
    let sinceYield = 0;
    for (const part of entry.parts) {
      const response = await assets.fetch('https://assets.internal' + part.path, { signal });
      if (!response.ok || !response.body) throw new Error('Model asset is unavailable');
      const reader = response.body.getReader();
      let count = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          onChunk(value.length);
          if (count + value.length > part.bytes)
            throw new Error('Model asset exceeds manifest size');
          // Reacquire HEAPU8 after every read: memory growth invalidates old views.
          wasm.HEAPU8.set(value, ptr + total + count);
          count += value.length;
          sinceYield += value.length;
          if (sinceYield >= 1024 * 1024) {
            sinceYield = 0;
            // Model loading must also yield to cancellation and collection;
            // already-buffered asset reads may otherwise yield only microtasks.
            await new Promise((resolve) => setTimeout(resolve, 0));
            signal?.throwIfAborted();
          }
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
    // The pinned adapter retains direct ORT buffers; ONNX inputs retain the
    // upstream copy-and-free ownership contract, including on creation failure.
    if (direct && String.fromCharCode(...view.subarray(4, 8)) !== 'ORTM')
      throw new Error('Invalid ORT model signature');
    signal?.throwIfAborted();
    if (!direct) handedToOrt = true;
    const session = await createSession(view, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
      executionMode: 'sequential',
      enableCpuMemArena: false,
      enableMemPattern: false,
      ...(direct
        ? {
            extra: {
              session: {
                load_model_format: 'ORT',
                use_ort_model_bytes_directly: '1',
                use_ort_model_bytes_for_initializers: '1',
              },
            },
          }
        : {}),
    });
    handedToOrt = true;
    if (direct) {
      const release = session.release.bind(session);
      let releasing;
      session.release = () =>
        (releasing ??= release().then(() => {
          wasm._free(ptr);
        }));
    }
    return session;
  } finally {
    if (!handedToOrt) wasm._free(ptr);
  }
}
