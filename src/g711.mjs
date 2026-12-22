// ITU-T G.711, one unsigned encoded octet per 8 kHz mono sample.
export function decodeG711(bytes, type) {
  const samples = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    let value;
    if (type === 'audio/pcmu') {
      const u = ~bytes[i] & 255;
      value = (((u & 15) << 3) + 132) << ((u >> 4) & 7);
      value = u & 128 ? 132 - value : value - 132;
    } else if (type === 'audio/pcma') {
      const a = bytes[i] ^ 85;
      const segment = (a >> 4) & 7;
      value = (a & 15) << 4;
      value += segment ? 264 : 8;
      if (segment > 1) value <<= segment - 1;
      if (!(a & 128)) value = -value;
    } else throw new Error('Unsupported G.711 encoding.');
    samples[i] = value / 32768;
  }
  return samples;
}
