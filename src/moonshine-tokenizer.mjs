// Flat/headered BinTokenizer format from the pinned Moonshine runtime.
export function parseMoonshineTokenizer(bytes, vocabularySize) {
  let at = 0,
    count = vocabularySize;
  if (bytes.length >= 16 && bytes[0] === 255 && bytes[1] === 255) {
    if (
      new TextDecoder().decode(bytes.subarray(2, 6)) !== 'BTOK' ||
      bytes[6] !== 1 ||
      bytes[7] !== 1
    )
      throw new Error('Unsupported Moonshine tokenizer format');
    count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
    at = 16;
  }
  if (!Number.isSafeInteger(count) || count !== vocabularySize)
    throw new Error('Moonshine tokenizer vocabulary differs from model');
  const tokens = [];
  while (at < bytes.length && tokens.length < count) {
    let length = bytes[at++];
    if (length >= 128) {
      if (at >= bytes.length) throw new Error('Truncated Moonshine token length');
      length = bytes[at++] * 128 + length - 128;
    }
    if (at + length > bytes.length) throw new Error('Truncated Moonshine token');
    tokens.push(bytes.slice(at, at + length));
    at += length;
  }
  if (at !== bytes.length || tokens.length !== count)
    throw new Error('Moonshine tokenizer size differs from model');
  return tokens;
}

export function decodeMoonshineTokens(tokens, ids, final = false) {
  const length = ids.reduce((n, id) => n + tokens[id].length, 0);
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const id of ids) {
    bytes.set(tokens[id], at);
    at += tokens[id].length;
  }
  return new TextDecoder().decode(bytes, { stream: !final }).replaceAll('▁', ' ').trim();
}
