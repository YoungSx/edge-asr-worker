import { execFileSync } from 'node:child_process';
execFileSync('python3', ['scripts/prepare-benchmark.py'], { stdio: 'inherit' });
