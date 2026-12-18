import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { withCleanup } from './desktop-test-cleanup.mjs';
import { stopTestProcess, waitForExit } from './windows-desktop-process.mjs';

export async function runNativeBuild(
  command,
  args,
  { cwd, timeoutMs, stdout = 'inherit' },
) {
  const windows = process.platform === 'win32';
  const child = spawn(command, args, {
    cwd,
    stdio: ['ignore', stdout, 'inherit'],
    detached: !windows,
    windowsHide: true,
  });
  await withCleanup(async () => {
    const { code, signal } = await waitForExit(child, timeoutMs);
    assert.equal(code, 0, `${command} failed: ${signal || code}`);
  }, [
    async () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        return;
      try {
        if (windows) {
          await stopTestProcess(child);
          return;
        }
        // Cargo may be waiting for a compiler in the same owned process group.
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
        await waitForExit(child, 5000);
      } finally {
        child.unref();
      }
    },
  ]);
}
