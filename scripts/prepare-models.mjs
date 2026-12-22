import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import manifest from '../config/model.json' with { type: 'json' };
import { prepareMoonshine } from './prepare-moonshine.mjs';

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
  await download(model.filename, model);
}
for (const [filename, entry] of Object.entries(manifest.files)) {
  const file = await download(filename, entry);
  if (filename === 'tokens.txt') {
    await pipeline(createReadStream(file), createWriteStream(path.join(assets, filename)));
  }
}
execFileSync(process.env.ASR_MODEL_PYTHON ?? 'python3', ['scripts/optimize-models.py'], {
  stdio: 'inherit',
});
const derived = JSON.parse(await readFile('research/optimized-models/manifest.json', 'utf8'));
const runtime = {
  id: manifest.id,
  revision: manifest.revision,
  recipe: derived.recipe,
  models: {},
};
const retained = new Set(['tokens.txt', 'manifest.json', 'runtime-manifest.json']);
for (const [role, model] of Object.entries(derived.models)) {
  const file = path.join(root, 'research/optimized-models', model.filename);
  if (!(await matches(file, model)))
    throw new Error('Derived model failed its recorded hash: ' + role);
  const entry = { ...model, parts: [] };
  for (let at = 0; at < model.bytes; at += 16 * 1024 * 1024) {
    const end = Math.min(model.bytes, at + 16 * 1024 * 1024);
    const name = `${role}-ort.part${entry.parts.length}`;
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file, { start: at, end: end - 1 }))
      hash.update(chunk);
    entry.parts.push({ path: '/' + name, bytes: end - at, sha256: hash.digest('hex') });
    retained.add(name);
  }
  let start = 0;
  for (const part of entry.parts) {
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
  if (start !== model.bytes) throw new Error('Invalid derived model part sizes');
  runtime.models[role] = entry;
}
// models/ is generated exclusively by this script. Do not deploy stale ONNX parts.
await prepareMoonshine(assets, retained);
for (const name of await readdir(assets))
  if (!retained.has(name)) await rm(path.join(assets, name), { recursive: true, force: true });
await writeFile(
  path.join(assets, 'runtime-manifest.json'),
  JSON.stringify(runtime, null, 2) + '\n',
);
await writeFile(path.join(assets, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(
  `Prepared ${manifest.id} at ${manifest.revision}; all files verified against pinned SHA256.`,
);
