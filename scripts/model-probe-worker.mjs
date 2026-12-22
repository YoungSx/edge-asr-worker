// Host-only feasibility harness. This entrypoint is never deployed.
import { DurableObject } from 'cloudflare:workers';
import { getEngine, transcribe } from '../src/engine.mjs';
import { loadSession } from '../src/model-assets.mjs';
import { initializeRuntime, wasmMemoryBytes, ort } from '../src/runtime.mjs';
import { decodeAudio } from '../src/codecs.mjs';
import { decodeWav } from '../src/audio.mjs';

export class ModelProbe extends DurableObject {
  async fetch(request) {
    const { entries, base, run, exerciseCodec, speechInput } = await request.json();
    const sessions = [];
    let before = 0;
    try {
      await initializeRuntime();
      if (base) {
        const engine = await getEngine(this.env);
        await transcribe(engine, new Float32Array(16000), undefined, {});
      }
      before = wasmMemoryBytes();
      const metadata = [];
      for (const entry of entries) {
        const session = await loadSession(this.env.ASSETS, entry, AbortSignal.timeout(30000));
        sessions.push(session);
        metadata.push({ inputs: session.inputMetadata, outputs: session.outputMetadata });
      }
      const decoded = exerciseCodec
        ? decodeAudio(
            new Uint8Array(
              await (
                await this.env.ASSETS.fetch('https://assets.internal/capacity.opus')
              ).arrayBuffer(),
            ),
            'capacity.opus',
          )
        : null;
      let ran = false;
      let outputSummary;
      if (run) {
        const session = sessions[0],
          feeds = {};
        for (const meta of session.inputMetadata) {
          const dims = run[meta.name];
          if (!dims) throw new Error('Missing input shape: ' + meta.name);
          const data =
            meta.type === 'int64'
              ? new BigInt64Array(dims.reduce((n, x) => n * x, 1))
              : new Float32Array(dims.reduce((n, x) => n * x, 1));
          if (speechInput && meta.type === 'float32') {
            const response = await this.env.ASSETS.fetch('https://assets.internal/test-speech.wav');
            const speech = decodeWav(new Uint8Array(await response.arrayBuffer()));
            data.set(speech.subarray(0, data.length));
          }
          feeds[meta.name] = new ort.Tensor(meta.type, data, dims);
        }
        const outputs = await session.run(feeds);
        outputSummary = Object.fromEntries(
          Object.entries(outputs).map(([name, t]) => [
            name,
            {
              dims: t.dims,
              top: Array.from(t.data, (value, index) => ({ index, value: Number(value) }))
                .sort((a, b) => b.value - a.value)
                .slice(0, 5),
            },
          ]),
        );
        for (const t of Object.values(outputs)) t.dispose();
        for (const t of Object.values(feeds)) t.dispose();
        ran = true;
      }
      return Response.json({
        loaded: true,
        before,
        wasmBytes: wasmMemoryBytes(),
        metadata,
        ran,
        outputSummary,
        codecBytes: decoded?.codecBytes ?? 0,
        decodedSamples: decoded?.samples.length ?? 0,
      });
    } catch (error) {
      return Response.json({
        loaded: false,
        before,
        wasmBytes: wasmMemoryBytes(),
        error: String(error).slice(0, 1200),
      });
    } finally {
      for (const session of sessions) await session.release();
    }
  }
}
export default {
  fetch(request, env) {
    return env.PROBE.getByName('probe').fetch(request);
  },
};
