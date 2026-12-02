import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

const testDirectory = 'tests';
const timeoutMs = Math.max(10_000, Number(process.env.TEST_FILE_TIMEOUT_MS ?? 90_000));
const entries = await readdir(testDirectory, { withFileTypes: true });
const files = entries
  .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts'))
  .map(entry => join(testDirectory, entry.name))
  .sort();

if (files.length === 0) {
  throw new Error('No *.test.ts files were found in tests/.');
}

function signalProcessTree(child, signal) {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall through to the direct child when the process group is already gone.
    }
  }
  child.kill(signal);
}

function runFile(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--test', '--test-concurrency=1', file],
      { stdio: 'inherit', detached: process.platform !== 'win32' }
    );
    let timedOut = false;
    let killTimer;

    const timeout = setTimeout(() => {
      timedOut = true;
      console.error(`\n[test-batches] TIMEOUT after ${timeoutMs} ms: ${file}`);
      signalProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => signalProcessTree(child, 'SIGKILL'), 2_000);
    }, timeoutMs);

    child.once('error', error => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      reject(error);
    });

    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      resolve({ code: code ?? 1, signal, timedOut });
    });
  });
}

console.log(`[test-batches] Running ${files.length} test files sequentially; per-file timeout: ${timeoutMs} ms.`);

for (let index = 0; index < files.length; index++) {
  const file = files[index];
  console.log(`\n[test-batches] [${index + 1}/${files.length}] ${file}`);
  const result = await runFile(file);

  if (result.timedOut || result.code !== 0) {
    console.error(`[test-batches] FAILED: ${file} (exit=${result.code}, signal=${result.signal ?? 'none'})`);
    process.exitCode = 1;
    break;
  }
}

if (process.exitCode !== 1) {
  console.log(`\n[test-batches] All ${files.length} test files passed.`);
}
