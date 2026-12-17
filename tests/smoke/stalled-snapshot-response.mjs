import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { on, once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export async function stallSnapshotResponse(socket, transport, collection) {
  const slug = 'native-update-stalled-response';
  const ts = 1;
  const length = 16 * 1024 * 1024;
  const stem = `${slug}-${ts}`;
  const shard = createHash('sha256').update(stem).digest('hex').slice(0, 2);
  const directory = path.join(collection, 'objects', 'snapshots', shard);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, `${stem}.html`),
    Buffer.alloc(length, 'x'),
  );

  const bytesBeforeReply = transport.bytesRead;
  const headerSize = 10;
  const chunks = on(transport, 'data', {
    signal: AbortSignal.timeout(5000),
    close: ['close'],
  });
  let header = Buffer.alloc(0);
  try {
    socket.send(JSON.stringify({ type: 'get_snapshot_html', slug, ts }));
    for await (const [chunk] of chunks) {
      header = Buffer.concat([
        header,
        chunk.subarray(0, headerSize - header.length),
      ]);
      if (header.length === headerSize) {
        socket.pause();
        break;
      }
    }
  } finally {
    await chunks.return();
  }
  assert.equal(
    header.length,
    headerSize,
    'The daemon starts the snapshot reply before installation',
  );
  assert.equal(header[0], 0x81, 'The reply is a complete text frame');
  assert.equal(header[1], 127, 'The large reply uses an extended length');
  const expected = header.readBigUInt64BE(2);
  assert.ok(
    expected >= BigInt(length),
    'The reply contains the large snapshot',
  );

  // The receive buffers may fill, but leave the reply unread until relaunch.
  return async () => {
    if (socket.readyState !== socket.CLOSED) {
      const closed = once(socket, 'close', {
        signal: AbortSignal.timeout(5000),
      });
      socket.resume();
      await closed;
    }
    const received = BigInt(
      transport.bytesRead - bytesBeforeReply - headerSize,
    );
    assert.ok(
      received < expected,
      'The old daemon closed the socket mid-response',
    );
  };
}
