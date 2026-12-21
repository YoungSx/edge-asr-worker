import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
if (!files.length) throw new Error('Stage the public source files before checking the repository.');
const knownSecrets = [];
try {
  knownSecrets.push((await readFile('private/api-key', 'utf8')).trim());
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const forbiddenPaths =
  /^(node_modules|\.venv|\.wrangler|models|build|private|research|test\/output)\/|^(\.env|\.dev\.vars(?!\.example$)|deployment\.json|wrangler\.local\.jsonc)/;
const forbiddenText = [
  ['local workspace path', /\/home\/[^\s"'<>]+\/(?:\.t3|\.codex)\//],
  ['personal deployment hostname', /https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/i],
  ['GitHub credential', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['private key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
];
const problems = [];
for (const file of files) {
  if (forbiddenPaths.test(file) || /\.(?:onnx|wasm|gguf|ggml|pt|bin)$/.test(file))
    problems.push(`${file}: private, generated, or large model/runtime artifact`);
  const info = await stat(file);
  if (info.size > 1024 * 1024) problems.push(`${file}: exceeds the 1 MiB source-file limit`);
  const bytes = await readFile(file);
  if (/\.(?:wav|f32)$/.test(file)) {
    if (!file.startsWith('test/fixtures/')) problems.push(`${file}: unreviewed binary fixture`);
    continue;
  }
  const source = bytes.toString('utf8');
  for (const [label, pattern] of forbiddenText)
    if (pattern.test(source)) problems.push(`${file}: ${label}`);
  if (knownSecrets.some((secret) => secret && source.includes(secret)))
    problems.push(`${file}: local API key`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else
  console.log(
    `Checked ${files.length} public source files; no private paths, credentials, or generated artifacts.`,
  );
