import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, test } from 'vitest';

const selector = path.resolve(
  import.meta.dirname,
  '../../scripts/select-platform-checks.mjs',
);

test('push and manual CI validate both Mac architectures while pull requests validate Apple Silicon', () => {
  const workflow = readFileSync(
    new URL(
      '../../.github/workflows/desktop-release-validation.yml',
      import.meta.url,
    ),
    'utf8',
  );
  // This matrix expression uses only comparisons, logical operators and fromJSON.
  const expression = workflow.match(/^ +arch: \$\{\{ (.+) \}\}$/m)?.[1];
  expect(expression).toBeDefined();
  const architectures = (event) =>
    runInNewContext(
      expression,
      {
        github: { event_name: event },
        fromJSON: JSON.parse,
      },
      { timeout: 1000 },
    );
  expect(architectures('push')).toEqual(['arm64', 'x64']);
  expect(architectures('workflow_dispatch')).toEqual(['arm64', 'x64']);
  expect(architectures('pull_request')).toEqual(['arm64']);
});

function repository() {
  const work = mkdtempSync(
    path.join(tmpdir(), 'browser-recall-platform-checks-'),
  );
  const root = path.join(work, 'repo');
  mkdirSync(root);
  const git = (...args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('config', 'user.name', 'Platform check fixture');
  git('config', 'user.email', 'platform-check@example.invalid');
  const write = (file, text = 'fixture\n') => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  };
  const commit = () => {
    git('add', '-A');
    git('commit', '--quiet', '-m', 'Change fixture inputs');
    return git('rev-parse', 'HEAD');
  };
  write('README.md');
  const base = commit();
  const run = (eventName, event) => {
    const eventFile = path.join(work, 'event.json');
    const output = path.join(work, 'output');
    writeFileSync(eventFile, JSON.stringify(event));
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [selector], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: eventName,
        GITHUB_EVENT_PATH: eventFile,
        GITHUB_OUTPUT: output,
      },
      encoding: 'utf8',
      timeout: 10000,
    });
    return { ...result, output: readFileSync(output, 'utf8') };
  };
  const pullRequest = (baseSha, headSha) =>
    run('pull_request', {
      pull_request: { base: { sha: baseSha }, head: { sha: headSha } },
    });
  return { work, root, git, write, commit, base, run, pullRequest };
}

test('pull request selection covers dependency changes, deletions and renamed source paths', () => {
  const repo = repository();
  try {
    let before = repo.base;
    for (const [file, windows, macos] of [
      ['website/index.html', false, false],
      ['crates/daemon/src/runtime.rs', false, false],
      ['apps/extension/popup.html', true, false],
      ['scripts/documentation-tauri.conf.json', false, true],
      ['tests/fixtures/extension-rendering.mjs', true, false],
      ['apps/desktop/src-tauri/src/main.rs', false, true],
      ['package-lock.json', true, true],
      ['.github/workflows/desktop-release-validation.yml', true, true],
    ]) {
      repo.write(file);
      const after = repo.commit();
      const result = repo.pullRequest(before, after);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout), file).toMatchObject({
        windows_extension: windows,
        macos_documentation: macos,
      });
      expect(result.output).toBe(
        `windows_extension=${windows}\nmacos_documentation=${macos}\n`,
      );
      before = after;
    }
    rmSync(path.join(repo.root, 'apps/extension/popup.html'));
    let after = repo.commit();
    expect(JSON.parse(repo.pullRequest(before, after).stdout)).toMatchObject({
      windows_extension: true,
      macos_documentation: false,
    });
    before = after;
    renameSync(
      path.join(repo.root, 'scripts/documentation-tauri.conf.json'),
      path.join(repo.root, 'archived-config.json'),
    );
    after = repo.commit();
    expect(JSON.parse(repo.pullRequest(before, after).stdout)).toMatchObject({
      windows_extension: false,
      macos_documentation: true,
    });
    expect(JSON.parse(repo.pullRequest(repo.base, after).stdout)).toMatchObject(
      { windows_extension: true, macos_documentation: true },
    );
  } finally {
    rmSync(repo.work, { recursive: true, force: true });
  }
});

test('pull request selection includes every branch commit and excludes changes made only on the base branch', () => {
  const repo = repository();
  try {
    repo.git('checkout', '--quiet', '-b', 'feature');
    repo.write('apps/extension/popup.html');
    repo.commit();
    repo.write('README.md', 'Unrelated follow-up\n');
    const head = repo.commit();
    repo.git('checkout', '--quiet', '-b', 'base-update', repo.base);
    repo.write('apps/desktop/src-tauri/tauri.conf.json');
    const base = repo.commit();
    repo.git('checkout', '--quiet', 'feature');
    const result = repo.pullRequest(base, head);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      windows_extension: true,
      macos_documentation: false,
    });
  } finally {
    rmSync(repo.work, { recursive: true, force: true });
  }
});

test('pushes and manual validation run both checks and malformed events fail instead of skipping', () => {
  const repo = repository();
  try {
    repo.write('README.md', 'Documentation only');
    const after = repo.commit();
    for (const [eventName, event] of [
      ['push', { before: repo.base, after }],
      ['workflow_dispatch', {}],
      ['push', { before: '0'.repeat(40), after: repo.base }],
      ['push', { before: '1'.repeat(40), after: repo.base }],
    ]) {
      const result = repo.run(eventName, event);
      expect(result.status, result.stderr).toBe(0);
      expect(result.output).toBe(
        'windows_extension=true\nmacos_documentation=true\n',
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        windows_extension: true,
        macos_documentation: true,
      });
    }
    for (const [eventName, event] of [
      ['push', { after: repo.base }],
      ['pull_request', { pull_request: { base: { sha: repo.base } } }],
      ['schedule', {}],
    ]) {
      const result = repo.run(eventName, event);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /Missing or invalid|Unsupported GitHub event/,
      );
      expect(result.output).toBe('');
    }
  } finally {
    rmSync(repo.work, { recursive: true, force: true });
  }
});
