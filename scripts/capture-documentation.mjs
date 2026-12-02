#!/usr/bin/env node
// Native Tauri captures backed by the real daemon; the hero combines both schemes.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { format } from 'prettier';
import { buildManualSeedFiles } from './lib/manual-seed.mjs';
import { documentationSeed } from './lib/documentation-seed.mjs';
import { captureDesktopDetails } from './lib/documentation-details.mjs';
import { composeDocumentationHero } from './compose-documentation-hero.mjs';
import { verifyMacosDocumentationApp } from './verify-macos-documentation-app.mjs';
import { launchMacosDocumentationApp } from './lib/macos-native-session.mjs';
import { withCleanup } from '../tests/smoke/desktop-test-cleanup.mjs';
import {
  captureInputs,
  assertCaptureInputs,
} from './lib/documentation-freshness.mjs';
import {
  documentationCaptureSpec,
  documentationWallpaper,
} from './lib/documentation-image-spec.mjs';
import {
  compileDocumentationWindow,
  captureDocumentationWindow,
} from './lib/documentation-native-capture.mjs';
import {
  launchTestDaemon,
  waitForDaemonListening,
  stopTestDaemon,
} from '../tests/integration/daemon-test-harness.js';

if (process.platform !== 'darwin') {
  throw new Error(
    'Documentation screenshots require macOS, Accessibility, and Screen Recording permission.',
  );
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const inputs = captureInputs(root, 'desktop');
const reuseBuild = process.argv.includes('--reuse-build');
if (process.argv.slice(2).some((arg) => arg !== '--reuse-build'))
  throw new Error('Unknown documentation capture argument');
const retainedApp = path.join(
  root,
  'target/release/bundle/macos/Browser Recall Documentation.app',
);
const buildRecord = path.join(root, 'target/documentation-native-build.json');
const compiledInputs = Object.fromEntries(
  Object.entries(inputs).filter(([name]) =>
    /^(apps\/desktop\/|packages\/core\/|Cargo\.|rust-toolchain\.|package(?:-lock)?\.json$|scripts\/stage-app-assets\.mjs$|scripts\/documentation-(?:tauri\.conf\.json|info\.plist)$)/.test(
      name,
    ),
  ),
);
function compiledDirectory(relative) {
  for (const entry of readdirSync(path.join(root, relative), {
    withFileTypes: true,
  }).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = `${relative}/${entry.name}`;
    if (entry.isDirectory()) compiledDirectory(name);
    else if (entry.isFile() && entry.name !== '.DS_Store')
      compiledInputs[name] = createHash('sha256')
        .update(readFileSync(path.join(root, name)))
        .digest('hex');
  }
}
compiledDirectory('crates');
const work = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'browser-recall-documentation-')),
);
const profile = path.join(work, 'profile');
const output = path.join(work, 'images');
const app = path.join(work, 'Browser Recall Documentation.app');
let helper;
let daemon;
let pid;
let appLaunched = false;
let primaryFailure;
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000,
    ...options,
  }).trim();
const native = (...args) => run(helper, [String(pid), ...args]);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
// The fixture dates stay fixed even when the capture machine's clock advances.
const firstActivityMonth = new Date(
  Math.min(
    ...documentationSeed()
      .events.filter((event) => event.action === 'visit_page')
      .map((event) => event.timestamp),
  ),
);
const activityMonthLabel = `${firstActivityMonth.getFullYear()}-${String(firstActivityMonth.getMonth() + 1).padStart(2, '0')}`;

async function build(command, args, cwd = root) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      code === 0
        ? resolve()
        : reject(new Error(`Build failed: ${signal || code}`)),
    );
  });
}

async function waitFor(description, check) {
  const deadline = Date.now() + 15000;
  let lastError;
  do {
    try {
      const result = check();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await setTimeout(200);
  } while (Date.now() < deadline);
  throw new Error(
    `Timed out: ${description}${lastError ? `: ${lastError.message}` : ''}`,
  );
}

async function capture(name, includes, spec, excludes = []) {
  const ready = () => {
    const tree = native('dump');
    return (
      includes.every((text) => tree.includes(text)) &&
      excludes.every((text) => !tree.includes(text))
    );
  };
  await waitFor(`${name} content`, ready);
  const chartReady = () =>
    !name.startsWith('timeline') ||
    native('visible-text', activityMonthLabel, 'relatedChartBars') === 'true';
  if (name.startsWith('timeline')) {
    await waitFor(`${name} time chart fixture activity`, () => {
      if (chartReady()) return true;
      native('scroll-start', 'relatedChartBars');
      return false;
    });
  }
  native('unfocus');
  const filename = path.join(output, `${name}.png`);
  const bytes = await captureDocumentationWindow({
    helper,
    pid,
    filename,
    spec,
  });
  if (!ready()) throw new Error(`${name} changed during capture`);
  if (!chartReady()) throw new Error(`${name} time chart moved during capture`);
  console.log(
    `Captured ${name}: ${bytes.readUInt32BE(16)} × ${bytes.readUInt32BE(20)}`,
  );
}

try {
  // A distinct compiled identifier isolates Tauri's single-instance socket too.
  if (!reuseBuild) {
    await build('npm', ['run', 'build:desktop-ui']);
    await build('npm', ['run', 'build:test-daemon']);
    await build(
      process.execPath,
      [
        path.join(root, 'node_modules/@tauri-apps/cli/tauri.js'),
        'build',
        '--bundles',
        'app',
        '--config',
        path.join(root, 'scripts/documentation-tauri.conf.json'),
      ],
      path.join(root, 'apps/desktop'),
    );
  }
  verifyMacosDocumentationApp(retainedApp);
  const currentBuild = {
    inputs: compiledInputs,
    executable: hash(
      readFileSync(
        path.join(retainedApp, 'Contents/MacOS/browser-recall-desktop'),
      ),
    ),
    plist: hash(readFileSync(path.join(retainedApp, 'Contents/Info.plist'))),
  };
  if (reuseBuild) {
    if (
      JSON.stringify(JSON.parse(readFileSync(buildRecord))) !==
      JSON.stringify(currentBuild)
    )
      throw new Error(
        'Documentation app or compiled inputs changed; rerun without --reuse-build',
      );
  } else writeFileSync(buildRecord, JSON.stringify(currentBuild));

  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  daemon = launchTestDaemon(profile, { ports: [port] });
  await waitForDaemonListening(daemon);
  // SIGINT follows the daemon's graceful shutdown path and flushes settings.
  await new Promise((resolve, reject) => {
    daemon.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`Seed daemon exited ${code}`)),
    );
    daemon.kill('SIGINT');
  });
  const configPath = path.join(profile, 'config.json');
  const config = JSON.parse(readFileSync(configPath));
  const currentSettings = JSON.parse(
    readFileSync(path.join(config.data_dir, 'views/manifest/settings.json')),
  );
  const { events, ...options } = documentationSeed();
  const files = await buildManualSeedFiles(events, {
    currentSettings,
    ...options,
  });
  // Replace only the temporary daemon's data, after all writes have flushed.
  if (!config.data_dir.startsWith(profile + path.sep))
    throw new Error('Seed data escaped the isolated profile');
  rmSync(config.data_dir, { recursive: true });
  for (const dir of ['logs', 'objects', 'views'])
    mkdirSync(path.join(config.data_dir, dir), { recursive: true });
  for (const file of files) {
    const destination = path.join(config.data_dir, file.path);
    mkdirSync(path.dirname(destination), { recursive: true });
    writeFileSync(
      destination,
      file.lines
        ? file.lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
        : JSON.stringify(file.data),
    );
  }
  writeFileSync(
    configPath,
    JSON.stringify({
      ...config,
      device_id: options.deviceId,
      launch_at_login: false,
    }),
  );
  cpSync(
    path.join(
      root,
      'target/release/bundle/macos/Browser Recall Documentation.app',
    ),
    app,
    { recursive: true },
  );
  // System Events resolves process references by name after a PID lookup.
  // Give the capture process its own name so the user's app cannot receive input.
  renameSync(
    path.join(app, 'Contents/MacOS/browser-recall-desktop'),
    path.join(app, 'Contents/MacOS/browser-recall-documentation'),
  );
  // The build configuration excludes URL schemes in both the retained bundle
  // and this temporary capture copy.
  run('/usr/libexec/PlistBuddy', [
    '-c',
    'Set :CFBundleExecutable browser-recall-documentation',
    path.join(app, 'Contents/Info.plist'),
  ]);
  run('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', app]);
  helper = compileDocumentationWindow(work);
  mkdirSync(output);
  launchMacosDocumentationApp(app, {
    BROWSER_RECALL_DESKTOP_TEST_PROFILE_DIR: profile,
    BROWSER_RECALL_SKIP_DEEP_LINK_REGISTRATION: '1',
    BROWSER_RECALL_SKIP_LOGIN_ITEM_REGISTRATION: '1',
    BROWSER_RECALL_PORTS: String(port),
  });
  appLaunched = true;
  pid = Number(
    await waitFor('documentation app launch', () => run(helper, ['pid', app])),
  );
  await waitFor('documentation window', () =>
    native('dump').includes('AXWindow'),
  );
  const names = [];
  for (const scheme of ['amber', 'mono']) {
    if (scheme === 'mono') {
      native('click', 'settingsBtn');
      await waitFor('color scheme picker', () =>
        native('dump').includes('Mono'),
      );
      native('click', 'Mono');
      await waitFor(
        'persisted mono scheme',
        () =>
          JSON.parse(
            readFileSync(
              path.join(config.data_dir, 'views/manifest/settings.json'),
            ),
          ).colorScheme === 'mono',
      );
      native('click', 'settingsClose');
      await waitFor(
        'settings closed',
        () => !native('dump').includes('settingsClose'),
      );
      native('click', 'exploreBtn');
      await waitFor('Timeline search control', () =>
        native('dump').includes('searchDraftInput'),
      );
      if (native('dump').includes('searchDraftClearBtn'))
        native('click', 'searchDraftClearBtn');
    }
    const name = (view) => {
      const filename = scheme === 'amber' ? view : `${view}-mono`;
      names.push(filename);
      return filename;
    };
    const timelineSpec = documentationCaptureSpec.desktop.timeline;
    native(
      'frame',
      String(timelineSpec.layoutPoints.width),
      String(timelineSpec.layoutPoints.height),
    );
    const labeledPages = [
      'A smaller, slower web',
      'Why I still keep a personal website',
    ];
    const listLabels = [
      'Small web',
      'Design',
      'Font',
      'Cinema',
      'Writing',
      'Music',
      'Drumming',
      'Cooking',
    ];
    await capture(
      name('timeline'),
      [...labeledPages, ...listLabels, 'exploreBtn'],
      timelineSpec,
    );
    for (const title of [...labeledPages, ...listLabels]) {
      if (native('visible-text', title) !== 'true')
        throw new Error(`${scheme} Timeline clips ${title}`);
    }
    if (scheme === 'mono') continue;
    const bookSpec = documentationCaptureSpec.desktop.book;
    native(
      'frame',
      String(bookSpec.layoutPoints.width),
      String(bookSpec.layoutPoints.height),
    );
    native('click', 'highlightsHistoryBtn');
    await capture(
      name('book'),
      [
        '260916',
        '260915',
        '260913',
        'A personal website can be a place',
        'Leave the unfinished bits in.',
        'This is what bothered me',
        'The pages I return to rarely',
        'We notice care in the small decisions.',
        'Reading an old notebook is a conversation',
        'Some ideas need to be met twice.',
      ],
      bookSpec,
      ['searchDraftInput'],
    );
    for (const text of [
      'Leave the unfinished bits in.',
      'We notice care in the small decisions.',
    ]) {
      if (native('visible-text', text) !== 'true')
        throw new Error(`${scheme} Book clips ${text}`);
    }
  }

  native('click', 'settingsBtn');
  native('click', 'Amber');
  native('click', 'settingsClose');
  const details = await captureDesktopDetails({
    native,
    helper,
    pid,
    work,
    inputs,
    waitFor,
  });
  const screenshots = Object.fromEntries(
    names.map((name) => {
      const bytes = readFileSync(path.join(output, `${name}.png`));
      return [
        `${name}.png`,
        {
          sha256: hash(bytes),
          width: bytes.readUInt32BE(16),
          height: bytes.readUInt32BE(20),
        },
      ];
    }),
  );
  screenshots['timeline-styles.png'] = await composeDocumentationHero(output);
  assertCaptureInputs(root, 'desktop', inputs);
  writeFileSync(
    path.join(output, 'capture.json'),
    await format(
      JSON.stringify({
        command: 'npm run docs:screenshots',
        inputs,
        platform: 'macOS / native Tauri WKWebView',
        seedSha256: hash(
          readFileSync(path.join(root, 'scripts/lib/documentation-seed.mjs')),
        ),
        colorSchemes: ['amber', 'mono'],
        paddingPoints: documentationCaptureSpec.desktop.timeline.paddingPoints,
        wallpaper: {
          ...documentationWallpaper,
          sha256: inputs[documentationWallpaper.file],
        },
        layoutPoints: {
          timeline: documentationCaptureSpec.desktop.timeline.layoutPoints,
          book: documentationCaptureSpec.desktop.book.layoutPoints,
        },
        outputPixels: {
          timeline: documentationCaptureSpec.desktop.timeline.outputPixels,
          book: documentationCaptureSpec.desktop.book.outputPixels,
        },
        screenshots,
      }),
      { parser: 'json' },
    ),
  );
  mkdirSync(path.join(root, 'docs/images'), { recursive: true });
  // Publish the complete set only after every state has passed inspection.
  for (const name of [...Object.keys(screenshots), 'capture.json']) {
    const destination = path.join(root, 'docs/images', name);
    cpSync(path.join(output, name), `${destination}.tmp`);
    renameSync(`${destination}.tmp`, destination);
  }
  mkdirSync(path.join(root, 'docs/images/details'), { recursive: true });
  for (const name of details.files) {
    const destination = path.join(root, 'docs/images/details', name);
    cpSync(path.join(details.directory, name), `${destination}.tmp`);
    renameSync(`${destination}.tmp`, destination);
  }
  console.log('Documentation screenshots saved to docs/images/');
} catch (error) {
  primaryFailure = error;
  if (pid) {
    const failureDir = path.join(root, 'test-results/documentation');
    mkdirSync(failureDir, { recursive: true });
    try {
      const frameEvidence = path.join(failureDir, path.basename(work));
      mkdirSync(frameEvidence, { recursive: true });
      for (const name of readdirSync(work).filter((name) =>
        /^(import-|copy-).*\.(png|txt)$/.test(name),
      ))
        cpSync(path.join(work, name), path.join(frameEvidence, name));
      writeFileSync(path.join(failureDir, 'accessibility.txt'), native('dump'));
      await captureDocumentationWindow({
        helper,
        pid,
        filename: path.join(failureDir, 'failure.png'),
        spec: documentationCaptureSpec.desktop.timeline,
        settle: false,
      });
    } catch (captureError) {
      console.error(captureError.message);
    }
  }
  throw error;
} finally {
  const unregister =
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
  await withCleanup(async () => {
    if (primaryFailure) throw primaryFailure;
  }, [
    () => {
      if (appLaunched) run(helper, [String(pid ?? 0), 'quit', app]);
    },
    () => stopTestDaemon(daemon),
    () => {
      if (appLaunched) run(unregister, ['-u', app]);
    },
    () => rmSync(work, { recursive: true, force: true }),
  ]);
}
