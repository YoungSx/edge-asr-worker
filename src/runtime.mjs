// The adapter intentionally pins ORT's internal module ABI to version 1.23.2.
import * as ort from '../node_modules/onnxruntime-web/lib/index.ts';
import { initializeWebAssemblyAndOrtRuntime } from '../node_modules/onnxruntime-web/lib/wasm/proxy-wrapper.ts';
import { getInstance } from '../node_modules/onnxruntime-web/lib/wasm/wasm-factory.ts';

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.simd = true;
ort.env.logLevel = 'warning';

export { ort };
export const initializeRuntime = initializeWebAssemblyAndOrtRuntime;
export const getRuntime = getInstance;
export const wasmMemoryBytes = () => getInstance().HEAPU8.buffer.byteLength;
