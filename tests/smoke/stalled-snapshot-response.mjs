import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { withCleanup } from './desktop-test-cleanup.mjs';
import { waitForExit } from './windows-desktop-process.mjs';

export async function withStalledSnapshotResponse(
  executable,
  { port, token, collection },
  installUpdate,
) {
  const connector = spawn(executable, [String(port), token, collection], {
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  await withCleanup(async () => {
    await once(connector, 'spawn');
    const output = createInterface({ input: connector.stdout });
    try {
      const lines = on(output, 'line', {
        signal: AbortSignal.timeout(15000),
        close: ['close'],
      });
      const { value } = await lines.next();
      assert.equal(
        value?.[0],
        'snapshot response started',
        'The daemon starts the snapshot reply before installation',
      );
    } finally {
      output.close();
    }

    await installUpdate();

    const flushed = finished(connector.stdin);
    const exited = waitForExit(connector, 5000);
    connector.stdin.end('r');
    const [, { code, signal }] = await Promise.all([flushed, exited]);
    assert.equal(code, 0, `Snapshot connector failed: ${signal || code}`);
  }, [
    async () => {
      if (
        connector.pid &&
        connector.exitCode === null &&
        connector.signalCode === null
      ) {
        connector.kill('SIGKILL');
        await waitForExit(connector, 5000);
      }
    },
  ]);
}
