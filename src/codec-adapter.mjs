import { ApiError } from './errors.mjs';
export function createAudioDecoder(compiled) {
  let instance;
  return (bytes, maxSamples) => {
    instance ??= new WebAssembly.Instance(compiled, {});
    const wasm = instance.exports;
    let ptr;
    try {
      ptr = wasm.alloc(bytes.length);
      new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
      const length = wasm.decode(ptr, bytes.length, maxSamples);
      if (length <= 0)
        throw new ApiError(
          400,
          length === -2
            ? 'Audio may not exceed 60 seconds.'
            : 'Unsupported or damaged audio (WAV, FLAC, MP3, AAC/M4A, OGG or WebM required).',
          length === -2 ? 'audio_too_long' : 'invalid_audio',
          'file',
        );
      const samples = new Float32Array(wasm.memory.buffer, wasm.output_ptr(), length).slice();
      if (samples.some((x) => !Number.isFinite(x)))
        throw new ApiError(400, 'Invalid audio samples.', 'invalid_audio', 'file');
      return { samples, codecBytes: wasm.memory.buffer.byteLength };
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        instance = undefined;
        throw new ApiError(
          400,
          'Audio decoder exceeded its resource bounds.',
          'invalid_audio',
          'file',
        );
      }
      throw error;
    } finally {
      if (instance) {
        wasm.clear();
        if (ptr !== undefined) wasm.free(ptr, bytes.length);
      }
      // Linear memory cannot shrink. Keep compiled code, but allow the decoded
      // file's heap to be collected before a later realtime session starts.
      instance = undefined;
    }
  };
}
