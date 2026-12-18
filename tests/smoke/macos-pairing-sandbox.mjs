import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { withCleanup } from './desktop-test-cleanup.mjs';
import { runNativeBuild } from './native-build-process.mjs';
import { waitForExit } from './windows-desktop-process.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const args = process.argv.slice(2);
if (
  process.platform !== 'darwin' ||
  (args.length && args.join(' ') !== '--release')
) {
  throw new Error(
    'Use node tests/smoke/macos-pairing-sandbox.mjs [--release] on macOS.',
  );
}

async function buildPairingHarness(work) {
  const outputPath = path.join(work, 'cargo.jsonl');
  const stdout = openSync(outputPath, 'w');
  try {
    await runNativeBuild(
      'cargo',
      [
        'test',
        '--locked',
        '-p',
        'browser-recall-desktop',
        '--features',
        'no-tray',
        '--test',
        'native_pairing_approval',
        '--no-run',
        '--message-format=json-render-diagnostics',
        ...args,
      ],
      { cwd: root, stdout, timeoutMs: 15 * 60_000 },
    );
  } finally {
    closeSync(stdout);
  }
  const artifact = readFileSync(outputPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .find(
      (entry) =>
        entry.reason === 'compiler-artifact' &&
        entry.target.name === 'native_pairing_approval' &&
        entry.executable,
    );
  if (!artifact) throw new Error('Native pairing test executable is missing.');
  return artifact.executable;
}

async function drivePairingHarness(executable, driver) {
  const child = spawn(executable, ['--permissions-only'], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: child.stdout });
  // The write callback below reports any broken pipe.
  child.stdin.on('error', () => {});
  await withCleanup(async () => {
    await Promise.all([
      (async () => {
        for await (const line of lines) {
          const prefix = 'PAIRING_INPUT ';
          if (!line.startsWith(prefix)) {
            console.log(line);
            continue;
          }
          const { extensionId, action } = JSON.parse(line.slice(prefix.length));
          console.log(`Native pairing input: ${action}`);
          execFileSync(driver, [String(child.pid), extensionId, action], {
            stdio: 'inherit',
            timeout: 5_000,
          });
          await new Promise((resolve, reject) => {
            child.stdin.write('ok\n', (error) =>
              error ? reject(error) : resolve(),
            );
          });
        }
      })(),
      waitForExit(child, 30_000).then(({ code, signal }) => {
        assert.equal(
          code,
          0,
          `Sandboxed native pairing test failed: ${signal || code}`,
        );
      }),
    ]);
  }, [
    () => lines.close(),
    async () => {
      child.stdin.end();
      if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        return;
      try {
        await waitForExit(child, 2_000);
      } catch {
        child.kill('SIGKILL');
        await waitForExit(child, 5_000);
      }
    },
  ]);
}

const work = mkdtempSync(
  path.join(tmpdir(), 'browser-recall-pairing-sandbox-'),
);
await withCleanup(async () => {
  const artifact = await buildPairingHarness(work);
  const bundle = path.join(work, 'Browser Recall Pairing Test.app');
  const macos = path.join(bundle, 'Contents', 'MacOS');
  const executable = path.join(macos, 'native_pairing_approval');
  mkdirSync(macos, { recursive: true });
  copyFileSync(artifact, executable);
  writeFileSync(
    path.join(bundle, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.browser-recall.pairing-test</string>
  <key>CFBundleExecutable</key><string>native_pairing_approval</string>
  <key>CFBundleName</key><string>Browser Recall Pairing Test</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>`,
  );
  execFileSync(
    'codesign',
    [
      '--force',
      '--sign',
      '-',
      '--entitlements',
      path.join(root, 'scripts', 'app-store.entitlements'),
      bundle,
    ],
    { stdio: 'inherit', timeout: 30_000 },
  );
  const driver = path.join(work, 'pairing-input');
  execFileSync(
    '/usr/bin/xcrun',
    [
      'swiftc',
      path.join(import.meta.dirname, 'macos-pairing-input.swift'),
      '-o',
      driver,
    ],
    { stdio: 'inherit', timeout: 60_000 },
  );
  await drivePairingHarness(executable, driver);
}, [() => rmSync(work, { recursive: true, force: true })]);
