#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateProductVersion } from './lib/product-version.mjs';

export function updateHomebrewCask({ cask, checksums, version }) {
  validateProductVersion(version);
  const checksum = (arch) => {
    const filename = `browser-recall-v${version}-macos-${arch}.dmg`;
    const hashes = checksums
      .split('\n')
      .map((line) => line.match(/^([a-f\d]{64}) [ *](.+)$/))
      .filter((match) => match?.[2] === filename)
      .map((match) => match[1]);
    if (hashes.length !== 1)
      throw new Error(`SHA256SUMS must list ${filename} exactly once`);
    return hashes[0];
  };
  const replace = (source, pattern, replacement, description) => {
    if (!pattern.test(source))
      throw new Error(`The Homebrew cask has no ${description}`);
    return source.replace(pattern, replacement);
  };
  const arm = checksum('arm64');
  const intel = checksum('x64');
  const withVersion = replace(
    cask,
    /^(  version )"[^"]*"$/m,
    `$1"${version}"`,
    'version line',
  );
  return replace(
    withVersion,
    /^(  sha256 arm: +)"[^"]*"(,\n +intel: )"[^"]*"$/m,
    `$1"${arm}"$2"${intel}"`,
    'arm and intel sha256 lines',
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [caskPath, checksumsPath, version] = process.argv.slice(2);
  if (!caskPath || !checksumsPath || !version)
    throw new Error(
      'Usage: update-homebrew-cask.mjs <cask.rb> <SHA256SUMS> <version>',
    );
  writeFileSync(
    caskPath,
    updateHomebrewCask({
      cask: readFileSync(caskPath, 'utf8'),
      checksums: readFileSync(checksumsPath, 'utf8'),
      version,
    }),
  );
}
