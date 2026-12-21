import WebSocket from 'ws';
export async function memoryProfile(mf) {
  const url = await mf.getInspectorURL();
  url.pathname = '/core:user:edge-asr-test';
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  let id = 0;
  const requests = new Map(),
    samples = [];
  socket.on('message', (bytes) => {
    const event = JSON.parse(bytes);
    if (event.id) {
      requests.get(event.id)?.(event);
      requests.delete(event.id);
    }
  });
  const call = (method) =>
    new Promise((resolve, reject) => {
      const current = ++id;
      const timeout = setTimeout(() => reject(new Error(`Inspector timeout: ${method}`)), 5000);
      requests.set(current, (event) => {
        clearTimeout(timeout);
        if (event.error) reject(new Error(event.error.message));
        else resolve(event.result);
      });
      socket.send(JSON.stringify({ id: current, method }));
    });
  let sampling = false;
  const sample = async () => {
    if (sampling) return;
    sampling = true;
    try {
      samples.push(await call('Runtime.getHeapUsage'));
    } finally {
      sampling = false;
    }
  };
  await sample();
  const interval = setInterval(() => sample().catch(() => {}), 20);
  return {
    async checkpoint() {
      await sample();
      return samples.at(-1);
    },
    async finish(sharedWasmBytes, compiledBytes) {
      clearInterval(interval);
      await sample();
      socket.close();
      const peak = samples.reduce(
        (best, s) => {
          const allocated = s.totalSize + s.embedderHeapUsedSize + s.backingStorageSize;
          return allocated > best.allocated ? { allocated, ...s } : best;
        },
        { allocated: 0 },
      );
      return {
        method:
          'CDP Runtime.getHeapUsage sampled every 20 ms; add observed shared WASM high-water and compiled artifact byte size',
        samples: samples.length,
        peak,
        sharedWasmBytes,
        compiledBytes,
        accountedMemoryBytes: peak.allocated + sharedWasmBytes + compiledBytes,
        limitations: [
          'Shared WASM is omitted by backingStorageSize and added separately.',
          'Compiled artifact size is a conservative accounting allowance, not native code allocation measurement.',
          'This is sampled local V8/resource accounting, not Cloudflare total-isolate peak telemetry.',
        ],
      };
    },
  };
}
