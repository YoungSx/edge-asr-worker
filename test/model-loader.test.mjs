import test from 'node:test';
import assert from 'node:assert/strict';
import { loadModelSession } from '../src/model-loader.mjs';

function fixture({ format = 'ort', fail = false, truncated = false, excess = false } = {}) {
  const bytes = Uint8Array.of(0, 0, 0, 0, 79, 82, 84, 77, 1, 2, 3, 4);
  const frees = [];
  let released = 0;
  let options;
  const wasm = { HEAPU8: new Uint8Array(1024), _malloc: () => 16, _free: (p) => frees.push(p) };
  const entry = { format, bytes: bytes.length, parts: [{ path: '/test', bytes: bytes.length }] };
  const assets = {
    fetch: async () =>
      new Response(excess ? new Uint8Array(13) : truncated ? bytes.subarray(0, 10) : bytes),
  };
  const create = async (view, value) => {
    options = value;
    if (format !== 'ort') wasm._free(view.byteOffset); // pinned upstream contract
    if (fail) throw new Error('Creation failure');
    return {
      run: async () => [...wasm.HEAPU8.slice(16, 28)],
      release: async () => {
        released++;
      },
    };
  };
  return {
    wasm,
    entry,
    assets,
    create,
    frees,
    get released() {
      return released;
    },
    get options() {
      return options;
    },
  };
}
test('direct ORT model survives creation and is freed once after concurrent release', async () => {
  const f = fixture();
  const session = await loadModelSession(f.assets, f.entry, undefined, f.wasm, f.create);
  assert.equal(f.options.extra.session.use_ort_model_bytes_for_initializers, '1');
  assert.equal(f.frees.length, 0);
  assert.equal((await session.run())[4], 79);
  await Promise.all([session.release(), session.release()]);
  await session.release();
  assert.equal(f.released, 1);
  assert.deepEqual(f.frees, [16]);
});
test('failed, truncated, oversized and cancelled direct loads release their allocation', async () => {
  for (const config of [{ fail: true }, { truncated: true }, { excess: true }]) {
    const f = fixture(config);
    await assert.rejects(loadModelSession(f.assets, f.entry, undefined, f.wasm, f.create));
    assert.deepEqual(f.frees, [16]);
  }
  const f = fixture();
  await assert.rejects(loadModelSession(f.assets, f.entry, AbortSignal.abort(), f.wasm, f.create));
  assert.deepEqual(f.frees, [16]);
});
test('ONNX source probes preserve upstream ownership on successful and failed creation', async () => {
  for (const fail of [false, true]) {
    const f = fixture({ format: 'onnx', fail });
    delete f.entry.format;
    if (fail)
      await assert.rejects(loadModelSession(f.assets, f.entry, undefined, f.wasm, f.create));
    else await (await loadModelSession(f.assets, f.entry, undefined, f.wasm, f.create)).release();
    assert.deepEqual(f.frees, [16]);
  }
});
test('manifest bounds are checked before allocating or writing model bytes', async () => {
  const f = fixture();
  f.entry.bytes = 8;
  await assert.rejects(
    loadModelSession(f.assets, f.entry, undefined, f.wasm, f.create),
    /manifest/,
  );
  assert.deepEqual(f.frees, []);
});
