import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import manifest from '../config/model.json' with { type: 'json' };

const root = process.cwd();
const source = path.join(root, 'research/upstream');
const assets = path.join(root, 'models');

async function matches(file, entry) {
  try {
    let size = 0;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) {
      size += chunk.length;
      hash.update(chunk);
    }
    return size === entry.bytes && hash.digest('hex') === entry.sha256;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function download(filename, entry) {
  const destination = path.join(source, filename);
  if (await matches(destination, entry)) return destination;
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = destination + '.download';
  try {
    const response = await fetch(
      `https://huggingface.co/${manifest.id}/resolve/${manifest.revision}/${filename}`,
      { signal: AbortSignal.timeout(60000) },
    );
    if (!response.ok || !response.body)
      throw new Error(`Model download failed: ${filename} (HTTP ${response.status})`);
    const hash = createHash('sha256');
    let size = 0;
    const verifier = new Transform({
      transform(chunk, encoding, callback) {
        size += chunk.length;
        if (size > entry.bytes)
          return callback(new Error(`Model exceeds pinned size: ${filename}`));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), verifier, createWriteStream(temporary));
    if (size !== entry.bytes || hash.digest('hex') !== entry.sha256)
      throw new Error(`Model does not match pinned SHA256: ${filename}`);
    await rename(temporary, destination);
    return destination;
  } finally {
    await rm(temporary, { force: true });
  }
}

await mkdir(assets, { recursive: true });
for (const model of Object.values(manifest.models)) {
  const file = await download(model.filename, model);
  let start = 0;
  for (const part of model.parts) {
    const destination = path.join(assets, part.path.slice(1));
    if (!(await matches(destination, part))) {
      const temporary = destination + '.download';
      try {
        await pipeline(
          createReadStream(file, { start, end: start + part.bytes - 1 }),
          createWriteStream(temporary),
        );
        if (!(await matches(temporary, part)))
          throw new Error(`Model part does not match manifest: ${part.path}`);
        await rename(temporary, destination);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    start += part.bytes;
  }
  if (start !== model.bytes) throw new Error('Invalid pinned model part sizes');
}
for (const [filename, entry] of Object.entries(manifest.files)) {
  const file = await download(filename, entry);
  if (filename === 'tokens.txt') {
    await pipeline(createReadStream(file), createWriteStream(path.join(assets, filename)));
  }
}
await writeFile(path.join(assets, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  `Prepared ${manifest.id} at ${manifest.revision}; all files verified against pinned SHA256.`,
);
