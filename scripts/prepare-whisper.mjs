import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import source from '../config/whisper.json' with { type: 'json' };

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readManifest = async () =>
  JSON.parse(await readFile('research/whisper-optimized/manifest.json', 'utf8'));

const assets = 'research/whisper-assets';
await mkdir(assets, { recursive: true });
async function prepareWhisper() {
  const python = process.env.ASR_MODEL_PYTHON ?? 'python3';
  execFileSync(python, ['scripts/prepare-whisper.py'], { stdio: 'inherit' });
  const prepared = await readManifest();
  if (
    prepared.id !== source.id ||
    prepared.language !== source.language ||
    prepared.source.repository !== source.source.repository ||
    prepared.source.revision !== source.source.revision ||
    prepared.recipe.onnx !== '1.20.1' ||
    prepared.recipe.onnxruntime !== '1.23.2' ||
    prepared.recipe.numpy !== '2.5.5'
  )
    throw new Error('Whisper conversion metadata differs from pinned source');
  for (const [name, expected] of Object.entries(source.source.files)) {
    const actual = prepared.sourceFiles[name];
    if (
      actual?.bytes !== expected.bytes ||
      actual?.sha256 !== expected.sha256 ||
      expected.bytes < 1 ||
      expected.bytes > 64 * 1024 * 1024
    )
      throw new Error(`Whisper source model differs from pin: ${name}`);
  }
  const runtime = {
    id: prepared.id,
    language: prepared.language,
    revision: prepared.source.revision,
    family: 'whisper',
    sourceFiles: prepared.sourceFiles,
    recipe: prepared.recipe,
    generation: prepared.generation,
    encoder: prepared.encoder,
    decoder: prepared.decoder,
    projection: prepared.projection,
    tokens: prepared.tokens,
  };
  for (const role of ['encoder', 'decoder', 'projection']) {
    const entry = runtime[role];
    if (!entry.parts?.length || entry.parts.reduce((n, part) => n + part.bytes, 0) !== entry.bytes)
      throw new Error(`Invalid Whisper ${role} asset manifest`);
    for (const [index, part] of entry.parts.entries()) {
      const name = `whisper-${role}.part${index}`;
      if (part.path !== '/' + name || part.bytes < 1 || part.bytes > 16 * 1024 * 1024)
        throw new Error('Invalid Whisper static asset manifest');
      const bytes = await readFile(path.join('research/whisper-optimized', name));
      if (bytes.length !== part.bytes || digest(bytes) !== part.sha256)
        throw new Error(`Whisper derived model differs from manifest: ${name}`);
      await replaceFile(name, bytes);
    }
  }
  const tokens = Buffer.from(JSON.stringify(runtime.tokens));
  runtime.tokens = { path: '/whisper-tokens.json', bytes: tokens.length, sha256: digest(tokens) };
  await replaceFile('whisper-tokens.json', tokens);
  const manifest = Buffer.from(JSON.stringify(runtime, null, 2) + '\n');
  await replaceFile('whisper-manifest.json', manifest);
}

async function replaceFile(name, bytes) {
  const destination = path.join(assets, name);
  const temporary = destination + '.download';
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

await prepareWhisper();
