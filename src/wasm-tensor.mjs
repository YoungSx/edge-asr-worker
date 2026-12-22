import { ort, getRuntime } from './runtime.mjs';

// Caller-owned CPU tensors backed by the pinned ORT heap. The build adapter
// borrows these views; ORT never frees this allocation. Recreate views after
// every await because the heap can grow while a session runs.
export class WasmFloatBuffer {
  constructor(elements) {
    if (!Number.isSafeInteger(elements) || elements < 1)
      throw new Error('Invalid WASM tensor capacity');
    this.elements = elements;
    this.ptr = getRuntime()._malloc(elements * 4);
    if (!this.ptr) throw new Error('WASM tensor allocation failed');
    this.view().fill(0);
  }
  view(elements = this.elements, offset = 0) {
    if (
      !this.ptr ||
      !Number.isSafeInteger(elements) ||
      !Number.isSafeInteger(offset) ||
      elements < 0 ||
      offset < 0 ||
      offset + elements > this.elements
    )
      throw new Error('WASM tensor exceeds its owned buffer');
    const view = new Float32Array(getRuntime().HEAPU8.buffer, this.ptr + offset * 4, elements);
    // Shared WASM growth creates a new buffer identity while older views still
    // address the same memory. Preserve explicit ownership across that growth.
    Object.defineProperty(view, '__edgeAsrWasmPointer', { value: view.byteOffset });
    return view;
  }
  tensor(dims) {
    return new ort.Tensor('float32', this.view(dims.reduce((n, d) => n * d, 1)), dims);
  }
  release() {
    if (!this.ptr) return;
    getRuntime()._free(this.ptr);
    this.ptr = 0;
  }
}
