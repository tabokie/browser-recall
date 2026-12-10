import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';

const workflow = readFileSync(
  new URL('../../.github/workflows/release.yml', import.meta.url),
  'utf8',
);
const commit = 'a'.repeat(40);

function runPreflightStep(step, response) {
  const commands = workflow
    .split(`      - name: ${step}\n`)[1]
    ?.match(/        run: \|\n((?: {10}[^\n]*\n)+)/)?.[1];
  if (!commands) throw new Error(`Missing Release preflight step: ${step}`);

  const tools = mkdtempSync(path.join(tmpdir(), 'browser-recall-release-api-'));
  try {
    writeFileSync(
      path.join(tools, 'gh'),
      [
        '#!/bin/bash',
        '[[ " $* " == *" --paginate "* ]] || exit 64',
        'printf "%s\\n" "$GITHUB_API_FIXTURE"',
        'exit "$GITHUB_API_STATUS"',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', commands], {
      env: {
        ...process.env,
        PATH: `${tools}:${process.env.PATH}`,
        GITHUB_API_FIXTURE: response.body,
        GITHUB_API_STATUS: String(response.status ?? 0),
        GITHUB_REPOSITORY: 'example/browser-recall',
        GITHUB_SHA: commit,
        RELEASE_TAG: 'v1.0.3',
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    return result;
  } finally {
    rmSync(tools, { recursive: true, force: true });
  }
}

test.skipIf(process.platform === 'win32')(
  'Release requires a successful full-matrix CI run for the dispatch commit',
  () => {
    const run = {
      event: 'workflow_dispatch',
      head_branch: 'main',
      head_sha: commit,
      html_url: 'https://example.com/ci/1',
      status: 'completed',
      conclusion: 'success',
    };
    const check = (...runs) =>
      runPreflightStep(
        'Require successful full-matrix CI on the release commit',
        {
          body: JSON.stringify({ workflow_runs: runs }),
        },
      );
    const rejected = check(
      { ...run, head_sha: 'b'.repeat(40) },
      { ...run, head_branch: 'topic' },
      { ...run, event: 'pull_request' },
      { ...run, status: 'in_progress', conclusion: null },
      { ...run, conclusion: 'failure' },
    );
    expect(rejected.status).toBe(1);
    expect(rejected.stdout + rejected.stderr).toContain('CI must pass');
    const push = { ...run, event: 'push' };
    expect(check({ ...run, conclusion: 'failure' }, push).status).toBe(1);
    expect(check(push).status).toBe(1);
    expect(check(push, run).status).toBe(0);
  },
);

test.skipIf(process.platform === 'win32')(
  'Release rejects an existing version on any page, including a draft without a published tag',
  () => {
    for (const job of ['build', 'build-extensions']) {
      const definition = workflow.split(`\n  ${job}:\n`)[1].split(/\n  \w/)[0];
      expect(definition).toContain('needs: [prepare, check-destination]');
    }
    const check = (...pages) =>
      runPreflightStep('Require an unused release destination', {
        body: pages.map((page) => JSON.stringify(page)).join('\n'),
      });
    const unrelated = [{ tag_name: 'v1.0.2', draft: false }];
    for (const existing of [
      { tag_name: 'v1.0.3', draft: false },
      { tag_name: 'v1.0.3', draft: true },
      { tag_name: '', draft: true, name: 'Browser Recall v1.0.3' },
    ]) {
      const duplicate = check(unrelated, [existing]);
      expect(duplicate.status).toBe(1);
      expect(duplicate.stdout + duplicate.stderr).toContain('already exists');
    }
    expect(check(unrelated, []).status).toBe(0);
    expect(
      runPreflightStep('Require an unused release destination', {
        body: '[]',
        status: 9,
      }).status,
    ).toBe(9);
  },
);
