#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  rmSync,
  rmdirSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyMacosAppBundle } from './verify-macos-app-bundle.mjs';

function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit', timeout: 120_000 });
}

const [packageBase, option, ...extra] = process.argv.slice(2);
if (
  !packageBase ||
  (option && option !== '--require-notarization') ||
  extra.length
)
  throw new Error(
    'Usage: node scripts/verify-macos-release.mjs <package-base> [--require-notarization]',
  );
if (process.platform !== 'darwin')
  throw new Error('macOS package verification requires macOS');

const requireNotarization = option === '--require-notarization';
const diskImage = path.resolve(packageBase + '.dmg');
const archive = path.resolve(packageBase + '.app.tar.gz');
const work = mkdtempSync(path.join(tmpdir(), 'browser-recall-verify-macos-'));
const extracted = path.join(work, 'update');
const mountedAt = path.join(work, 'disk-image');
let attachAttempted = false;
let verificationError;
try {
  if (requireNotarization) {
    run('/usr/bin/codesign', ['--verify', '--strict', diskImage]);
    run('/usr/bin/xcrun', ['stapler', 'validate', diskImage]);
  }

  mkdirSync(extracted);
  run('/usr/bin/tar', ['-xzf', archive, '-C', extracted]);
  const updateApp = path.join(extracted, 'Browser Recall.app');
  verifyMacosAppBundle(updateApp);
  if (requireNotarization)
    run('/usr/bin/xcrun', ['stapler', 'validate', updateApp]);

  mkdirSync(mountedAt);
  attachAttempted = true;
  run('/usr/bin/hdiutil', [
    'attach',
    '-readonly',
    '-nobrowse',
    '-noautoopen',
    '-mountpoint',
    mountedAt,
    diskImage,
  ]);
  const diskImageApp = path.join(mountedAt, 'Browser Recall.app');
  verifyMacosAppBundle(diskImageApp);
  if (requireNotarization)
    run('/usr/bin/xcrun', ['stapler', 'validate', diskImageApp]);
  if (readlinkSync(path.join(mountedAt, 'Applications')) !== '/Applications')
    throw new Error('The disk image must link to /Applications');
} catch (error) {
  verificationError = error;
  throw error;
} finally {
  const cleanupErrors = [];
  const clean = (action) => {
    try {
      action();
    } catch (error) {
      cleanupErrors.push(error);
    }
  };

  let keepMountPoint = attachAttempted;
  if (attachAttempted) {
    clean(() => {
      // A failed attach can leave the image mounted. Check the device before cleanup.
      if (statSync(mountedAt).dev !== statSync(work).dev)
        run('/usr/bin/hdiutil', ['detach', mountedAt]);
      keepMountPoint = false;
    });
  }
  clean(() => rmSync(extracted, { recursive: true, force: true }));
  if (!keepMountPoint) {
    if (existsSync(mountedAt)) clean(() => rmdirSync(mountedAt));
    clean(() => rmdirSync(work));
  }

  if (cleanupErrors.length && !verificationError)
    throw new AggregateError(
      cleanupErrors,
      'macOS package verification cleanup failed',
    );
  for (const error of cleanupErrors) {
    console.error(
      'macOS package verification cleanup also failed:',
      error.message,
    );
  }
}

console.log('Verified macOS disk image and update archive:', packageBase);
