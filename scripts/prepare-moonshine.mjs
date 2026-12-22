import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import manifest from '../config/moonshine.json' with { type: 'json' };

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export async function prepareMoonshine(assets, retained) {
  const models = {};
  for (const source of manifest.models) {
    const directory = `research/moonshine/${source.id}`;
    await mkdir(directory, { recursive: true });
    const model = {
      id: source.id,
      family: 'moonshine',
      language: source.language,
      upstream: source.upstream,
      revision: source.revision,
      catalogRevision: manifest.catalogRevision,
      models: {},
    };
    for (const entry of source.files) {
      const cache = directory + '/' + entry.filename;
      let bytes;
      try {
        bytes = await readFile(cache);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (bytes?.length !== entry.bytes || hash(bytes) !== entry.sha256) {
        const response = await fetch(entry.url, { signal: AbortSignal.timeout(60000) });
        if (!response.ok || !response.body)
          throw new Error(`Moonshine download failed: ${entry.filename} (${response.status})`);
        // Preparation runs on the host; each file is bounded by its pinned length.
        const chunks = [];
        let length = 0;
        for await (const chunk of response.body) {
          length += chunk.length;
          if (length > entry.bytes) throw new Error('Moonshine asset exceeds pinned size');
          chunks.push(chunk);
        }
        bytes = Buffer.concat(chunks);
        if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256)
          throw new Error('Moonshine asset differs from pinned SHA256');
        await writeFile(cache, bytes);
      }
      if (entry.filename.endsWith('.ort')) {
        const role = entry.filename.replace('.ort', '').replace('.', '-');
        const runtime = { format: 'ort', bytes: bytes.length, sha256: entry.sha256, parts: [] };
        for (let at = 0; at < bytes.length; at += 16 * 1024 * 1024) {
          const part = bytes.subarray(at, at + 16 * 1024 * 1024);
          const name = `${source.id}-${role}.part${runtime.parts.length}`;
          retained.add(name);
          await writeFile(assets + '/' + name, part);
          runtime.parts.push({ path: '/' + name, bytes: part.length, sha256: hash(part) });
        }
        model.models[role] = runtime;
      } else {
        const name = `${source.id}-${entry.filename}`;
        retained.add(name);
        await writeFile(assets + '/' + name, bytes);
        model[entry.filename === 'tokenizer.bin' ? 'tokenizer' : 'config'] = {
          path: '/' + name,
          bytes: bytes.length,
          sha256: entry.sha256,
        };
      }
    }
    models[source.id] = model;
  }
  retained.add('moonshine-manifest.json');
  await writeFile(assets + '/moonshine-manifest.json', JSON.stringify(models, null, 2) + '\n');
  console.log('Prepared pinned Moonshine Chinese and English streaming assets.');
  return models;
}
