import { execFileSync } from 'node:child_process';
import { waitForWebviewPainted } from '../smoke/desktop-startup-paint.mjs';
import { expect, test } from '@playwright/test';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { stageDesktopUiAssets } from '../../scripts/stage-app-assets.mjs';
import { listKey, pageKey } from '../../packages/core/entity-types.js';
import { generateSlug } from '../../packages/core/page-identity.js';
import { generateSlugFromUrl } from '../../packages/core/utils.js';
import { VIRTUAL_SCROLLER_BUFFER } from '../../packages/core/virtual-scroller.js';
import { pickSeeded, seededRandom } from './helpers.js';
import { documentationSeed } from '../../scripts/lib/documentation-seed.mjs';

// Synthetic history fixtures use UTC date keys; render them in the same timezone.
test.use({ timezoneId: 'UTC' });

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, '../..');
const VIRTUALIZED_ENTRY_COUNT = VIRTUAL_SCROLLER_BUFFER * 3 + 150;
const DESKTOP_COMBO_SEED = 'desktop-combo-20260505-a';
const DESKTOP_RULE_PREVIEW_SEED = 'desktop-rule-preview-20260505-a';

const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function visitDateInt(dateKey) {
  return Number(dateKey.replaceAll('-', ''));
}

function desktopVisualSeed(colorScheme = 'amber', options = {}) {
  const now = Date.now();
  const productResearchUrl = 'https://example.com/product-research';
  const productResearchSlug = generateSlugFromUrl(productResearchUrl);
  const deletedSnapshotUrl = 'https://example.com/deleted-snapshot';
  const deletedSnapshotSlug = generateSlugFromUrl(deletedSnapshotUrl);
  const settings = {
    theme: 'light',
    colorScheme,
    localeOverride: options.localeOverride || 'system',
    historyFileBatch: options.historyFileBatch || 10,
    captureSnapshotVideo: false,
    blacklistEnabled: true,
    urlBlacklist: options.urlBlacklist || ['chrome://', 'edge://', 'about:'],
    titleCleanupEnabled: true,
    titleTrimRules: options.titleTrimRules || [],
    syncEnabled: false,
    syncMethod: 'github',
    syncRetentionDays: 7,
    syncRepoUrl: '',
  };
  const base = {
    session: {
      theme: 'light',
      colorScheme,
      'manifest:settings': settings,
      'manifest:list-order': {
        tree: [
          {
            id: 'list:research',
            children: [{ id: 'list:design', children: [] }],
          },
          { id: 'list:reading', children: [] },
        ],
      },
      'list:research': {
        slug: 'research',
        name: 'Research',
        pins: [],
      },
      'list:design': {
        slug: 'design',
        name: 'Design references',
        pins: [],
      },
      'list:reading': {
        slug: 'reading',
        name: 'Reading queue',
        pins: [],
      },
      [`log:${todayKey()}`]: [
        {
          url: 'https://example.com/product-research',
          title: 'Product research notes',
          timestamp: now - 60_000,
          duration: 180,
          likes: 1,
        },
        {
          url: 'https://example.com/design-system',
          title: 'Design system audit',
          timestamp: now - 120_000,
          duration: 95,
          likes: 0,
        },
        {
          url: 'https://example.com/release-checklist',
          title: 'Release checklist',
          timestamp: now - 180_000,
          duration: 45,
          likes: 0,
        },
      ],
      'searchQueries:explore': '',
    },
    local: {},
  };
  if (options.historyEntries) {
    base.session[`log:${todayKey()}`] = options.historyEntries;
  }
  if (options.historyEntriesByDate) {
    for (const [date, entries] of Object.entries(
      options.historyEntriesByDate,
    )) {
      base.session[`log:${date}`] = entries;
    }
  }
  if (options.extraSession) {
    Object.assign(base.session, options.extraSession);
  }
  if (options.omitSessionTheme) delete base.session.theme;
  if (options.logDevices) {
    base.session['manifest:log-devices'] = options.logDevices;
  }
  if (options.includeRecycleBin) {
    base.session['manifest:orphaned'] = {
      timestamp: now,
      entries: [
        {
          key: 'note:deleted-note',
          url: 'https://example.com/deleted-note',
          deletedAt: now - 4000,
        },
        {
          key: 'note:replaced-note',
          url: 'https://example.com/replaced-note',
          deletedAt: now - 3000,
        },
        {
          key: 'list:deleted-list',
          deletedAt: now - 2000,
        },
        {
          key: `snapshot:${deletedSnapshotSlug}-${now - 1000}`,
          url: deletedSnapshotUrl,
          deletedAt: now - 1000,
        },
      ],
    };
    base.session['note:deleted-note'] = {
      slug: 'deleted-note',
      url: 'https://example.com/deleted-note',
      excerpt: ['Deleted highlight'],
      note: 'Deleted note body',
      deleted: true,
      deletedTs: now - 4000,
    };
    base.session['note:replaced-note'] = {
      slug: 'replaced-note',
      url: 'https://example.com/replaced-note',
      excerpt: ['Replaced highlight'],
      note: 'Replaced note body',
      deleted: true,
      deletedTs: now - 3000,
      deletionReason: 'replaced',
      replacedBy: 'note:new-note',
    };
    base.session['list:deleted-list'] = {
      slug: 'deleted-list',
      name: 'Deleted list',
      pins: [],
      deleted: true,
      deletedTs: now - 2000,
    };
    base.session[`page:${deletedSnapshotSlug}`] = {
      slug: deletedSnapshotSlug,
      url: deletedSnapshotUrl,
      title: 'Deleted snapshot page',
      parentIds: [],
      childIds: [],
      visitDates: [],
    };
  }
  if (options.includeDetailListMembership) {
    const researchListKey = listKey('research');
    const productResearchPageKey = pageKey(productResearchSlug);
    return completeDesktopVisualPageFixtures(
      {
        ...base,
        session: {
          ...base.session,
          [productResearchPageKey]: {
            slug: productResearchSlug,
            url: productResearchUrl,
            title: 'Product research notes',
            parentIds: [researchListKey],
            childIds: [
              'note:highlight-product-research',
              'note:highlight-product-research-array',
              `snapshot:${productResearchSlug}-${now - 30_000}`,
            ],
            timestamps: { 'test-device': now },
            createdAt: now,
            visitDates: [],
            scrollDepth: null,
            timeOnPage: null,
            user_title: null,
            likes: null,
          },
          [`detailNotes:${productResearchSlug}`]: [
            {
              slug: 'highlight-product-research',
              excerpt: [
                'Important highlighted passage\nwith original line break',
              ],
              note: 'Highlight note',
              url: productResearchUrl,
            },
            {
              slug: 'highlight-product-research-array',
              excerpt: ['Array highlighted passage', 'with grouped line break'],
              note: '',
              url: productResearchUrl,
            },
          ],
          'note:highlight-product-research': {
            slug: 'highlight-product-research',
            excerpt: [
              'Important highlighted passage\nwith original line break',
            ],
            cssPath: [''],
            note: 'Highlight note',
            url: productResearchUrl,
            deleted: false,
          },
          'note:highlight-product-research-array': {
            slug: 'highlight-product-research-array',
            excerpt: ['Array highlighted passage', 'with grouped line break'],
            cssPath: ['', ''],
            note: '',
            url: productResearchUrl,
            deleted: false,
          },
          [`detailSnapshots:${productResearchSlug}`]: [
            {
              timestamp: now - 30_000,
              hasMd: true,
              hasHtml: true,
            },
          ],
        },
      },
      now,
    );
  }
  return completeDesktopVisualPageFixtures(base, now);
}

function completeDesktopVisualPageFixtures(seed, now) {
  for (const [key, value] of Object.entries(seed.session)) {
    if (!key.startsWith('page:')) continue;
    const timestamps = value.timestamps || { 'test-device': now };
    seed.session[key] = {
      parentIds: [],
      childIds: [],
      timestamps,
      createdAt: Math.max(now, ...Object.values(timestamps)),
      visitDates: [],
      scrollDepth: null,
      timeOnPage: null,
      user_title: null,
      likes: null,
      ...value,
    };
  }
  return seed;
}

async function serveDesktopUi(use) {
  const desktopUiDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'browser-recall-desktop-visual-'),
  );
  stageDesktopUiAssets(desktopUiDir);
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(
      new URL(req.url, 'http://127.0.0.1').pathname,
    );
    const relativePath = urlPath === '/' ? 'index.html' : urlPath.slice(1);
    const resolved = path.resolve(desktopUiDir, relativePath);
    if (!resolved.startsWith(desktopUiDir + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type':
        MIME_TYPES[path.extname(resolved)] || 'application/octet-stream',
    });
    fs.createReadStream(resolved).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await use(`http://127.0.0.1:${server.address().port}/index.html`);
  } finally {
    const closed = new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    server.closeAllConnections();
    await closed;
    fs.rmSync(desktopUiDir, { recursive: true, force: true });
  }
}

// Keep pagination boundaries observable even when assertion scheduling is slow.
async function holdHighlightHistoryContinuation(page) {
  await page.evaluate(() => {
    const invoke = window.__TAURI__.core.invoke;
    const continuation = new Promise((resolve) => {
      window.__releaseHighlightHistoryContinuation = resolve;
    });
    window.__TAURI__.core.invoke = async (command, payload) => {
      if (
        command === 'bridge_action' &&
        payload?.request?.action === 'getHighlightHistoryPage' &&
        payload.request.cursor
      ) {
        await continuation;
      }
      return invoke(command, payload);
    };
  });
  return () =>
    page.evaluate(() => window.__releaseHighlightHistoryContinuation());
}

async function installDesktopBridgeMock(page, options = {}) {
  const seed = desktopVisualSeed(options.colorScheme || 'amber', options);
  await page.addInitScript(
    ({
      seed,
      setupComplete,
      pairedBrowsers,
      deleteSnapshotFails,
      saveSettingsKeyFailureKey,
      searchHistoryResults,
      searchHistoryChunks,
      searchHistoryResultsByQuery,
      searchNotesResultsByQuery,
      searchSnapshotsResultsByQuery,
      listHistoryFilesDelayMs,
      loadHistoryBatchDelayMs,
      holdInitialHistoryBatch,
      highlightHistoryPageDelayMs,
      readDesktopValueDelayMs,
      getSettingsDelayMs,
      resumeServiceDelayMs,
      updateNoteDelayMs,
      saveListMetaDelayMs,
      fullscreenScrollResetDelayMs,
      initialRoute,
      systemLocale,
      loginItemError,
      dataFolderNeedsAccess,
      previewRuleMatchesByPattern,
      desktopUpdateFailure,
      appStoreBuild,
      requestAppReviewDelayMs,
    }) => {
      if (initialRoute) window.__BR_STATE__ = { route: initialRoute };
      const listeners = new Map();
      let desktopUpdate = {
        currentVersion: '0.1.0',
        phase: 'idle',
        version: null,
        notes: null,
        downloadedBytes: 0,
        totalBytes: null,
        error: null,
      };
      const stores = {
        session: new Map(Object.entries(seed.session)),
        local: new Map(Object.entries(seed.local)),
      };
      const openedExternalUrls = [];
      const openedSnapshots = [];
      const cancelledHistorySearchIds = [];
      const searchHistoryInvocations = [];
      const loadHistoryBatchInvocations = [];
      let heldHistoryBatch;
      let releaseHeldHistoryBatch;
      function holdNextHistoryBatch() {
        heldHistoryBatch = new Promise((resolve) => {
          releaseHeldHistoryBatch = resolve;
        });
      }
      if (holdInitialHistoryBatch) holdNextHistoryBatch();
      const previewRuleInvocations = [];
      const bridgeActionInvocations = [];
      let reviewGeneration = 0;
      const reviewPresentations = [];
      let updateNoteCounter = 0;

      function clone(value) {
        return value === undefined
          ? undefined
          : JSON.parse(JSON.stringify(value));
      }

      function storeFor(areaName) {
        return stores[areaName] || stores.session;
      }

      function storageGet(request = {}) {
        const store = storeFor(request.areaName);
        if (request.keys == null) {
          return Object.fromEntries(
            [...store.entries()].map(([key, value]) => [key, clone(value)]),
          );
        }
        return Object.fromEntries(
          request.keys
            .filter((key) => store.has(key))
            .map((key) => [key, clone(store.get(key))]),
        );
      }

      function storageSet(request = {}) {
        const store = storeFor(request.areaName);
        const changes = {};
        for (const [key, value] of Object.entries(request.items || {})) {
          changes[key] = {
            oldValue: clone(store.get(key)),
            newValue: clone(value),
          };
          store.set(key, clone(value));
        }
        return changes;
      }

      function storageRemove(request = {}) {
        const store = storeFor(request.areaName);
        const changes = {};
        for (const key of request.keys || []) {
          changes[key] = {
            oldValue: clone(store.get(key)),
            newValue: null,
          };
          store.delete(key);
        }
        return changes;
      }

      function storageClear(request = {}) {
        const store = storeFor(request.areaName);
        const changes = {};
        for (const [key, value] of store.entries()) {
          changes[key] = { oldValue: clone(value), newValue: null };
        }
        store.clear();
        return changes;
      }

      function readDesktopValue(key) {
        // Desktop entity reads do not expose JSONL history logs. History must
        // go through listHistoryFiles/loadHistoryBatch, matching Tauri/daemon.
        if (key.startsWith('log:')) {
          return null;
        }
        return clone(stores.session.get(key)) ?? null;
      }

      function getListDisplay(listId) {
        const list = readDesktopValue(`list:${listId}`);
        if (!list || list.deleted) return null;
        const pins = (list.pins || []).map((pin) => {
          const [prefix, ...slugParts] = String(pin.id || '').split(':');
          const slug = slugParts.join(':');
          const entity = readDesktopValue(pin.id);
          if (prefix === 'page' && entity) {
            return {
              kind: 'page',
              slug,
              pinnedAt: pin.pinnedAt,
              source: pin.source,
              url: entity.url || null,
              title: entity.title || null,
              userTitle: entity.user_title || null,
              isNote: false,
              hasSnapshots: (entity.childIds || []).some((id) =>
                id.startsWith('snapshot:'),
              ),
              hasHighlightNotes: (entity.childIds || [])
                .filter((id) => id.startsWith('note:'))
                .map(readDesktopValue)
                .some((note) => note && !note.deleted && note.excerpt != null),
              listSlugs: (entity.parentIds || [])
                .filter((id) => id.startsWith('list:'))
                .map((id) => id.slice('list:'.length)),
              scrollDepth: entity.scrollDepth,
              timeOnPage: entity.timeOnPage,
              likes: entity.likes,
              createdAt: entity.createdAt,
              visitDates: entity.visitDates || [],
              timestamps: entity.timestamps || {},
            };
          }
          if (prefix === 'note' && entity && !entity.deleted) {
            const title = Array.isArray(entity.excerpt)
              ? entity.excerpt
                  .map((part) => String(part || ''))
                  .filter(Boolean)
                  .join('\n')
              : '';
            return {
              kind: 'note',
              slug,
              pinnedAt: pin.pinnedAt,
              source: pin.source,
              url: entity.url || null,
              title: title || null,
              userTitle: null,
              isNote: true,
              hasSnapshots: false,
              hasHighlightNotes: true,
              listSlugs: [],
              excerpt: entity.excerpt,
              note: entity.note,
              visitDates: [],
              timestamps: {},
            };
          }
          throw new Error(
            `list ${listId} pin ${String(pin.id)} references a missing entity`,
          );
        });
        return {
          slug: list.slug || listId,
          name: list.name || '',
          rules: list.rules || [],
          pins,
        };
      }

      function getPageContext(slugs) {
        return Object.fromEntries(
          (slugs || []).flatMap((slug) => {
            const page = readDesktopValue(`page:${slug}`);
            if (!page) return [];
            const notes = (page.childIds || [])
              .filter((id) => id.startsWith('note:'))
              .map(readDesktopValue)
              .filter((note) => note && !note.deleted);
            const lists = (page.parentIds || [])
              .filter((id) => id.startsWith('list:'))
              .map(readDesktopValue)
              .filter((list) => list && !list.deleted)
              .map((list) => ({ slug: list.slug, name: list.name || '' }));
            const {
              childIds: _children,
              parentIds: _parents,
              ...pageFields
            } = page;
            return [
              [
                slug,
                {
                  page: {
                    ...pageFields,
                    hasSnapshots: (page.childIds || []).some((id) =>
                      id.startsWith('snapshot:'),
                    ),
                  },
                  hasHighlightNotes: notes.some(
                    (note) => note.excerpt !== null,
                  ),
                  notes,
                  lists,
                },
              ],
            ];
          }),
        );
      }

      function getHighlightHistory() {
        const logEntries = [...stores.session.entries()]
          .filter(([key]) => key.startsWith('log:'))
          .flatMap(([, entries]) => clone(entries || []))
          .sort(
            (left, right) => (left.timestamp || 0) - (right.timestamp || 0),
          );
        const createdAtBySlug = new Map();
        const noteSlugFromPath = (value) =>
          String(value || '')
            .replace(/^objects\/notes\//, '')
            .replace(/\.json$/, '');
        for (const entry of logEntries) {
          if (entry.action === 'create_note') {
            createdAtBySlug.set(noteSlugFromPath(entry.path), entry.timestamp);
          } else if (entry.action === 'replace_note') {
            createdAtBySlug.set(
              noteSlugFromPath(entry.path),
              createdAtBySlug.get(noteSlugFromPath(entry.oldPath)),
            );
          }
        }
        const slugs = [...stores.session.keys()]
          .filter((key) => key.startsWith('page:'))
          .map((key) => key.slice('page:'.length));
        const contexts = getPageContext(slugs);
        return Object.values(contexts)
          .flatMap((context) =>
            context.notes.map((note) => ({
              createdAt: createdAtBySlug.get(note.slug),
              page: context.page,
              note,
            })),
          )
          .sort(
            (left, right) =>
              right.createdAt - left.createdAt ||
              left.note.slug.localeCompare(right.note.slug),
          );
      }

      function getListTreeProjection() {
        const order = readDesktopValue('manifest:list-order')?.tree || [];
        function project(nodes) {
          return (nodes || []).flatMap((node) => {
            const list = readDesktopValue(node.id);
            if (!list || list.deleted) return [];
            return [
              {
                slug: list.slug,
                name: list.name || list.slug,
                children: project(node.children),
              },
            ];
          });
        }
        function projectOrder(nodes) {
          return (nodes || []).flatMap((node) => {
            const list = readDesktopValue(node.id);
            if (!list || list.deleted) return [];
            return [
              {
                slug: list.slug,
                children: projectOrder(node.children),
              },
            ];
          });
        }
        return { tree: project(order), order: projectOrder(order) };
      }

      function getRecycleBin() {
        const orphaned = readDesktopValue('manifest:orphaned');
        return (orphaned?.entries || []).flatMap((entry) => {
          const key = entry.key || '';
          if (key.startsWith('note:')) {
            const note = readDesktopValue(key);
            if (
              !note?.deleted ||
              note.deletionReason === 'replaced' ||
              note.replacedBy
            )
              return [];
            const excerpt = Array.isArray(note.excerpt)
              ? note.excerpt
                  .map((part) => String(part || ''))
                  .filter(Boolean)
                  .join('\n')
              : '';
            return [
              {
                key,
                kind: 'note',
                slug: key.slice(5),
                timestamp: note.deletedTs,
                url: note.url,
                title: excerpt || note.note || null,
              },
            ];
          }
          if (key.startsWith('list:')) {
            const list = readDesktopValue(key);
            if (!list?.deleted) return [];
            return [
              {
                key,
                kind: 'list',
                slug: key.slice(5),
                timestamp: list.deletedTs,
                url: entry.url,
                title: list.name || null,
              },
            ];
          }
          if (key.startsWith('snapshot:')) {
            const stem = key.slice(9);
            const dash = stem.lastIndexOf('-');
            const slug = dash >= 0 ? stem.slice(0, dash) : stem;
            const timestamp = dash >= 0 ? Number(stem.slice(dash + 1)) : null;
            const page = readDesktopValue(`page:${slug}`);
            return [
              {
                key,
                kind: 'snapshot',
                slug,
                timestamp,
                url: entry.url,
                title: page?.user_title || page?.title || null,
              },
            ];
          }
          return [
            { key, kind: 'unknown', slug: key, url: entry.url, title: null },
          ];
        });
      }

      function historyFiles(includeSizes = false) {
        const files = [...stores.session.keys()]
          .filter((key) => key.startsWith('log:'))
          .map((key) => `${key.slice('log:'.length)}.jsonl`)
          .sort()
          .reverse();
        const devices = new Set(
          stores.session.get('manifest:log-devices') || [],
        );
        const sizes = includeSizes ? {} : null;
        if (includeSizes) {
          for (const file of files) {
            const date = file.replace(/\.jsonl$/, '');
            const entries = stores.session.get(`log:${date}`) || [];
            sizes[file] = JSON.stringify(entries).length;
          }
        }
        for (const key of stores.session.keys()) {
          if (!key.startsWith('log:')) continue;
          const entries = stores.session.get(key) || [];
          for (const entry of entries) {
            if (entry.deviceId) devices.add(entry.deviceId);
          }
        }
        return { files, sizes, devices: [...devices].sort() };
      }

      function loadHistoryBatch(files = []) {
        const entries = [];
        for (const file of files) {
          const date = String(file).replace(/\.jsonl$/, '');
          const dayEntries = stores.session.get(`log:${date}`) || [];
          entries.push(
            ...clone(dayEntries).map((entry) => ({
              action: 'visit_page',
              deviceId: 'test-device',
              title: null,
              referrerUrl: null,
              ...entry,
            })),
          );
        }
        entries.sort((left, right) => {
          return (left.timestamp || 0) - (right.timestamp || 0);
        });
        return entries;
      }

      function emitRuntimeMessage(message) {
        for (const handler of listeners.get('bridge-runtime-message') || []) {
          handler({ payload: clone(message) });
        }
      }

      function emitTauriEvent(eventName, payload) {
        for (const handler of listeners.get(eventName) || []) {
          handler({ payload: clone(payload) });
        }
      }

      const cancelledHistorySearches = new Set();

      function chunksForHistorySearch(query) {
        const keyed = searchHistoryResultsByQuery?.[query];
        const configured = keyed || searchHistoryChunks;
        if (configured) {
          return configured.map((chunk) =>
            Array.isArray(chunk) ? { delay: 0, results: chunk } : chunk,
          );
        }
        return [{ delay: 0, results: searchHistoryResults || [] }];
      }

      async function configuredSearchResults(resultsByQuery, query) {
        const configured = resultsByQuery?.[query] || [];
        if (Array.isArray(configured)) return clone(configured);
        if (configured.delay > 0) {
          await new Promise((resolve) => setTimeout(resolve, configured.delay));
        }
        return clone(configured.results || []);
      }

      function removeListFromTree(nodes = [], listId) {
        const listEntityId = `list:${listId}`;
        const next = [];
        for (const node of nodes) {
          if (node.id === listEntityId) continue;
          next.push({
            ...node,
            children: removeListFromTree(node.children || [], listId),
          });
        }
        return next;
      }

      function pageKeyForUrl(url) {
        for (const [key, value] of stores.session.entries()) {
          if (key.startsWith('page:') && value?.url === url) return key;
        }
        return null;
      }

      function putOrphanedEntry(key) {
        const orphaned = stores.session.get('manifest:orphaned') || {
          timestamp: 0,
          entries: [],
        };
        stores.session.set('manifest:orphaned', {
          timestamp: Date.now(),
          entries: [
            ...(orphaned.entries || []).filter((entry) => entry.key !== key),
            { key, deletedAt: Date.now() },
          ],
        });
      }

      function deleteNoteRecord(noteSlug) {
        const noteKey = `note:${noteSlug}`;
        const note = stores.session.get(noteKey);
        if (note) {
          stores.session.set(noteKey, {
            ...note,
            deleted: true,
            deletedTs: Date.now(),
          });
        }
        for (const [key, notes] of stores.session.entries()) {
          if (!key.startsWith('detailNotes:') || !Array.isArray(notes)) {
            continue;
          }
          stores.session.set(
            key,
            notes.filter((note) => note.slug !== noteSlug).map(clone),
          );
        }
        putOrphanedEntry(noteKey);
      }

      function replaceNoteRecord(noteSlug, noteText) {
        const noteKey = `note:${noteSlug}`;
        const note = stores.session.get(noteKey);
        if (!note) throw new Error(`missing note ${noteSlug}`);
        updateNoteCounter += 1;
        const nextSlug = `${noteSlug}-updated-${updateNoteCounter}`;
        const nextKey = `note:${nextSlug}`;
        stores.session.set(noteKey, {
          ...note,
          deleted: true,
          deletionReason: 'replaced',
          replacedBy: nextKey,
        });
        stores.session.set(nextKey, {
          ...note,
          slug: nextSlug,
          note: noteText,
          deleted: false,
        });
        for (const [key, value] of stores.session.entries()) {
          if (key.startsWith('page:') && Array.isArray(value?.childIds)) {
            stores.session.set(key, {
              ...value,
              childIds: value.childIds.map((id) =>
                id === noteKey ? nextKey : id,
              ),
            });
          } else if (key.startsWith('detailNotes:') && Array.isArray(value)) {
            stores.session.set(
              key,
              value.map((candidate) =>
                candidate.slug === noteSlug
                  ? { ...candidate, slug: nextSlug, note: noteText }
                  : clone(candidate),
              ),
            );
          }
        }
        const timestamp = Date.now();
        const date = new Date(timestamp).toISOString().slice(0, 10);
        const logKey = `log:${date}`;
        stores.session.set(logKey, [
          ...(stores.session.get(logKey) || []),
          {
            action: 'replace_note',
            timestamp,
            oldPath: `objects/notes/${noteSlug}.json`,
            path: `objects/notes/${nextSlug}.json`,
          },
        ]);
        return nextSlug;
      }

      function emitMutation(type, detail = {}) {
        emitRuntimeMessage({ action: 'mutation', type, ...detail });
      }

      window.__desktopVisualHarness = {
        updateDesktopUpdate(update) {
          desktopUpdate = { ...desktopUpdate, ...clone(update) };
          emitTauriEvent('desktop-update-state', desktopUpdate);
        },
        updatePairedBrowsers(browsers) {
          pairedBrowsers = clone(browsers);
          window.__BR_STATE__ = { route: null };
          window.__renderBrowserRecall();
        },
        appendHistoryEntry(entry) {
          const date = new Date(entry.timestamp).toISOString().slice(0, 10);
          const key = `log:${date}`;
          const entries = stores.session.get(key) || [];
          entries.push(clone(entry));
          stores.session.set(key, entries);
        },
        emitRuntimeMessage,
        recycleBinKeys() {
          return clone(stores.session.get('manifest:orphaned'))?.entries || [];
        },
        openedExternalUrls() {
          return clone(openedExternalUrls);
        },
        openedSnapshots() {
          return clone(openedSnapshots);
        },
        cancelledHistorySearchIds() {
          return clone(cancelledHistorySearchIds);
        },
        searchHistoryInvocationCount() {
          return searchHistoryInvocations.length;
        },
        searchHistoryInvocations() {
          return clone(searchHistoryInvocations);
        },
        loadHistoryBatchInvocationCount() {
          return loadHistoryBatchInvocations.length;
        },
        holdNextHistoryBatch,
        releaseHeldHistoryBatch(error) {
          if (!releaseHeldHistoryBatch) {
            throw new Error('No history batch is held');
          }
          releaseHeldHistoryBatch(error);
          releaseHeldHistoryBatch = null;
        },
        reviewPresentations() {
          return clone(reviewPresentations);
        },
        bridgeActionInvocations() {
          return clone(bridgeActionInvocations);
        },
        previewRuleInvocations() {
          return clone(previewRuleInvocations);
        },
        sessionValue(key) {
          return clone(stores.session.get(key));
        },
        updateSessionValue(key, value) {
          stores.session.set(key, clone(value));
        },
        listenerCount(eventName) {
          return (listeners.get(eventName) || []).length;
        },
        updateSettingsExternally(items) {
          stores.session.set('manifest:settings', {
            ...(stores.session.get('manifest:settings') || {}),
            ...clone(items),
          });
          emitMutation('settings');
        },
        deleteNoteExternally(noteSlug) {
          deleteNoteRecord(noteSlug);
          emitMutation('note', { noteSlug });
          emitMutation('orphaned');
        },
        updateNoteExternally(noteSlug, noteText) {
          const nextSlug = replaceNoteRecord(noteSlug, noteText);
          emitMutation('note', { noteSlug: nextSlug, oldNoteSlug: noteSlug });
          return nextSlug;
        },
      };

      async function bridgeAction(request = {}) {
        bridgeActionInvocations.push(clone(request));
        if (request.action === 'resumeService' && resumeServiceDelayMs > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, resumeServiceDelayMs),
          );
        }
        switch (request.action) {
          case 'getDesktopSystemLocale':
            return { success: true, locale: systemLocale };
          case 'getDeviceId':
            return {
              success: true,
              deviceId: setupComplete ? 'visual-device' : null,
              setupComplete,
            };
          case 'getDirectoryInfo':
            return {
              success: true,
              info: setupComplete
                ? { name: 'Visual Data', hasPermission: true }
                : null,
            };
          case 'getDesktopConnectorState':
            return {
              success: true,
              state: seed.session.serviceError
                ? 'paused'
                : setupComplete
                  ? 'connected'
                  : 'setup_required',
              port: setupComplete ? 28471 : null,
              deviceId: setupComplete ? 'visual-device' : null,
              hasToken: setupComplete,
              lastError: seed.session.serviceError?.message ?? null,
              lastErrorCode: seed.session.serviceError?.code ?? null,
              dataFolder: setupComplete ? '/tmp/browser-recall-visual' : null,
            };
          case 'getDesktopUpdateState':
            return {
              success: true,
              enabled: !appStoreBuild,
              update: clone(desktopUpdate),
            };
          case 'getAppReviewState':
            return { success: true, enabled: appStoreBuild, session: 1 };
          case 'cancelAppReview':
            if (request.session !== 1)
              throw new Error('Unknown review session');
            reviewGeneration = Math.max(reviewGeneration, request.generation);
            return { success: true };
          case 'requestAppReview': {
            if (
              request.session !== 1 ||
              !Number.isSafeInteger(request.generation)
            )
              throw new Error('Missing review context');
            const stale = request.generation <= reviewGeneration;
            reviewGeneration = Math.max(reviewGeneration, request.generation);
            if (requestAppReviewDelayMs)
              await new Promise((resolve) =>
                setTimeout(resolve, requestAppReviewDelayMs),
              );
            const requested =
              appStoreBuild &&
              !stale &&
              request.generation === reviewGeneration;
            if (requested) reviewPresentations.push(clone(request));
            return { success: true, requested };
          }
          case 'checkDesktopUpdate':
            desktopUpdate = {
              ...desktopUpdate,
              phase: 'current',
              version: null,
            };
            return { success: true, update: clone(desktopUpdate) };
          case 'installDesktopUpdate':
            if (desktopUpdateFailure) {
              desktopUpdate = {
                ...desktopUpdate,
                phase: 'error',
                error: desktopUpdateFailure,
              };
              emitTauriEvent('desktop-update-state', desktopUpdate);
              throw new Error(desktopUpdateFailure);
            }
            desktopUpdate = { ...desktopUpdate, phase: 'installing' };
            emitTauriEvent('desktop-update-state', desktopUpdate);
            return { success: true };
          case 'getDesktopShellState':
            return {
              success: true,
              loginItemSupported: true,
              loginItemError,
              launchAtLogin: setupComplete,
              debugLogging: false,
              setupComplete,
              dataDir: setupComplete ? '/tmp/browser-recall-visual' : null,
              dataFolderNeedsAccess,
              systemLocale,
              pairedBrowsers,
            };
          case 'getSyncAuthState':
            return { success: true, hasToken: false, rememberToken: false };
          case 'listHistoryFiles':
            if (listHistoryFilesDelayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, listHistoryFilesDelayMs),
              );
            }
            return {
              success: true,
              ...historyFiles(request.includeSizes),
            };
          case 'loadHistoryBatch': {
            loadHistoryBatchInvocations.push(clone(request.files || []));
            const held = heldHistoryBatch;
            heldHistoryBatch = null;
            const error = held ? await held : undefined;
            if (error) return { success: false, error };
            if (loadHistoryBatchDelayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, loadHistoryBatchDelayMs),
              );
            }
            return {
              success: true,
              entries: loadHistoryBatch(request.files),
            };
          }
          case 'searchNotes':
            return {
              success: true,
              results: await configuredSearchResults(
                searchNotesResultsByQuery,
                request.query,
              ),
            };
          case 'searchSnapshots':
            return {
              success: true,
              results: await configuredSearchResults(
                searchSnapshotsResultsByQuery,
                request.query,
              ),
            };
          case 'previewRule': {
            previewRuleInvocations.push(clone(request));
            const pattern = String(request.rule?.config?.pattern || '');
            const matchingUrls = new Set(
              previewRuleMatchesByPattern[pattern] || [],
            );
            return {
              success: true,
              results: (request.entries || []).map((entry) => ({
                url: entry.url,
                title: entry.title || '',
                match: matchingUrls.has(entry.url),
              })),
            };
          }
          case 'loadPageNotes':
            return {
              success: true,
              notes:
                clone(stores.session.get(`detailNotes:${request.slug}`)) || [],
            };
          case 'listSnapshots':
            return {
              success: true,
              snapshots:
                clone(stores.session.get(`detailSnapshots:${request.slug}`)) ||
                [],
            };
          case 'deleteSnapshot':
            if (deleteSnapshotFails) {
              return {
                success: false,
                error: 'delete failed in visual harness',
              };
            }
            stores.session.set(
              `detailSnapshots:${request.slug}`,
              (stores.session.get(`detailSnapshots:${request.slug}`) || [])
                .filter((snapshot) => snapshot.timestamp !== request.timestamp)
                .map(clone),
            );
            putOrphanedEntry(`snapshot:${request.slug}-${request.timestamp}`);
            return { success: true };
          case 'deleteNote': {
            const noteSlug = request.noteSlug;
            deleteNoteRecord(noteSlug);
            emitMutation('note', { noteSlug });
            emitMutation('orphaned');
            return { success: true, noteSlug };
          }
          case 'updateNote': {
            const oldNoteSlug = request.noteSlug;
            const existingNote = stores.session.get(`note:${oldNoteSlug}`);
            if (existingNote && (existingNote.note || '') === request.note) {
              if (updateNoteDelayMs > 0) {
                await new Promise((resolve) =>
                  setTimeout(resolve, updateNoteDelayMs),
                );
              }
              return { success: true, noteSlug: oldNoteSlug };
            }
            const noteSlug = replaceNoteRecord(oldNoteSlug, request.note);
            emitMutation('note', { noteSlug, oldNoteSlug });
            return { success: true, noteSlug, oldNoteSlug };
          }
          case 'openSnapshot':
            openedSnapshots.push({
              slug: request.slug,
              timestamp: request.timestamp,
            });
            return { success: true };
          case 'openSnapshotDirectory':
            return { success: true };
          case 'chooseDesktopDataFolder':
            return {
              success: true,
              cancelled: false,
              dataFolder: '/tmp/browser-recall-visual',
            };
          case 'completeDesktopSetup':
            setupComplete = true;
            return {
              success: true,
              deviceId: 'visual-device',
              dataFolder: '/tmp/browser-recall-visual',
            };
          case 'loadSampleLibrary':
            return {
              success: true,
              listId: 'browser-recall-sample-library',
              name: 'Sample Library',
            };
          case 'removeSampleLibrary':
            return { success: true };
          case 'permanentDeleteAll': {
            const orphaned = stores.session.get('manifest:orphaned') || {
              entries: [],
            };
            const deletedKeys = (orphaned.entries || []).map(
              (entry) => entry.key,
            );
            for (const key of deletedKeys) stores.session.delete(key);
            stores.session.set('manifest:orphaned', {
              timestamp: Date.now(),
              entries: [],
            });
            return { success: true, deletedKeys };
          }
          case 'getDirectorySize':
            return { success: true, size: 4096 };
          case 'getListDisplay':
            if (readDesktopValueDelayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, readDesktopValueDelayMs),
              );
            }
            return { success: true, list: getListDisplay(request.listId) };
          case 'getPageContext':
            return { success: true, pages: getPageContext(request.slugs) };
          case 'getTimelinePages': {
            const slugs = [...stores.session.keys()]
              .filter((key) => key.startsWith('page:'))
              .map((key) => key.slice('page:'.length));
            const pages = Object.fromEntries(
              Object.entries(getPageContext(slugs)).map(
                ([slug, { page, lists, hasHighlightNotes }]) => [
                  slug,
                  {
                    page,
                    listSlugs: lists.map((list) => list.slug),
                    hasHighlightNotes,
                  },
                ],
              ),
            );
            return { success: true, pages };
          }
          case 'getHighlightHistoryPage': {
            if (highlightHistoryPageDelayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, highlightHistoryPageDelayMs),
              );
            }
            const highlights = getHighlightHistory();
            const offset = request.cursor?.offset ?? 0;
            const nextOffset = Math.min(
              offset + request.limit,
              highlights.length,
            );
            return {
              success: true,
              highlights: highlights.slice(offset, nextOffset),
              nextCursor:
                nextOffset < highlights.length
                  ? { sessionId: 1, offset: nextOffset }
                  : null,
            };
          }
          case 'getListTree': {
            const projection = getListTreeProjection();
            return { success: true, ...projection };
          }
          case 'getRecycleBin':
            return { success: true, entries: getRecycleBin() };
          case 'getSettings':
            if (getSettingsDelayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, getSettingsDelayMs),
              );
            }
            return {
              success: true,
              settings: readDesktopValue('manifest:settings'),
            };
          case 'saveSettingsKey': {
            if (request.key === saveSettingsKeyFailureKey) {
              return {
                success: false,
                error: `Could not persist ${request.key}`,
              };
            }
            const settings = readDesktopValue('manifest:settings') || {};
            settings[request.key] = request.value;
            stores.session.set('manifest:settings', settings);
            return { success: true };
          }
          case 'saveListMeta': {
            if (saveListMetaDelayMs > 0) {
              await new Promise((resolve) =>
                setTimeout(resolve, saveListMetaDelayMs),
              );
            }
            const listId = request.listId || request.slug;
            if (listId) {
              const key = `list:${listId}`;
              const entity = stores.session.get(key) || {
                slug: listId,
                pins: [],
              };
              stores.session.set(key, {
                ...entity,
                name: request.name || entity.name || listId,
              });
            } else if (request.name) {
              const slug = String(request.name)
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-|-$/g, '');
              const key = `list:${slug}`;
              stores.session.set(key, {
                slug,
                name: request.name,
                pins: [],
              });
              const order = stores.session.get('manifest:list-order') || {
                tree: [],
              };
              stores.session.set('manifest:list-order', {
                ...order,
                tree: [{ id: key, children: [] }, ...(order.tree || [])],
              });
              return { success: true, listId: slug };
            }
            return { success: true };
          }
          case 'deleteList': {
            const listId = request.listId || request.slug;
            const key = `list:${listId}`;
            const existing = stores.session.get(key) || {
              slug: listId,
              pins: [],
            };
            stores.session.set(key, {
              ...existing,
              deleted: true,
              deletedTs: Date.now(),
            });
            const order = stores.session.get('manifest:list-order') || {
              tree: [],
            };
            stores.session.set('manifest:list-order', {
              ...order,
              tree: removeListFromTree(order.tree || [], listId),
            });
            putOrphanedEntry(key);
            return { success: true };
          }
          case 'toggleListPin': {
            const listId = request.listId;
            const url = request.url;
            const pinId = url ? pageKeyForUrl(url) : null;
            if (!listId || !pinId) return { success: true };
            const key = `list:${listId}`;
            const entity = stores.session.get(key) || {
              slug: listId,
              name: listId,
              pins: [],
            };
            const pins = entity.pins || [];
            stores.session.set(key, {
              ...entity,
              pins: pins.some((pin) => pin.id === pinId)
                ? pins.filter((pin) => pin.id !== pinId)
                : [...pins, { id: pinId, pinnedAt: Date.now() }],
            });
            return { success: true };
          }
          case 'addListPins': {
            const listId = request.listId;
            if (!listId) return { success: true };
            const key = `list:${listId}`;
            const entity = stores.session.get(key) || {
              slug: listId,
              name: listId,
              pins: [],
            };
            const pins = [...(entity.pins || [])];
            const confirmedUrls = new Set();
            for (const url of request.urls || []) {
              const pinId = pageKeyForUrl(url);
              if (!pinId) continue;
              confirmedUrls.add(url);
              if (!pins.some((pin) => pin.id === pinId)) {
                pins.push({ id: pinId, pinnedAt: Date.now() });
              }
              const page = stores.session.get(pinId);
              if (page) {
                stores.session.set(pinId, {
                  ...page,
                  parentIds: [...new Set([...(page.parentIds || []), key])],
                });
              }
            }
            stores.session.set(key, { ...entity, pins });
            return {
              success: true,
              list: { slug: entity.slug, name: entity.name },
              confirmedUrls: [...confirmedUrls],
            };
          }
          case 'removeListPins': {
            const key = `list:${request.listId}`;
            const list = stores.session.get(key);
            if (!list) return { success: false, error: 'List not found' };
            const ids = new Set(request.urls.map(pageKeyForUrl));
            stores.session.set(key, {
              ...list,
              pins: list.pins.filter((pin) => !ids.has(pin.id)),
            });
            for (const id of ids) {
              const page = stores.session.get(id);
              if (page) {
                stores.session.set(id, {
                  ...page,
                  parentIds: (page.parentIds || []).filter((id) => id !== key),
                });
              }
            }
            return { success: true };
          }
          case 'updateListTree':
            function toEntityTree(nodes) {
              return (nodes || []).map((node) => ({
                id: `list:${node.slug}`,
                children: toEntityTree(node.children),
              }));
            }
            stores.session.set('manifest:list-order', {
              timestamp: Date.now(),
              tree: toEntityTree(request.tree),
            });
            return { success: true };
          case 'startWindowDrag':
          case 'openExternalUrl':
            if (request.action === 'openExternalUrl') {
              openedExternalUrls.push(request.url);
            }
            return { success: true };
          case 'toggleWindowFullscreen':
            if (fullscreenScrollResetDelayMs !== null) {
              setTimeout(() => {
                const main = document.querySelector('.main');
                if (main) main.scrollTop = 0;
                window.dispatchEvent(new Event('resize'));
              }, fullscreenScrollResetDelayMs);
            }
            return { success: true, fullscreen: true };
          default:
            return { success: true };
        }
      }

      window.__TAURI__ = {
        core: {
          async invoke(command, payload = {}) {
            if (command === 'bridge_action') {
              try {
                return await bridgeAction(payload.request);
              } catch (error) {
                throw error instanceof Error ? error.message : String(error);
              }
            }
            if (command === 'search_history_stream') {
              const request = payload.request || {};
              searchHistoryInvocations.push(clone(request));
              cancelledHistorySearches.delete(request.searchId);
              const chunks = chunksForHistorySearch(request.query);
              for (const [index, chunk] of chunks.entries()) {
                setTimeout(() => {
                  if (cancelledHistorySearches.has(request.searchId)) return;
                  emitTauriEvent('bridge-search-history', {
                    type: 'historySearchChunk',
                    searchId: request.searchId,
                    workerId: index,
                    results: chunk.results || [],
                  });
                  if (index === chunks.length - 1) {
                    emitTauriEvent('bridge-search-history', {
                      type: 'historySearchDone',
                      searchId: request.searchId,
                      success: true,
                      cancelled: false,
                      error: null,
                    });
                  }
                }, chunk.delay || 0);
              }
              if (chunks.length === 0) {
                setTimeout(() => {
                  emitTauriEvent('bridge-search-history', {
                    type: 'historySearchDone',
                    searchId: request.searchId,
                    success: true,
                    cancelled: false,
                    error: null,
                  });
                }, 0);
              }
              return { success: true, searchId: request.searchId };
            }
            if (command === 'cancel_history_search') {
              const request = payload.request || {};
              cancelledHistorySearchIds.push(request.searchId);
              cancelledHistorySearches.add(request.searchId);
              setTimeout(() => {
                emitTauriEvent('bridge-search-history', {
                  type: 'historySearchDone',
                  searchId: request.searchId,
                  success: false,
                  cancelled: true,
                  error: null,
                });
              }, 0);
              return { success: true, cancelled: true };
            }
            if (command === 'bridge_storage_get')
              return storageGet(payload.request);
            if (command === 'bridge_storage_set')
              return storageSet(payload.request);
            if (command === 'bridge_storage_remove')
              return storageRemove(payload.request);
            if (command === 'bridge_storage_clear')
              return storageClear(payload.request);
            if (command === 'bridge_storage_broadcast') return {};
            throw new Error(`Unhandled Tauri command: ${command}`);
          },
        },
        event: {
          async listen(eventName, handler) {
            const handlers = listeners.get(eventName) || [];
            handlers.push(handler);
            listeners.set(eventName, handlers);
            return () => {
              const next = (listeners.get(eventName) || []).filter(
                (candidate) => candidate !== handler,
              );
              listeners.set(eventName, next);
            };
          },
        },
      };
    },
    {
      seed,
      setupComplete: options.setupComplete ?? true,
      pairedBrowsers: options.pairedBrowsers || [],
      deleteSnapshotFails: Boolean(options.deleteSnapshotFails),
      saveSettingsKeyFailureKey: options.saveSettingsKeyFailureKey || null,
      searchHistoryResults: options.searchHistoryResults || [],
      searchHistoryChunks: options.searchHistoryChunks || null,
      searchHistoryResultsByQuery: options.searchHistoryResultsByQuery || null,
      searchNotesResultsByQuery: options.searchNotesResultsByQuery || null,
      searchSnapshotsResultsByQuery:
        options.searchSnapshotsResultsByQuery || null,
      listHistoryFilesDelayMs: options.listHistoryFilesDelayMs || 0,
      loadHistoryBatchDelayMs: options.loadHistoryBatchDelayMs || 0,
      holdInitialHistoryBatch: Boolean(options.holdInitialHistoryBatch),
      highlightHistoryPageDelayMs: options.highlightHistoryPageDelayMs || 0,
      readDesktopValueDelayMs: options.readDesktopValueDelayMs || 0,
      getSettingsDelayMs: options.getSettingsDelayMs || 0,
      resumeServiceDelayMs: options.resumeServiceDelayMs || 0,
      updateNoteDelayMs: options.updateNoteDelayMs || 0,
      saveListMetaDelayMs: options.saveListMetaDelayMs || 0,
      fullscreenScrollResetDelayMs:
        options.fullscreenScrollResetDelayMs ?? null,
      initialRoute: options.initialRoute || '',
      systemLocale: options.systemLocale || 'en',
      loginItemError: options.loginItemError || null,
      dataFolderNeedsAccess: Boolean(options.dataFolderNeedsAccess),
      desktopUpdateFailure: options.desktopUpdateFailure || null,
      appStoreBuild: options.appStoreBuild || false,
      requestAppReviewDelayMs: options.requestAppReviewDelayMs || 0,
      previewRuleMatchesByPattern: options.previewRuleMatchesByPattern || {},
    },
  );
}

async function openDesktopUi(page, desktopUrl, options = {}) {
  await page.setViewportSize({ width: 1280, height: 820 });
  await installDesktopBridgeMock(page, options);
  await page.goto(desktopUrl);
  if (!options.preserveMotion) {
    await page.addStyleTag({
      content: `
        *, *::before, *::after {
          animation-duration: 0s !important;
          transition-duration: 0s !important;
          caret-color: transparent !important;
        }
      `,
    });
  }
  await page.waitForFunction(() => document.body.dataset.ready === 'true');
  await page.evaluate(() => document.fonts?.ready);
}

async function configureDesktopVisualAssets(
  page,
  gutter,
  isolateBookFont = false,
) {
  await page.route(/\.(css|html)$/, async (route) => {
    const response = await route.fetch();
    let body = await response.text();
    // Alias the family so installed fonts cannot supply missing bundled faces.
    // Exercise every weight/style used by the captured UI: a locally installed
    // bold italic face previously hid the missing asset from WebKit tests.
    if (isolateBookFont) {
      body = body.replaceAll(
        'Gentium Book Plus',
        'Browser Recall Test Gentium Book Plus',
      );
    }
    if (gutter !== undefined && route.request().url().endsWith('/shared.css')) {
      // Force both Chromium geometries independently of macOS preferences.
      body +=
        gutter === 0
          ? '\n.main { scrollbar-width: none !important; }'
          : '\n.main { scrollbar-width: auto !important; scrollbar-color: auto !important; } .main::-webkit-scrollbar { width: 11px; }';
    }
    await route.fulfill({ response, body });
  });
}

async function desktopScreenshotName(page, name) {
  if (page.context().browser().browserType().name() !== 'chromium') return name;
  // Chromium follows macOS scrollbar preferences. A reserved gutter also
  // changes centered-sheet subpixel alignment; keep exact baselines for both.
  const gutter = await page
    .locator('.main')
    .evaluate((element) => element.offsetWidth - element.clientWidth);
  return name.replace('.png', `-gutter-${gutter}px.png`);
}

async function commitDesktopSearch(page, query) {
  const input = page.locator('#searchDraftInput');
  await input.fill(query);
  await input.press('Enter');
}

function denseHighlightHistoryFixtures(now, count = 24) {
  const url = 'https://example.com/dense-highlight-history';
  const pageSlug = generateSlugFromUrl(url);
  const noteSlugs = Array.from(
    { length: count },
    (_, index) => `dense-highlight-${index}`,
  );
  const extraSession = {
    [`page:${pageSlug}`]: {
      slug: pageSlug,
      url,
      title: 'Dense highlight history',
      parentIds: [],
      childIds: noteSlugs.map((slug) => `note:${slug}`),
      timestamps: { 'test-device': now },
      createdAt: now,
      visitDates: [],
      scrollDepth: null,
      timeOnPage: null,
      user_title: null,
      likes: null,
    },
  };
  const historyEntries = noteSlugs.map((slug, index) => {
    const excerpt = [`Stable quote ${String(index).padStart(2, '0')}`];
    const note = `Stable note ${String(index).padStart(2, '0')}`;
    extraSession[`note:${slug}`] = {
      slug,
      excerpt,
      cssPath: ['main > p'],
      note,
      url,
      deleted: false,
    };
    return {
      action: 'create_note',
      timestamp: now - index * 60_000,
      url,
      path: `objects/notes/${slug}.json`,
      title: 'Dense highlight history',
      excerpt,
      note,
      cssPath: ['main > p'],
    };
  });
  return { extraSession, historyEntries, noteSlugs };
}

async function highlightHistoryViewportState(page, noteSlug) {
  return page.evaluate((slug) => {
    const main = document.querySelector('.main');
    const anchor = document.querySelector(
      `.highlight-history-entry[data-note-slug="${slug}"]`,
    );
    return {
      scrollTop: main.scrollTop,
      anchorTop: anchor?.getBoundingClientRect().top ?? null,
      entries: [...document.querySelectorAll('.highlight-history-entry')].map(
        (entry) => ({
          slug: entry.dataset.noteSlug,
          excerpt: entry.querySelector('.detail-note-excerpt')?.textContent,
          note: entry.querySelector('.detail-note-content')?.textContent || '',
        }),
      ),
    };
  }, noteSlug);
}

async function expectNoHistorySearchDuringVisibilityRefresh(
  page,
  expectedSearchCount,
  action,
) {
  const loadBatchCountBefore = await page.evaluate(() =>
    window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
  );
  await action();
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
      ),
    )
    .toBeGreaterThan(loadBatchCountBefore);
  expect(
    await page.evaluate(() =>
      window.__desktopVisualHarness.searchHistoryInvocationCount(),
    ),
  ).toBe(expectedSearchCount);
}

async function holdNextTimelineHistoryBatch(page) {
  await page.waitForFunction(() => {
    const main = document.querySelector('.main');
    const scroller = document.getElementById('relatedResults')._virtualScroller;
    return (
      scroller?._topLockFrames === 0 && main.scrollHeight > main.clientHeight
    );
  });
  const scrollTop = await page.evaluate(() => {
    window.__desktopVisualHarness.holdNextHistoryBatch();
    const main = document.querySelector('.main');
    main.scrollTop = main.scrollHeight;
    return main.scrollTop;
  });
  expect(scrollTop).toBeGreaterThan(0);
}

test.describe('desktop visual regression', () => {
  test('CJK glyphs fall through the product fonts to the system UI font', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        localeOverride: 'zh-CN',
      });

      const fontStacks = await page.evaluate(() => {
        const styles = getComputedStyle(document.documentElement);
        return {
          body: styles.getPropertyValue('--font-body').trim(),
          display: styles.getPropertyValue('--font-display').trim(),
          highlights: styles
            .getPropertyValue('--highlight-history-font')
            .trim(),
        };
      });

      expect(fontStacks.body).toMatch(/^['"]Nunito['"],\s*system-ui,/);
      expect(fontStacks.display).toMatch(/^['"]Fraunces['"],\s*system-ui,/);
      expect(fontStacks.highlights).toMatch(
        /^['"]Gentium Book Plus['"],\s*system-ui,/,
      );
    });
  });

  test('first-run onboarding keeps the warm desktop visual language', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: false,
        colorScheme: 'amber',
      });
      await expect(page).toHaveScreenshot('desktop-onboarding-amber.png', {
        fullPage: true,
        animations: 'disabled',
        maxDiffPixelRatio: 0.01,
      });
      await expect(
        page.getByRole('checkbox', {
          name: 'Launch Browser Recall when you log in',
        }),
      ).not.toBeChecked();
      await expect(
        page
          .locator('#onboarding')
          .getByRole('link', { name: 'Chrome Web Store' }),
      ).toHaveCount(0);
      await page.getByRole('link', { name: 'Privacy Policy' }).click();
    });
  });

  test('an empty library offers bookmarks, sample content and optional browser setup', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      const sampleListId = 'browser-recall-sample-library';
      await openDesktopUi(page, desktopUrl, {
        setupComplete: false,
        historyEntries: [],
        extraSession: {
          [`list:${sampleListId}`]: {
            slug: sampleListId,
            name: 'Sample Library',
            pins: [],
            rules: [],
            deleted: false,
          },
        },
      });
      await page.getByRole('button', { name: 'Choose Data Folder' }).click();
      await page.getByRole('button', { name: 'Get Started' }).click();
      const starter = page.locator('.empty-timeline');
      await expect(
        starter.getByRole('heading', { name: 'Start your library' }),
      ).toBeVisible();
      await starter.getByRole('button', { name: 'Import Bookmarks' }).click();
      await expect(page.locator('#bookmarkFileInput')).toBeFocused();
      await page.locator('#settingsClose').click();
      await starter.getByRole('button', { name: 'Connect a Browser' }).click();
      const chromeStore = page.getByRole('link', { name: 'Chrome Web Store' });
      const firefoxStore = page.getByRole('link', { name: 'Firefox Add-ons' });
      await expect(chromeStore).toHaveAttribute(
        'href',
        'https://chromewebstore.google.com/detail/bgghgkobpfgcinpjjeeconciefclpdgp',
      );
      await expect(firefoxStore).toHaveAttribute(
        'href',
        'https://addons.mozilla.org/firefox/addon/browser-recall-connector/',
      );
      await firefoxStore.click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.openedExternalUrls(),
          ),
        )
        .toEqual([
          'https://addons.mozilla.org/firefox/addon/browser-recall-connector/',
        ]);
      await page.locator('#settingsClose').click();
      await starter.getByRole('button', { name: 'Try Sample Library' }).click();
      await expect(page.locator('#mainTitle')).toHaveText('Sample Library');
      await page.getByRole('button', { name: 'Remove Sample Library' }).click();
      await expect(starter).toBeVisible();
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.bridgeActionInvocations(),
        ),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ action: 'loadSampleLibrary' }),
          expect.objectContaining({ action: 'removeSampleLibrary' }),
        ]),
      );
    });
  });

  test('setup asks for a folder again when the saved permission is unavailable', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: false,
        dataFolderNeedsAccess: true,
      });
      await expect(page.locator('#onboardingDirStatus')).toHaveText(
        'Choose your data folder again to restore access.',
      );
      await expect(page.getByRole('button', { name: 'Continue' })).toBeHidden();
    });
  });

  test('Settings opens the privacy policy in the browser', async ({ page }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, { setupComplete: true });
      await page.locator('#settingsBtn').click();
      const privacyLink = page.getByRole('link', { name: 'Privacy Policy' });
      await expect(
        page.locator('.modal-group-label .hint-icon + a'),
      ).toHaveAccessibleName('Privacy Policy');
      const [helpStyle, privacyStyle] = await page
        .locator('.data-heading')
        .locator('.hint-icon, a')
        .evaluateAll((controls) =>
          controls.map((control) => ({
            height: control.getBoundingClientRect().height,
            backgroundColor: getComputedStyle(control).backgroundColor,
          })),
        );
      expect(privacyStyle).toEqual(helpStyle);
      await privacyLink.click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.openedExternalUrls(),
          ),
        )
        .toEqual([
          'https://github.com/tabokie/browser-recall/blob/main/docs/PRIVACY.md',
        ]);
    });
  });

  test('main shell keeps amber styling and exposes only supported color schemes', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });
      await expect(page.locator('[data-scheme="rose"]')).toHaveCount(0);
      const heroButtons = page.locator(
        '.sidebar-hero-nav .sidebar-hero-button',
      );
      await expect(heroButtons).toHaveCount(2);
      await expect(page.locator('#exploreBtn .sidebar-hero-label')).toHaveText(
        'Timeline',
      );
      await expect(
        page.locator('#highlightsHistoryBtn .sidebar-hero-label'),
      ).toHaveText('Book');
      await expect(page).toHaveScreenshot('desktop-main-amber.png', {
        fullPage: true,
        animations: 'disabled',
        maxDiffPixelRatio: 0.01,
      });
    });
  });

  test('sidebar destinations and list tree use calm navigation affordances', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        preserveMotion: true,
      });

      const heroDeck = page.locator('.sidebar-hero-nav');
      const timeline = page.locator('#exploreBtn');
      const book = page.locator('#highlightsHistoryBtn');
      const geometry = await heroDeck.evaluate((deck) => {
        const buttons = [...deck.querySelectorAll('.sidebar-hero-button')];
        const columns = getComputedStyle(deck)
          .gridTemplateColumns.split(' ')
          .filter(Boolean);
        return {
          columns: columns.length,
          buttonHeights: buttons.map((button) =>
            Math.round(button.getBoundingClientRect().height),
          ),
          buttonRadii: buttons.map((button) =>
            Number.parseFloat(getComputedStyle(button).borderRadius),
          ),
          buttonBorderWidths: buttons.map((button) =>
            Number.parseFloat(getComputedStyle(button).borderWidth),
          ),
          transformTransitions: buttons.map((button) =>
            getComputedStyle(button).transitionProperty.includes('transform'),
          ),
          colorTransitions: buttons.map((button) =>
            getComputedStyle(button)
              .transitionProperty.split(',')
              .map((property) => property.trim())
              .includes('color'),
          ),
          deckBackground: getComputedStyle(deck).backgroundImage,
          deckBorderWidth: getComputedStyle(deck).borderTopWidth,
          deckFilter:
            getComputedStyle(deck).backdropFilter ||
            getComputedStyle(deck).webkitBackdropFilter,
          leftAlignedContents: buttons.every((button) => {
            const style = getComputedStyle(button);
            return (
              style.display === 'flex' &&
              style.alignItems === 'center' &&
              style.justifyContent === 'flex-start'
            );
          }),
          sheenRemoved: buttons.every(
            (button) =>
              getComputedStyle(button, '::before').backgroundImage === 'none',
          ),
        };
      });
      expect(geometry).toEqual({
        columns: 1,
        buttonHeights: [36, 36],
        buttonRadii: [9999, 9999],
        buttonBorderWidths: [0, 0],
        transformTransitions: [false, false],
        colorTransitions: [true, true],
        deckBackground: 'none',
        deckBorderWidth: '0px',
        deckFilter: 'none',
        leftAlignedContents: true,
        sheenRemoved: true,
      });
      await expect(timeline).toHaveClass(/active/);
      await expect(book).not.toHaveClass(/active/);
      await expect(timeline.locator('.hero-timeline-node')).toHaveCount(3);
      await expect(book.locator('.hero-book-page')).toHaveCount(2);

      const research = page.locator('.sidebar-item[data-list-id="research"]');
      const design = page.locator('.sidebar-item[data-list-id="design"]');
      const reading = page.locator('.sidebar-item[data-list-id="reading"]');
      const researchToggle = research.locator('.fold-toggle');
      await expect(researchToggle).toHaveAttribute('aria-label', 'Collapse');
      await expect(researchToggle).toHaveAttribute('aria-expanded', 'true');
      expect(
        await researchToggle.evaluate((button) => ({
          text: button.textContent.trim(),
          horizontalStroke: getComputedStyle(button, '::before').content,
          verticalStrokeOpacity: getComputedStyle(button, '::after').opacity,
        })),
      ).toEqual({
        text: '',
        horizontalStroke: '""',
        verticalStrokeOpacity: '0',
      });
      await expect(research.locator('.list-leaf-dot')).toHaveCount(0);
      await expect(design.locator('.list-leaf-dot')).toHaveCount(1);
      await expect(design.locator('.fold-toggle')).toHaveCount(0);
      await expect(reading.locator('.list-leaf-dot')).toHaveCount(1);
      await expect(page.locator('#settingsBtn svg')).toHaveCSS('width', '16px');
      await expect(page.locator('#settingsBtn svg')).toHaveCSS(
        'height',
        '16px',
      );
      expect(
        await design.locator('.list-leaf-dot').evaluate((marker) => {
          const dot = getComputedStyle(marker, '::before');
          const foldToggle = document.querySelector('.fold-toggle');
          return {
            backgroundColor: dot.backgroundColor,
            borderStyle: dot.borderTopStyle,
            borderWidth: dot.borderTopWidth,
            width: dot.width,
            height: dot.height,
            markerMatchesToggle:
              dot.borderTopColor === getComputedStyle(foldToggle).color,
          };
        }),
      ).toEqual({
        backgroundColor: 'rgba(0, 0, 0, 0)',
        borderStyle: 'solid',
        borderWidth: '1px',
        width: '4px',
        height: '4px',
        markerMatchesToggle: true,
      });

      await researchToggle.click();
      await expect(researchToggle).toHaveAttribute('aria-label', 'Expand');
      await expect(researchToggle).toHaveAttribute('aria-expanded', 'false');
      await expect
        .poll(() =>
          researchToggle.evaluate(
            (button) => getComputedStyle(button, '::after').opacity,
          ),
        )
        .toBe('1');
      await expect(
        page.locator('.sidebar-children[data-parent-slug="research"]'),
      ).toBeHidden();
      await researchToggle.click();
      await expect
        .poll(() =>
          researchToggle.evaluate(
            (button) => getComputedStyle(button, '::after').opacity,
          ),
        )
        .toBe('0');
      await expect(
        page.locator('.sidebar-children[data-parent-slug="research"]'),
      ).toBeVisible();

      await book.hover();
      await expect
        .poll(() =>
          book.evaluate((button) => {
            const matrix = new DOMMatrixReadOnly(
              getComputedStyle(button).transform,
            );
            return Math.round(matrix.f * 10) / 10;
          }),
        )
        .toBe(0);
      await expect
        .poll(() => book.evaluate((button) => getComputedStyle(button).color))
        .toBe('rgb(53, 40, 32)');

      const bookBox = await book.boundingBox();
      expect(bookBox).not.toBeNull();
      await page.mouse.move(
        bookBox.x + bookBox.width / 2,
        bookBox.y + bookBox.height / 2,
      );
      await page.mouse.down();
      await expect
        .poll(() =>
          book.evaluate((button) => {
            const matrix = new DOMMatrixReadOnly(
              getComputedStyle(button).transform,
            );
            return Math.round(matrix.a * 1000) / 1000;
          }),
        )
        .toBe(1);
      await page.mouse.up();

      await expect(book).toHaveClass(/active/);
      await expect(timeline).not.toHaveClass(/active/);
      await expect(page.locator('#mainTitle')).toHaveText('Book');
      await expect
        .poll(() =>
          book.evaluate((button) => {
            const matrix = new DOMMatrixReadOnly(
              getComputedStyle(button).transform,
            );
            return Math.round(matrix.f * 10) / 10;
          }),
        )
        .toBe(0);
      await expect(heroDeck).toHaveScreenshot(
        'desktop-sidebar-hero-book-active-amber.png',
        {
          animations: 'disabled',
        },
      );

      await page.evaluate(() =>
        document.documentElement.setAttribute('data-color-scheme', 'mono'),
      );
      await expect
        .poll(() =>
          heroDeck.evaluate((deck) => {
            const button = deck.querySelector('.sidebar-hero-button');
            const deckStyle = getComputedStyle(deck);
            const buttonStyle = getComputedStyle(button);
            return {
              deckBackground: deckStyle.backgroundImage,
              deckBorder: deckStyle.borderTopWidth,
              buttonHeight: Math.round(button.getBoundingClientRect().height),
              buttonBorder: buttonStyle.borderTopWidth,
              buttonShadow: buttonStyle.boxShadow,
              labelTransform: getComputedStyle(
                button.querySelector('.sidebar-hero-label'),
              ).textTransform,
            };
          }),
        )
        .toEqual({
          deckBackground: 'none',
          deckBorder: '0px',
          buttonHeight: 36,
          buttonBorder: '0px',
          buttonShadow: 'none',
          labelTransform: 'none',
        });

      await expect(heroDeck).toHaveScreenshot(
        'desktop-sidebar-hero-book-active-mono.png',
        {
          animations: 'disabled',
        },
      );

      await page
        .locator('.sidebar')
        .evaluate((sidebar) => (sidebar.style.width = '200px'));
      await expect
        .poll(() =>
          heroDeck.evaluate((deck) => ({
            columns: getComputedStyle(deck)
              .gridTemplateColumns.split(' ')
              .filter(Boolean).length,
            heights: [...deck.querySelectorAll('.sidebar-hero-button')].map(
              (button) => Math.round(button.getBoundingClientRect().height),
            ),
          })),
        )
        .toEqual({ columns: 1, heights: [36, 36] });

      await page.emulateMedia({ reducedMotion: 'reduce' });
      expect(
        await timeline.evaluate((button) => ({
          buttonDurations: getComputedStyle(button)
            .transitionDuration.split(',')
            .map((duration) => duration.trim()),
          iconDurations: getComputedStyle(
            button.querySelector('.sidebar-hero-icon'),
          )
            .transitionDuration.split(',')
            .map((duration) => duration.trim()),
        })),
      ).toEqual({
        buttonDurations: ['0.001s', '0.001s', '0.001s'],
        iconDurations: ['0.001s'],
      });
    });
  });

  for (const colorScheme of ['amber', 'mono']) {
    test(`selected sidebar list markers share a foreground in ${colorScheme} @webkit`, async ({
      page,
    }, testInfo) => {
      const pinnedUrl = 'https://example.com/mono-selected-list';
      const pinnedSlug = generateSlugFromUrl(pinnedUrl);

      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          setupComplete: true,
          colorScheme,
          extraSession: {
            'list:design': {
              slug: 'design',
              name: 'Design references',
              pins: [
                {
                  id: pageKey(pinnedSlug),
                  pinnedAt: Date.now(),
                  source: null,
                },
              ],
            },
            [pageKey(pinnedSlug)]: {
              slug: pinnedSlug,
              url: pinnedUrl,
              title: 'Mono selected list',
            },
          },
        });

        const design = page.locator('.sidebar-item[data-list-id="design"]');
        const research = page.locator('.sidebar-item[data-list-id="research"]');
        const toggle = research.locator('.fold-toggle');

        for (const theme of ['light', 'dark']) {
          await page.evaluate(
            (theme) =>
              document.documentElement.setAttribute('data-theme', theme),
            theme,
          );
          await design.evaluate((item) => item.click());
          await expect(design).toHaveClass(/active/);
          await expect(design.locator('.pin-count')).toHaveText('1');
          const { foreground, marker, count } = await design.evaluate(
            (item) => ({
              foreground: getComputedStyle(item).color,
              marker: getComputedStyle(
                item.querySelector('.list-leaf-dot'),
                '::before',
              ).borderTopColor,
              count: getComputedStyle(item.querySelector('.pin-count')).color,
            }),
          );
          expect(marker).toBe(foreground);
          expect(count).toBe(foreground);
          if (colorScheme === 'mono') {
            expect(foreground).toBe(
              theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(26, 26, 26)',
            );
          }

          await research.locator('.label').click();
          await expect(research).toHaveClass(/active/);
          for (const expanded of [true, false]) {
            await expect(toggle).toHaveAttribute(
              'aria-expanded',
              String(expanded),
            );
            const strokes = await toggle.evaluate((button) => [
              getComputedStyle(button, '::before').backgroundColor,
              getComputedStyle(button, '::after').backgroundColor,
            ]);
            if (strokes.some((color) => color !== marker)) {
              await research.screenshot({
                path: testInfo.outputPath(`selected-list-marker-${theme}.png`),
              });
            }
            expect(strokes).toEqual([marker, marker]);
            await toggle.click();
          }
        }
      });
    });
  }

  test('timeline selection paints before timeline content rendering starts @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        preserveMotion: true,
      });

      await page.locator('#highlightsHistoryBtn').click();
      await expect(page.locator('#listLayout')).not.toHaveClass(/visible/);

      await page.evaluate(() => {
        const timeline = document.getElementById('exploreBtn');
        const listLayout = document.getElementById('listLayout');
        const badge = timeline.querySelector('.explore-badge');
        badge.animate([{ opacity: 0.99 }, { opacity: 1 }], {
          duration: 1000,
          easing: 'linear',
        });
        badge.animate([{ transform: 'none' }, { transform: 'scale(1)' }], {
          duration: 1000,
          iterations: Infinity,
        });
        window.__timelineLayoutStartState = new Promise((resolve) => {
          const observer = new MutationObserver(() => {
            if (!listLayout.classList.contains('visible')) return;
            observer.disconnect();
            const animations = timeline.getAnimations({ subtree: true });
            const icon = timeline.querySelector('.sidebar-hero-icon');
            const isActivationTransition = (animation) => {
              if (!(animation instanceof CSSTransition)) return false;
              const target = animation.effect?.target;
              return (
                (target === timeline &&
                  ['background-color', 'box-shadow', 'color'].includes(
                    animation.transitionProperty,
                  )) ||
                (target === icon && animation.transitionProperty === 'color')
              );
            };
            resolve({
              unfinishedActivationTransitionCount: animations.filter(
                (animation) =>
                  isActivationTransition(animation) &&
                  animation.playState !== 'finished',
              ).length,
              unfinishedUnrelatedFiniteAnimationCount: animations.filter(
                (animation) =>
                  !isActivationTransition(animation) &&
                  Number.isFinite(
                    animation.effect?.getComputedTiming().endTime,
                  ) &&
                  animation.playState !== 'finished',
              ).length,
              unfinishedInfiniteAnimationCount: animations.filter(
                (animation) =>
                  animation.effect?.getComputedTiming().endTime === Infinity &&
                  animation.playState !== 'finished',
              ).length,
            });
          });
          observer.observe(listLayout, {
            attributes: true,
            attributeFilter: ['class'],
          });
        });
        window.__timelineFirstPaintState = new Promise((resolve) => {
          timeline.addEventListener(
            'click',
            () => {
              requestAnimationFrame(() => {
                setTimeout(() => {
                  resolve({
                    timelineActive: timeline.classList.contains('active'),
                    bookActive: document
                      .getElementById('highlightsHistoryBtn')
                      .classList.contains('active'),
                    resultsVisible:
                      getComputedStyle(
                        document.getElementById('resultsWrapper'),
                      ).display !== 'none',
                    timelineLayoutStarted: document
                      .getElementById('listLayout')
                      .classList.contains('visible'),
                    buttonAnimatesColor: getComputedStyle(timeline)
                      .transitionProperty.split(',')
                      .map((property) => property.trim())
                      .includes('color'),
                    iconAnimatesColor: getComputedStyle(
                      timeline.querySelector('.sidebar-hero-icon'),
                    )
                      .transitionProperty.split(',')
                      .map((property) => property.trim())
                      .includes('color'),
                    buttonTransitionDurations: getComputedStyle(timeline)
                      .transitionDuration.split(',')
                      .map((duration) => duration.trim()),
                    iconTransitionDurations: getComputedStyle(
                      timeline.querySelector('.sidebar-hero-icon'),
                    )
                      .transitionDuration.split(',')
                      .map((duration) => duration.trim()),
                    labelFontWeight: getComputedStyle(
                      timeline.querySelector('.sidebar-hero-label'),
                    ).fontWeight,
                  });
                }, 0);
              });
            },
            { once: true },
          );
        });
      });
      await page.locator('#exploreBtn').click();
      const firstPaintState = await page.evaluate(
        () => window.__timelineFirstPaintState,
      );

      expect(firstPaintState).toEqual({
        timelineActive: true,
        bookActive: false,
        resultsVisible: true,
        timelineLayoutStarted: false,
        buttonAnimatesColor: true,
        iconAnimatesColor: true,
        buttonTransitionDurations: ['0.14s', '0.14s', '0.14s'],
        iconTransitionDurations: ['0.14s'],
        labelFontWeight: '500',
      });
      await expect(page.locator('#listLayout')).toHaveClass(/visible/);
      expect(
        await page.evaluate(() => window.__timelineLayoutStartState),
      ).toEqual({
        unfinishedActivationTransitionCount: 0,
        unfinishedUnrelatedFiniteAnimationCount: 1,
        unfinishedInfiniteAnimationCount: 1,
      });
    });
  });

  test('list projection failures show the native error instead of a substitution token', async ({
    page,
  }) => {
    const missingPageSlug = 'missing-hubs-page';
    const projectionError =
      'list research pin page:missing-hubs-page references a missing entity';

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        appStoreBuild: true,
        extraSession: {
          'list:research': {
            slug: 'research',
            name: 'Hubs',
            pins: [
              {
                id: `page:${missingPageSlug}`,
                pinnedAt: Date.now(),
                source: null,
              },
            ],
            rules: [],
          },
        },
      });

      const now = Date.now();
      await page.clock.install({ time: new Date(now) });
      await page.clock.pauseAt(new Date(now + 1000));
      await page.locator('.sidebar-item[data-list-id="research"]').click();

      await expect(page.locator('#mainTitle')).toHaveText('Hubs');
      await expect(page.locator('#relatedResults')).toContainText(
        `Error: ${projectionError}`,
      );
      await expect(page.locator('#relatedResults')).not.toContainText('$1');
      await page.clock.runFor(5000);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.reviewPresentations(),
        ),
      ).toHaveLength(0);
    });
  });

  test('native startup paint check waits for delayed paused webview and rejects a blank window @webkit', async ({
    page,
  }, testInfo) => {
    test.skip(
      process.platform !== 'darwin',
      'Uses the native smoke BMP conversion',
    );
    await page.setViewportSize({ width: 980, height: 680 });
    await serveDesktopUi(async (desktopUrl) => {
      await installDesktopBridgeMock(page, {
        setupComplete: true,
        extraSession: {
          serviceError: {
            code: 'daemon_start_failed',
            message:
              'Failed to start Browser Recall daemon: missing field referrerUrl',
          },
        },
      });
      await page.goto('about:blank');
      await page.addStyleTag({ content: 'html { background: white; }' });
      let captures = 0;
      let blankBitmap;
      let navigation;
      const capture = async () => {
        const png = testInfo.outputPath('startup.png');
        const bmp = testInfo.outputPath('startup.bmp');
        await page.screenshot({ path: png, omitBackground: true });
        execFileSync('/usr/bin/sips', [
          '-s',
          'format',
          'bmp',
          png,
          '--out',
          bmp,
        ]);
        const bitmap = fs.readFileSync(bmp);
        if (++captures === 1) {
          blankBitmap = bitmap;
          navigation = page.goto(desktopUrl);
        }
        return bitmap;
      };
      try {
        await waitForWebviewPainted(capture);
        expect(captures).toBeGreaterThan(1);
        await expect(page.locator('#serviceErrorBanner')).toBeVisible();
        await expect(page.locator('#serviceErrorMessage')).toContainText(
          'missing field referrerUrl',
        );
        await expect(page.locator('#serviceErrorResumeBtn')).toBeVisible();
        const actions = await page.evaluate(() =>
          window.__desktopVisualHarness
            .bridgeActionInvocations()
            .map((request) => request.action),
        );
        expect(actions).not.toContain('getSettings');
        expect(actions).not.toContain('listHistoryFiles');
        await expect(
          waitForWebviewPainted(() => blankBitmap, {
            timeoutMs: 50,
            pollIntervalMs: 10,
          }),
        ).rejects.toThrow('Desktop webview remained blank after startup');
      } finally {
        await navigation;
      }
    });
  });

  test('service error message can be selected and copied', async ({
    context,
    page,
  }) => {
    const errorMessage =
      '/Users/xyt/browser-data/logs/device/2026-02-10.jsonl: missing field `referrerUrl`';

    await serveDesktopUi(async (desktopUrl) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: new URL(desktopUrl).origin,
      });
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        extraSession: {
          serviceError: {
            code: 'daemon_start_failed',
            message: errorMessage,
          },
        },
      });

      const titlebarSpace = await page
        .locator('html')
        .evaluate((element) =>
          Number.parseFloat(
            getComputedStyle(element).getPropertyValue(
              '--desktop-titlebar-space',
            ),
          ),
        );
      const banner = page.locator('#serviceErrorBanner');
      const bannerBox = await banner.boundingBox();
      expect(bannerBox?.y).toBeGreaterThanOrEqual(titlebarSpace);

      const message = page.locator('#serviceErrorMessage');
      await expect(message).toHaveText(errorMessage);
      await message.click({ clickCount: 3 });
      await expect
        .poll(() =>
          page.evaluate(() => (getSelection()?.toString() || '').trim()),
        )
        .toBe(errorMessage);

      await page.keyboard.press('Meta+C');
      await expect
        .poll(() =>
          page.evaluate(async () =>
            (await navigator.clipboard.readText()).trim(),
          ),
        )
        .toBe(errorMessage);
    });
  });

  test('service error resume button sends the desktop resume command', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        resumeServiceDelayMs: 10_000,
        extraSession: {
          serviceError: {
            code: 'daemon_start_failed',
            message: 'Daemon startup failed',
          },
        },
      });

      await page.locator('#serviceErrorResumeBtn').click();

      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .some((request) => request.action === 'resumeService'),
          ),
        )
        .toBe(true);
    });
  });

  test('main shell and search panel keep their width before initial history data finishes loading @webkit', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 80 }, (_, index) => ({
      url: `https://example.com/loading-width-${index}`,
      title: `Loading width ${index}`,
      timestamp: now - index * 60_000,
      deviceId: 'device-a',
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await page.setViewportSize({ width: 1280, height: 820 });
      await installDesktopBridgeMock(page, {
        setupComplete: true,
        colorScheme: 'amber',
        holdInitialHistoryBatch: true,
        historyEntries,
      });
      await page.goto(desktopUrl);

      // Keep the loading state observable regardless of runner scheduling.
      await expect(page.locator('#searchDraftInput')).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
          ),
        )
        .toBe(1);
      expect(
        await page.evaluate(() => ({
          opacity: getComputedStyle(document.documentElement).opacity,
          ready: document.body.dataset.ready === 'true',
        })),
      ).toEqual({ opacity: '1', ready: false });
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await expect(page.locator('.main')).toHaveCSS(
        'scrollbar-gutter',
        'stable',
      );

      const measureMainWidth = () =>
        page.evaluate(() => {
          const main = document.querySelector('.main');
          const search = document.getElementById('searchDraftControl');
          return {
            mainClientWidth: main.clientWidth,
            searchRight: Math.round(search.getBoundingClientRect().right),
          };
        });
      const loadingWidth = await measureMainWidth();

      await page.evaluate(() =>
        window.__desktopVisualHarness.releaseHeldHistoryBatch(),
      );
      await expect(page.locator('body')).toHaveAttribute('data-ready', 'true');
      await expect(page.locator('#relatedResults .result-row')).not.toHaveCount(
        0,
      );
      expect(await measureMainWidth()).toEqual(loadingWidth);
    });
  });

  test('main shell and search panel render before daemon settings finish loading', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await page.setViewportSize({ width: 1280, height: 820 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await installDesktopBridgeMock(page, {
        setupComplete: true,
        colorScheme: 'amber',
        getSettingsDelayMs: 3000,
        localeOverride: 'es',
        omitSessionTheme: true,
      });
      await page.goto(desktopUrl);

      await expect
        .poll(
          () =>
            page.evaluate(
              () => getComputedStyle(document.documentElement).opacity,
            ),
          { timeout: 1000 },
        )
        .toBe('1');
      await expect
        .poll(
          () => page.evaluate(() => document.documentElement.dataset.theme),
          { timeout: 1000 },
        )
        .toBe('light');
      await expect(page.locator('#searchDraftInput')).toBeVisible({
        timeout: 1000,
      });
      await page.locator('#highlightsHistoryBtn').click();
      await expect(page.locator('#highlightsHistoryBtn')).toHaveClass(/active/);
      await expect(page.locator('#mainTitle')).toHaveText('Book');

      await page.waitForFunction(() => document.body.dataset.ready === 'true', {
        timeout: 7000,
      });
      await expect(page.locator('#highlightsHistoryBtn')).toHaveClass(/active/);
      await expect(
        page.locator('#highlightsHistoryBtn .sidebar-hero-label'),
      ).toHaveText('Libro');
      await expect(page.locator('#mainTitle')).toHaveText('Libro');
    });
  });

  test('startup shell routes apply before initial history data finishes loading', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await page.setViewportSize({ width: 1280, height: 820 });
      await installDesktopBridgeMock(page, {
        setupComplete: true,
        colorScheme: 'amber',
        initialRoute: 'settings',
        loadHistoryBatchDelayMs: 3000,
      });
      await page.goto(desktopUrl);

      await expect(page.locator('#settingsModal.open')).toBeVisible({
        timeout: 1000,
      });
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
        ),
      ).toBeGreaterThan(0);
    });
  });

  test('failed settings writes surface the platform error and restore daemon state', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        initialRoute: 'settings',
        saveSettingsKeyFailureKey: 'captureSnapshotVideo',
      });

      const toggle = page.locator('#captureSnapshotVideo');
      await expect(toggle).not.toBeChecked();
      await toggle.locator('..').click();

      await expect(page.locator('#errorBubble')).toContainText(
        'Could not persist captureSnapshotVideo',
      );
      await expect(toggle).not.toBeChecked();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.sessionValue('manifest:settings'),
          ),
        )
        .toMatchObject({ captureSnapshotVideo: false });
    });
  });

  test('fullscreen shell keeps the same sidebar titlebar spacing', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });
      await expect(page.locator('.sidebar')).toHaveCSS('margin-top', '38px');
      await expect(page).toHaveScreenshot(
        'desktop-main-fullscreen-consistent-amber.png',
        {
          fullPage: true,
          animations: 'disabled',
          maxDiffPixelRatio: 0.01,
        },
      );
    });
  });

  test('entering fullscreen preserves the main scroll position', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(Date.now(), 60);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        ...fixtures,
        fullscreenScrollResetDelayMs: 50,
      });
      await page.locator('#highlightsHistoryBtn').click();
      await expect(
        page.locator('#results .highlight-history-entry'),
      ).toHaveCount(60);

      const before = await page.locator('.main').evaluate((main) => {
        main.scrollTop = 640;
        return main.scrollTop;
      });
      expect(before).toBeGreaterThan(0);

      const mainBox = await page.locator('.main').boundingBox();
      await page.mouse.dblclick(mainBox.x + mainBox.width / 2, 10);

      await expect
        .poll(
          () =>
            page.evaluate(() =>
              window.__desktopVisualHarness
                .bridgeActionInvocations()
                .some((request) => request.action === 'toggleWindowFullscreen'),
            ),
          { timeout: 1000 },
        )
        .toBe(true);
      await page.waitForTimeout(450);
      expect(
        await page.locator('.main').evaluate((main) => main.scrollTop),
      ).toBe(before);
    });
  });

  test('loading the next async highlight-history page preserves existing Justif DOM', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(
      Date.UTC(2026, 6, 30, 12),
      101,
    );
    const firstLoadedSlug = fixtures.noteSlugs[99];
    for (const [index, noteSlug] of fixtures.noteSlugs.entries()) {
      const excerpt = [
        `Stable quote ${index} keeps enough words in this paragraph to exercise the managed line-breaking layout across multiple compact lines of the paper.`,
      ];
      fixtures.historyEntries[index].excerpt = excerpt;
      fixtures.extraSession[`note:${noteSlug}`].excerpt = excerpt;
    }

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        ...fixtures,
      });
      const releaseContinuation = await holdHighlightHistoryContinuation(page);
      await page.locator('#highlightsHistoryBtn').click();

      const entries = page.locator('#results .highlight-history-entry');
      await expect(entries).toHaveCount(100);
      const segmentSelector = `.highlight-history-entry[data-note-slug="${firstLoadedSlug}"] .detail-note-excerpt .justif-seg`;
      await expect(page.locator(segmentSelector).first()).toBeVisible();
      await page.evaluate((selector) => {
        globalThis.__firstHighlightHistoryJustifSegment =
          document.querySelector(selector);
      }, segmentSelector);

      await releaseContinuation();
      await expect(entries).toHaveCount(101);
      expect(
        await page.evaluate((selector) => {
          const previous = globalThis.__firstHighlightHistoryJustifSegment;
          return (
            previous?.isConnected === true &&
            previous === document.querySelector(selector)
          );
        }, segmentSelector),
      ).toBe(true);
    });
  });

  test('book paints immediately and loads every highlight-history page without scrolling', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(Date.now(), 205);

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        ...fixtures,
      });

      const releaseContinuation = await holdHighlightHistoryContinuation(page);
      await page.locator('#highlightsHistoryBtn').click();

      await expect(
        page.locator('#results > .highlight-history-list'),
      ).toBeVisible({ timeout: 500 });
      const entries = page.locator('#results .highlight-history-entry');
      await expect(entries).toHaveCount(100);
      await releaseContinuation();
      await expect(entries).toHaveCount(205);

      const requests = await page.evaluate(() =>
        window.__desktopVisualHarness
          .bridgeActionInvocations()
          .filter((request) => request.action === 'getHighlightHistoryPage'),
      );
      expect(requests).toEqual([
        { action: 'getHighlightHistoryPage', cursor: null, limit: 100 },
        {
          action: 'getHighlightHistoryPage',
          cursor: { sessionId: 1, offset: 100 },
          limit: 100,
        },
        {
          action: 'getHighlightHistoryPage',
          cursor: { sessionId: 1, offset: 200 },
          limit: 100,
        },
      ]);
      expect(
        await page.locator('.main').evaluate((main) => main.scrollTop),
      ).toBe(0);
    });
  });

  test('explore updates when a history mutation appends to an existing day file', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await expect(page.getByText('Product research notes')).toBeVisible();
      await expect(page.getByText('Live mutation visit')).toHaveCount(0);

      await page.evaluate(() => {
        window.__desktopVisualHarness.appendHistoryEntry({
          url: 'https://example.com/live-mutation-visit',
          title: 'Live mutation visit',
          timestamp: Date.now(),
          duration: 12,
          likes: 0,
        });
        window.__desktopVisualHarness.emitRuntimeMessage({
          action: 'mutation',
          type: 'history',
        });
      });

      await expect(page.getByText('Live mutation visit')).toBeVisible({
        timeout: 3000,
      });
    });
  });

  test(`seeded desktop workflow combines search, list filtering, and live mutation seed=${DESKTOP_COMBO_SEED}`, async ({
    page,
  }) => {
    const random = seededRandom(DESKTOP_COMBO_SEED);
    const now = Date.now();
    const nouns = ['Atlas', 'Beacon', 'Cinder', 'Drift', 'Ember', 'Fjord'];
    const verbs = ['audit', 'brief', 'index', 'map', 'review', 'trace'];
    const listName = `Research ${pickSeeded(random, nouns)}`;
    const historyEntries = Array.from({ length: 9 }, (_, index) => {
      const noun = pickSeeded(random, nouns);
      const verb = pickSeeded(random, verbs);
      return {
        url: `https://example.com/desktop-combo/${index}-${noun.toLowerCase()}-${verb}`,
        title: `${noun} combo ${verb} ${index}`,
        timestamp: now - index * 1000,
        duration: 20 + index,
        deviceId: index % 2 === 0 ? 'device-a' : 'device-b',
      };
    });
    const pinnedIndexes = new Set([1, 4, 7]);
    const pins = [];
    const extraSession = {};
    for (const [index, entry] of historyEntries.entries()) {
      const slug = generateSlugFromUrl(entry.url);
      const key = pageKey(slug);
      const pinned = pinnedIndexes.has(index);
      if (pinned) pins.push({ id: key, pinnedAt: now - index * 1000 });
      extraSession[key] = {
        slug,
        url: entry.url,
        title: entry.title,
        parentIds: pinned ? [listKey('research')] : [],
        childIds: [],
        visitDates: [visitDateInt(todayKey())],
        timestamps: { [entry.deviceId]: entry.timestamp },
      };
    }
    extraSession[listKey('research')] = {
      slug: 'research',
      name: listName,
      pins,
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
        searchHistoryResults: historyEntries.map((entry) => ({
          url: entry.url,
          title: entry.title,
          timestamp: entry.timestamp,
          score: 1,
        })),
        extraSession,
      });

      await expect(page.locator('#mainTitle')).toHaveText('Timeline');
      await commitDesktopSearch(page, 'combo');
      await expect
        .poll(() =>
          page.locator('#relatedResults').getAttribute('data-search-count'),
        )
        .toBe(String(historyEntries.length));
      await expect(
        page.locator(`.result-row[data-url="${historyEntries[0].url}"]`),
      ).toBeVisible();

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await expect(page.locator('#mainTitle')).toHaveText(listName);
      await expect(page.locator('#searchDraftInput')).toHaveAttribute(
        'placeholder',
        'Search...',
      );
      await page.locator('#searchDraftInput').fill(historyEntries[1].title);
      await expect(page.locator('#searchDraftClearBtn')).toBeVisible();
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await page.locator('#searchDraftClearBtn').click();
      await expect(page.locator('#searchDraftInput')).toHaveValue('');
      for (const index of pinnedIndexes) {
        await expect(
          page.locator(`.result-row[data-url="${historyEntries[index].url}"]`),
        ).toBeVisible();
      }

      await page.locator('#searchDraftInput').fill(historyEntries[1].title);
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await page.locator('#searchDraftInput').press('Escape');
      await expect(page.locator('#searchDraftInput')).toHaveValue('');
      await expect
        .poll(() =>
          page.evaluate(
            () => document.activeElement?.id === 'searchDraftInput',
          ),
        )
        .toBe(false);
      for (const index of pinnedIndexes) {
        await expect(
          page.locator(`.result-row[data-url="${historyEntries[index].url}"]`),
        ).toBeVisible();
      }

      await page.locator('#searchDraftInput').click();
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await page.locator('.main').click({ position: { x: 20, y: 200 } });
      await expect(page.locator('#searchDraftInput')).toHaveValue('');
      await expect
        .poll(() =>
          page.evaluate(
            () => document.activeElement?.id === 'searchDraftInput',
          ),
        )
        .toBe(false);
      for (const index of pinnedIndexes) {
        await expect(
          page.locator(`.result-row[data-url="${historyEntries[index].url}"]`),
        ).toBeVisible();
      }

      await page.locator('#searchDraftInput').fill(historyEntries[1].title);
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await page.locator('.main').click({ position: { x: 20, y: 200 } });
      await expect(page.locator('#searchDraftInput')).toHaveValue(
        historyEntries[1].title,
      );
      await expect
        .poll(() =>
          page.evaluate(
            () => document.activeElement?.id === 'searchDraftInput',
          ),
        )
        .toBe(true);
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await page.locator('#settingsBtn').click();
      await expect(page.locator('#searchDraftInput')).toHaveValue(
        historyEntries[1].title,
      );
      await expect
        .poll(() =>
          page.evaluate(
            () => document.activeElement?.id === 'searchDraftInput',
          ),
        )
        .toBe(true);
      await expect(page.locator('#settingsModal.open')).toHaveCount(0);
      await expect(page.locator('#settingsModal')).toBeHidden();
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);

      await commitDesktopSearch(page, 'combo');
      for (const index of pinnedIndexes) {
        await expect(
          page.locator(`.result-row[data-url="${historyEntries[index].url}"]`),
        ).toBeVisible();
      }
      await expect(
        page.locator(`.result-row[data-url="${historyEntries[0].url}"]`),
      ).toHaveCount(0);

      const liveEntry = {
        url: 'https://example.com/desktop-combo/live-mutation',
        title: `${pickSeeded(random, nouns)} live-combo mutation`,
        timestamp: now + 1000,
        duration: 41,
        deviceId: 'device-a',
      };
      await page.locator('#exploreBtn').click();
      await expect(page.locator('#mainTitle')).toHaveText('Timeline');
      await commitDesktopSearch(page, 'live-combo');
      await expect(
        page.locator(`.result-row[data-url="${liveEntry.url}"]`),
      ).toHaveCount(0);
      await page.evaluate((entry) => {
        window.__desktopVisualHarness.appendHistoryEntry(entry);
        window.__desktopVisualHarness.emitRuntimeMessage({
          action: 'mutation',
          type: 'history',
        });
      }, liveEntry);
      await expect(
        page.locator(`.result-row[data-url="${liveEntry.url}"]`),
      ).toBeVisible();
    });
  });

  test('page detail shows list membership from page entity parents', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
      });

      const row = page.locator(
        '.result-row[data-url="https://example.com/product-research"]',
      );
      await expect(row.getByText('Product research notes')).toBeVisible();
      await row.locator('.att-ctrl').hover();
      const actionSpacing = await row.evaluate((rowEl) => {
        const button = rowEl.querySelector('.att-ctrl-btn');
        const icon = rowEl.querySelector('.att-ctrl-icon');
        const dot = rowEl.querySelector('.att-ctrl-dot');
        const time = rowEl.querySelector('.result-time');
        const item = rowEl.closest('.result-item');
        const title = rowEl.querySelector('.result-title');
        const itemRect = item.getBoundingClientRect();
        const titleRect = title.getBoundingClientRect();
        const buttonRect = button.getBoundingClientRect();
        const iconRect = icon.getBoundingClientRect();
        const dotRect = dot.getBoundingClientRect();
        const timeRect = time.getBoundingClientRect();
        const dotStyle = getComputedStyle(dot);
        const iconStyle = getComputedStyle(icon);
        const controlRect = button.parentElement.getBoundingClientRect();
        return {
          leftInset: titleRect.left - itemRect.left,
          rightInset: itemRect.right - buttonRect.right,
          timeGap: buttonRect.left - timeRect.right,
          centerOffset: Math.abs(
            buttonRect.left +
              buttonRect.width / 2 -
              (controlRect.left + controlRect.width / 2),
          ),
          iconDotCenterOffset: Math.hypot(
            iconRect.left +
              iconRect.width / 2 -
              (dotRect.left + dotRect.width / 2),
            iconRect.top +
              iconRect.height / 2 -
              (dotRect.top + dotRect.height / 2),
          ),
          buttonWidth: buttonRect.width,
          sameColor: iconStyle.color === dotStyle.backgroundColor,
          iconFontSize: parseFloat(iconStyle.fontSize),
          iconText: icon.textContent,
        };
      });
      expect(
        Math.abs(actionSpacing.rightInset - actionSpacing.leftInset),
      ).toBeLessThanOrEqual(2);
      expect(actionSpacing.timeGap).toBeGreaterThanOrEqual(4);
      expect(actionSpacing.centerOffset).toBeLessThanOrEqual(1);
      expect(actionSpacing.iconDotCenterOffset).toBeLessThanOrEqual(1);
      expect(actionSpacing.buttonWidth).toBeLessThanOrEqual(18);
      expect(actionSpacing.sameColor).toBe(true);
      expect(actionSpacing.iconFontSize).toBeGreaterThanOrEqual(19);
      expect(actionSpacing.iconText).toBe('⋯');
      await row.locator('.att-ctrl-btn').click({ force: true });

      await expect(page.locator('.page-detail-card')).toBeVisible();
      await expect(page.locator('.detail-list-tag')).toContainText('Research');
      await expect(page.locator('.detail-page-note-wrap')).toHaveCount(0);
      await expect(page.locator('.detail-page-note-display')).toHaveCount(0);
      await expect(page.locator('.detail-notes-section')).toContainText(
        'Important highlighted passage',
      );
      const excerptStyles = await page
        .locator('.detail-note-excerpt')
        .evaluateAll((nodes) =>
          nodes.map((el) => ({
            text: el.textContent,
            whiteSpace: getComputedStyle(el).whiteSpace,
          })),
        );
      expect(excerptStyles).toEqual([
        {
          text: 'Important highlighted passage\nwith original line break',
          whiteSpace: 'pre-wrap',
        },
        {
          text: 'Array highlighted passage\nwith grouped line break',
          whiteSpace: 'pre-wrap',
        },
      ]);
      const emptyHighlightNote = page.locator('.detail-note-entry').nth(1);
      await expect(emptyHighlightNote).not.toContainText('No annotation');
      await expect(
        emptyHighlightNote.locator('.detail-note-action-btn.edit'),
      ).toBeVisible();
      await expect(page.locator('.detail-snapshot-badge.html')).toHaveText(
        'HTML',
      );
      await expect(page.locator('.detail-snapshot-badge.html')).not.toHaveText(
        'Saved page',
      );

      const sectionOrder = await page.locator('.detail-extra').evaluate((el) =>
        [...el.querySelectorAll(':scope > .detail-section')]
          .map((section) => {
            if (section.querySelector('.detail-list-tag')) return 'lists';
            if (section.classList.contains('detail-notes-section'))
              return 'highlights';
            if (section.querySelector('.detail-snapshots')) return 'snapshots';
            if (section.classList.contains('detail-visit-dates'))
              return 'visit-dates';
            return 'other';
          })
          .filter((name) =>
            ['lists', 'highlights', 'snapshots'].includes(name),
          ),
      );
      expect(sectionOrder).toEqual(['lists', 'highlights', 'snapshots']);
    });
  });

  async function checkHighlightHistoryPaper(page, gutter) {
    test.setTimeout(60_000); // Six independent screenshot diagnostics may each time out.
    await configureDesktopVisualAssets(page, gutter, true);
    const newerDay = Date.UTC(2026, 6, 30, 12);
    const olderDay = newerDay - 24 * 60 * 60 * 1000;
    const secondUrl = 'https://example.com/second-highlight-page';
    const secondSlug = generateSlugFromUrl(secondUrl);
    const compactExcerpt =
      'Publication-grade layout chooses line breaks across the complete highlighted passage, keeping the printed sheet compact while preserving a quiet and readable rhythm.';
    const compactNote =
      'A carefully composed note keeps its spacing even and its lines close enough to feel like a marginal annotation, with the final thought tucked neatly into the available measure instead of drifting across the paper.';
    await page.clock.setFixedTime(newerDay);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
        highlightHistoryPageDelayMs: 150,
        historyEntries: [
          {
            action: 'create_note',
            timestamp: olderDay,
            url: 'https://example.com/product-research',
            path: 'objects/notes/highlight-product-research.json',
            title: 'Product research notes',
            excerpt: [
              'Important highlighted passage\nwith original line break',
            ],
            note: 'Highlight note',
            cssPath: [''],
          },
          {
            action: 'create_note',
            timestamp: newerDay + 120_000,
            url: 'https://example.com/product-research',
            path: 'objects/notes/highlight-product-research-array.json',
            title: 'Product research notes',
            excerpt: ['Array highlighted passage', 'with grouped line break'],
            note: 'Product annotation',
            cssPath: ['', ''],
          },
          {
            action: 'create_note',
            timestamp: newerDay + 50_000,
            url: secondUrl,
            path: 'objects/notes/highlight-second-page-followup.json',
            title: 'Second highlight page',
            excerpt: ['Follow-up highlighted passage', 'from the same page'],
            note: '',
            cssPath: ['main > p', 'main > p'],
          },
          {
            action: 'create_note',
            timestamp: newerDay + 40_000,
            url: secondUrl,
            path: 'objects/notes/highlight-second-page.json',
            title: 'Second highlight page',
            excerpt: [compactExcerpt],
            note: compactNote,
            cssPath: ['main > p'],
          },
        ],
        extraSession: {
          [`page:${secondSlug}`]: {
            slug: secondSlug,
            url: secondUrl,
            title: 'Second highlight page',
            parentIds: [],
            childIds: [
              'note:highlight-second-page',
              'note:highlight-second-page-followup',
            ],
            timestamps: { 'test-device': newerDay + 120_000 },
            createdAt: newerDay + 120_000,
            visitDates: [],
            scrollDepth: null,
            timeOnPage: null,
            user_title: null,
            likes: null,
          },
          'note:highlight-second-page': {
            slug: 'highlight-second-page',
            excerpt: [compactExcerpt],
            cssPath: ['main > p'],
            note: compactNote,
            url: secondUrl,
            deleted: false,
          },
          'note:highlight-second-page-followup': {
            slug: 'highlight-second-page-followup',
            excerpt: ['Follow-up highlighted passage', 'from the same page'],
            cssPath: ['main > p', 'main > p'],
            note: '',
            url: secondUrl,
            deleted: false,
          },
        },
      });

      if (gutter !== undefined) {
        expect(
          await page
            .locator('.main')
            .evaluate((main) => main.offsetWidth - main.clientWidth),
        ).toBe(gutter);
      }

      await page.locator('#highlightsHistoryBtn').click();

      expect(await page.locator('#results .spinner').count()).toBe(0);
      await expect(page.locator('#highlightsHistoryBtn')).toHaveClass(/active/);
      await expect(page.locator('#mainTitle')).toHaveText('Book');
      const entries = page.locator('#results .highlight-history-entry');
      await expect(entries).toHaveCount(4);
      await expect
        .poll(() =>
          entries
            .locator('.detail-note-excerpt')
            .evaluateAll((excerpts) =>
              excerpts.map((excerpt) => excerpt.innerText),
            ),
        )
        .toEqual([
          compactExcerpt,
          'Follow-up highlighted passage\nfrom the same page',
          'Array highlighted passage\nwith grouped line break',
          'Important highlighted passage\nwith original line break',
        ]);
      await expect(
        entries.nth(1).locator('.detail-note-excerpt br'),
      ).toHaveCount(1);
      await expect(
        entries.nth(2).locator('.detail-note-excerpt br'),
      ).toHaveCount(1);
      await expect(entries.locator('.detail-note-excerpt br')).toHaveCount(3);
      const pageGroups = page.locator('#results .highlight-history-page-group');
      await expect(pageGroups).toHaveCount(3);
      await expect(
        page.locator('#results .highlight-history-page-title'),
      ).toHaveText([
        'Second highlight page',
        'Product research notes',
        'Product research notes',
      ]);
      await expect(
        pageGroups.first().locator('.highlight-history-entry'),
      ).toHaveCount(2);
      await expect(entries.first().locator('.detail-note-content')).toHaveText(
        compactNote,
      );
      await expect(
        entries.first().locator('.detail-note-excerpt'),
      ).toHaveAttribute('data-justif', '');
      await expect(
        entries.first().locator('.detail-note-content'),
      ).toHaveAttribute('data-justif', '');
      await expect(
        entries.first().locator('.detail-note-excerpt .justif-seg').first(),
      ).toBeVisible();
      await expect(
        entries.nth(1).locator('.detail-note-excerpt'),
      ).toHaveAttribute('data-justif', '');
      await expect(
        entries.nth(2).locator('.detail-note-excerpt'),
      ).toHaveAttribute('data-justif', '');
      await expect(
        entries.first().locator('.detail-note-content .justif-hyphen').first(),
      ).toBeVisible();

      const copiedText = await entries.evaluateAll((renderedEntries) => {
        const copy = (element) => {
          const selection = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(element);
          selection.removeAllRanges();
          selection.addRange(range);
          const clipboardData = new DataTransfer();
          element.dispatchEvent(
            new ClipboardEvent('copy', {
              bubbles: true,
              cancelable: true,
              clipboardData,
            }),
          );
          const result = clipboardData.getData('text/plain');
          selection.removeAllRanges();
          return result;
        };
        return {
          excerpt: copy(
            renderedEntries[2].querySelector('.detail-note-excerpt'),
          ),
          note: copy(renderedEntries[0].querySelector('.detail-note-content')),
        };
      });
      expect(copiedText).toEqual({
        excerpt: 'Array highlighted passage\nwith grouped line break',
        note: compactNote,
      });

      // Keep later visual states reachable after a pixel mismatch so one run
      // reports every affected Book snapshot. Soft assertions still fail the test.
      const paperSheet = page.locator('#results .highlight-history-list');
      const managedSelectionState = await entries.first().evaluate((entry) => {
        const excerpt = entry.querySelector('.detail-note-excerpt');
        const note = entry.querySelector('.detail-note-content');
        const excerptSegment = excerpt.querySelector('.justif-seg');
        const noteSegment = note.querySelector('.justif-seg');
        const selection = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(excerpt);
        selection.removeAllRanges();
        selection.addRange(range);
        const channels = (value) =>
          value.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        const selectionColors = [excerptSegment, noteSegment].map((segment) => {
          const style = getComputedStyle(segment, '::selection');
          return {
            background: channels(style.backgroundColor),
            ink: channels(style.color),
            baseInk: channels(getComputedStyle(segment).color),
          };
        });
        return {
          selectedText: selection.toString(),
          managedTextUsesVisibleGrayscaleSelectionFill: selectionColors.every(
            ({ background }) =>
              background.length >= 4 &&
              background[0] === background[1] &&
              background[1] === background[2] &&
              background[3] >= 0.25,
          ),
          managedTextPreservesBaseInk: selectionColors.every(
            ({ ink, baseInk }) =>
              ink.length >= 3 &&
              baseInk.length >= 3 &&
              ink
                .slice(0, 3)
                .every((channel, index) => channel === baseInk[index]),
          ),
        };
      });
      expect(managedSelectionState).toEqual({
        selectedText: compactExcerpt,
        managedTextUsesVisibleGrayscaleSelectionFill: true,
        managedTextPreservesBaseInk: true,
      });
      await expect
        .soft(paperSheet)
        .toHaveScreenshot(
          await desktopScreenshotName(
            page,
            process.env.BROWSER_RECALL_PLAYWRIGHT_ENGINE === 'webkit'
              ? 'desktop-highlight-history-selection-webkit.png'
              : 'desktop-highlight-history-selection-amber.png',
          ),
          {
            animations: 'disabled',
          },
        );
      await page.evaluate(() => window.getSelection()?.removeAllRanges());

      const darkSelectionState = await entries.first().evaluate((entry) => {
        document.documentElement.setAttribute('data-theme', 'dark');
        const segment = entry.querySelector('.detail-note-excerpt .justif-seg');
        const channels = (value) =>
          value.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        const state = {
          background: channels(
            getComputedStyle(segment, '::selection').backgroundColor,
          ),
          ink: channels(getComputedStyle(segment, '::selection').color),
          baseInk: channels(getComputedStyle(segment).color),
        };
        document.documentElement.setAttribute('data-theme', 'light');
        return state;
      });
      expect(darkSelectionState).toEqual({
        background: [153, 153, 153, 0.3],
        ink: [237, 237, 237],
        baseInk: [237, 237, 237],
      });

      const daySections = page.locator(
        '#results .highlight-history-day-section',
      );
      await expect(daySections).toHaveCount(2);
      await expect(daySections.locator('.highlight-history-date')).toHaveText([
        '260730',
        '260729',
      ]);
      await expect(
        daySections.locator('.highlight-history-date-label'),
      ).toHaveCount(2);
      await expect(
        pageGroups.locator('.highlight-history-page-title-label'),
      ).toHaveCount(3);
      await expect(
        daySections.nth(0).locator('.highlight-history-entry'),
      ).toHaveCount(3);
      await expect(
        daySections.nth(1).locator('.highlight-history-entry'),
      ).toHaveCount(1);
      await expect(
        daySections.nth(0).locator('.highlight-history-page-group'),
      ).toHaveCount(2);

      const titleSelectionState = await daySections.first().evaluate((day) => {
        const date = day.querySelector('.highlight-history-date');
        const dateLabel = date.querySelector('.highlight-history-date-label');
        const title = day.querySelector('.highlight-history-page-title');
        const titleLabel = title.querySelector(
          '.highlight-history-page-title-label',
        );
        const start = dateLabel?.firstChild;
        const end = titleLabel?.firstChild;
        if (!start || !end) return { selectionCreated: false };
        const range = document.createRange();
        range.setStart(start, 0);
        range.setEnd(end, end.textContent.length);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const selectionMode = (element) => {
          const style = getComputedStyle(element);
          return (
            style.userSelect ||
            style.webkitUserSelect ||
            style.getPropertyValue('-webkit-user-select')
          );
        };
        const channels = (value) =>
          value.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        const titleSelectionBackground = channels(
          getComputedStyle(titleLabel, '::selection').backgroundColor,
        );
        const titleSelectionInk = channels(
          getComputedStyle(titleLabel, '::selection').color,
        );
        const titleBaseInk = channels(getComputedStyle(titleLabel).color);
        return {
          selectionCreated: selection.toString().length > 0,
          dateContainerExcludesBoundary: selectionMode(date) === 'none',
          dateLabelIsSelectable: selectionMode(dateLabel) === 'text',
          titleContainerIsSelectable: selectionMode(title) === 'text',
          titleLabelIsSelectable: selectionMode(titleLabel) === 'text',
          titleSelectionBackgroundIsVisibleGrayscale:
            titleSelectionBackground.length >= 4 &&
            titleSelectionBackground[0] === titleSelectionBackground[1] &&
            titleSelectionBackground[1] === titleSelectionBackground[2] &&
            titleSelectionBackground[3] >= 0.25,
          titleSelectionPreservesBaseInk:
            titleSelectionInk.length >= 3 &&
            titleBaseInk.length >= 3 &&
            titleSelectionInk
              .slice(0, 3)
              .every((channel, index) => channel === titleBaseInk[index]),
        };
      });
      expect(titleSelectionState).toEqual({
        selectionCreated: true,
        dateContainerExcludesBoundary: true,
        dateLabelIsSelectable: true,
        titleContainerIsSelectable: true,
        titleLabelIsSelectable: true,
        titleSelectionBackgroundIsVisibleGrayscale: true,
        titleSelectionPreservesBaseInk: true,
      });
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      const firstPageTitleLabel = pageGroups
        .first()
        .locator('.highlight-history-page-title-label');
      const firstPageTitleBox = await firstPageTitleLabel.boundingBox();
      expect(firstPageTitleBox).not.toBeNull();
      await page.mouse.move(
        firstPageTitleBox.x + firstPageTitleBox.width - 2,
        firstPageTitleBox.y + firstPageTitleBox.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        firstPageTitleBox.x + 2,
        firstPageTitleBox.y + firstPageTitleBox.height / 2,
        { steps: 10 },
      );
      await page.mouse.up();
      const pointerTitleSelection = await page.evaluate(() => ({
        text: window.getSelection()?.toString().trim() ?? '',
        openedUrls: window.__desktopVisualHarness?.openedExternalUrls?.() ?? [],
      }));
      expect(pointerTitleSelection.text.length).toBeGreaterThan(5);
      expect('Second highlight page').toContain(pointerTitleSelection.text);
      expect(pointerTitleSelection.openedUrls).not.toContain(secondUrl);
      await expect
        .soft(paperSheet)
        .toHaveScreenshot(
          await desktopScreenshotName(
            page,
            process.env.BROWSER_RECALL_PLAYWRIGHT_ENGINE === 'webkit'
              ? 'desktop-highlight-history-title-selection-webkit.png'
              : 'desktop-highlight-history-title-selection-amber.png',
          ),
          {
            animations: 'disabled',
          },
        );
      await page.evaluate(() => window.getSelection()?.removeAllRanges());

      const noteDragBehavior = await entries
        .first()
        .locator('.detail-note-content')
        .evaluate((content) => {
          const rect = content.getBoundingClientRect();
          const startX = rect.left + 4;
          const startY = rect.top + 4;
          const mouseDownAllowed = content.dispatchEvent(
            new MouseEvent('mousedown', {
              bubbles: true,
              cancelable: true,
              clientX: startX,
              clientY: startY,
            }),
          );
          document.dispatchEvent(
            new MouseEvent('mousemove', {
              bubbles: true,
              clientX: startX + 30,
              clientY: startY + 10,
            }),
          );
          const band = document.querySelector('#resultsWrapper .select-band');
          const marqueeVisible =
            band !== null && getComputedStyle(band).display !== 'none';
          document.dispatchEvent(
            new MouseEvent('mouseup', {
              bubbles: true,
              clientX: startX + 30,
              clientY: startY + 10,
            }),
          );
          return { mouseDownAllowed, marqueeVisible };
        });
      expect(noteDragBehavior).toEqual({
        mouseDownAllowed: true,
        marqueeVisible: false,
      });

      const editButtonPlacement = await entries.evaluateAll((nodes) =>
        [nodes[0], nodes[1]].map((entry) => {
          const body = entry.querySelector('.detail-note-body');
          const button = body.querySelector('.detail-note-action-btn.edit');
          const sheet = entry.closest('.highlight-history-list');
          const bodyRect = body.getBoundingClientRect();
          const buttonRect = button.getBoundingClientRect();
          const sheetRect = sheet.getBoundingClientRect();
          return {
            rightRimCenterOffset:
              buttonRect.left +
              buttonRect.width / 2 -
              (bodyRect.right + sheetRect.right) / 2,
            topOffset: buttonRect.top - bodyRect.top,
          };
        }),
      );
      expect(
        Math.abs(editButtonPlacement[0].rightRimCenterOffset),
      ).toBeLessThanOrEqual(1);
      expect(editButtonPlacement[0].topOffset).toBeCloseTo(0, 1);
      expect(
        Math.abs(editButtonPlacement[1].rightRimCenterOffset),
      ).toBeLessThanOrEqual(1);
      expect(editButtonPlacement[1].topOffset).toBeCloseTo(0, 1);

      const paperLayout = await page
        .locator('#results .highlight-history-list')
        .evaluate((sheet) => {
          const results = sheet.parentElement;
          const sheetRect = sheet.getBoundingClientRect();
          const resultsRect = results.getBoundingClientRect();
          const days = [
            ...sheet.querySelectorAll('.highlight-history-day-section'),
          ];
          const firstDayEntries = days[0].querySelectorAll(
            '.highlight-history-entry',
          );
          const firstDayGroups = days[0].querySelectorAll(
            '.highlight-history-page-group',
          );
          const firstEntry = firstDayEntries[0];
          const secondEntry = firstDayEntries[1];
          const firstPageGroup = firstDayGroups[0];
          const secondPageGroup = firstDayGroups[1];
          const meta = firstPageGroup.querySelector('.highlight-history-meta');
          const site = firstPageGroup.querySelector('.highlight-history-site');
          const time = firstPageGroup.querySelector('.highlight-history-time');
          const highlightContent = firstEntry.querySelector(
            '.highlight-history-content',
          );
          const noteBody = firstEntry.querySelector('.detail-note-body');
          const quote = firstEntry.querySelector('.highlight-history-quote');
          const excerpt = firstEntry.querySelector('.detail-note-excerpt');
          const note = firstEntry.querySelector('.detail-note-content');
          const actionButtons = [
            ...firstEntry.querySelectorAll('.detail-note-action-btn'),
          ];
          const dividerStyle = getComputedStyle(secondEntry, '::before');
          const excerptStyle = getComputedStyle(excerpt);
          const sheetStyle = getComputedStyle(sheet);
          const entryStyle = getComputedStyle(firstEntry);
          const highlightContentStyle = getComputedStyle(highlightContent);
          const quoteStyle = getComputedStyle(quote);
          const noteBodyStyle = getComputedStyle(noteBody);
          const noteStyle = getComputedStyle(note);
          const dateStyle = getComputedStyle(
            days[0].querySelector('.highlight-history-date'),
          );
          const dateLabelStyle = getComputedStyle(
            days[0].querySelector('.highlight-history-date-label'),
          );
          const textStyles = [
            getComputedStyle(
              firstPageGroup.querySelector('.highlight-history-page-title'),
            ),
            getComputedStyle(
              firstPageGroup.querySelector('.highlight-history-site'),
            ),
            getComputedStyle(
              firstPageGroup.querySelector('.highlight-history-time'),
            ),
            excerptStyle,
            noteStyle,
          ];
          const colorIsGrayscale = (value) => {
            const channels = value.match(/\d+(?:\.\d+)?/g)?.map(Number);
            return (
              channels?.length >= 3 &&
              channels[0] === channels[1] &&
              channels[1] === channels[2]
            );
          };
          const quoteRect = quote.getBoundingClientRect();
          const noteRect = note.getBoundingClientRect();
          const metaRect = meta.getBoundingClientRect();
          const timeRect = time.getBoundingClientRect();
          const unnotedContent = secondEntry.querySelector(
            '.highlight-history-content',
          );
          const unnotedQuote = secondEntry.querySelector(
            '.highlight-history-quote',
          );
          const unnotedBody = secondEntry.querySelector('.detail-note-body');
          const unnotedPageGroup = secondEntry.closest(
            '.highlight-history-page-group',
          );
          const unnotedMeta = unnotedPageGroup.querySelector(
            '.highlight-history-meta',
          );
          const unnotedTime = unnotedPageGroup.querySelector(
            '.highlight-history-time',
          );
          const unnotedExcerpt = secondEntry.querySelector(
            '.detail-note-excerpt',
          );
          const unnotedDelete = secondEntry.querySelector(
            '.detail-note-action-btn.delete',
          );
          const unnotedEdit = unnotedBody.querySelector(
            '.detail-note-action-btn.edit',
          );
          const unnotedContentRect = unnotedContent.getBoundingClientRect();
          const unnotedQuoteRect = unnotedQuote.getBoundingClientRect();
          const unnotedMetaRect = unnotedMeta.getBoundingClientRect();
          const unnotedTimeRect = unnotedTime.getBoundingClientRect();
          const unnotedExcerptRect = unnotedExcerpt.getBoundingClientRect();
          const unnotedDeleteRect = unnotedDelete.getBoundingClientRect();
          const unnotedEditRect = unnotedEdit.getBoundingClientRect();
          const gentiumBookPlusFaces = [...document.fonts].filter(
            (face) =>
              face.family.replaceAll('"', '') ===
              'Browser Recall Test Gentium Book Plus',
          );
          return {
            dateLabels: days.map(
              (day) =>
                day.querySelector('.highlight-history-date')?.textContent,
            ),
            entryCounts: days.map(
              (day) => day.querySelectorAll('.highlight-history-entry').length,
            ),
            sheetBackground: sheetStyle.backgroundColor,
            sheetBorderWidth: sheetStyle.borderWidth,
            sheetWidth: sheetRect.width,
            sheetHorizontalPadding: Number.parseFloat(sheetStyle.paddingLeft),
            sheetCentered:
              Math.abs(
                sheetRect.left +
                  sheetRect.width / 2 -
                  (resultsRect.left + resultsRect.width / 2),
              ) <= 1,
            sheetNarrowerThanResults: sheetRect.width < resultsRect.width,
            entryBackground: entryStyle.backgroundColor,
            entryBorderWidth: entryStyle.borderWidth,
            entryBoxShadow: entryStyle.boxShadow,
            titleLineRightAligned:
              Math.abs(timeRect.right - noteRect.right) <= 1,
            titleToTextGap:
              highlightContent.getBoundingClientRect().top - metaRect.bottom,
            pageTitleVerticalPaddingBalanced:
              Math.abs(
                secondPageGroup
                  .querySelector('.highlight-history-meta')
                  .getBoundingClientRect().top -
                  firstPageGroup.getBoundingClientRect().bottom -
                  (secondPageGroup
                    .querySelector('.highlight-history-entry')
                    .getBoundingClientRect().top -
                    secondPageGroup
                      .querySelector('.highlight-history-meta')
                      .getBoundingClientRect().bottom),
              ) <= 1,
            quoteBorderLeftWidth: quoteStyle.borderLeftWidth,
            quoteBorderLeftStyle: quoteStyle.borderLeftStyle,
            quoteUsesTextInk: quoteStyle.borderLeftColor === excerptStyle.color,
            quoteDoesNotScopeNote:
              !quote.contains(note) &&
              noteBodyStyle.borderLeftWidth === '0px' &&
              quoteRect.right <= noteRect.left,
            quotePaddingLeft: Number.parseFloat(quoteStyle.paddingLeft),
            notePaddingTop: Number.parseFloat(noteBodyStyle.paddingTop),
            noteUsesTwoColumns:
              highlightContent.classList.contains('has-note') &&
              highlightContentStyle.display === 'grid' &&
              highlightContentStyle.gridTemplateColumns
                .split(' ')
                .filter(Boolean).length === 2,
            noteColumnsSeparated: quoteRect.right <= noteRect.left,
            highlightToNoteWidthRatio:
              quoteRect.width / noteBody.getBoundingClientRect().width,
            unnotedHighlightUsesOneColumn:
              getComputedStyle(unnotedContent).display !== 'grid',
            unnotedBodyLeavesNoBlankRow:
              getComputedStyle(unnotedBody).position === 'absolute' &&
              Math.abs(unnotedContentRect.height - unnotedQuoteRect.height) <=
                1,
            singleColumnTextRightAligned:
              Math.abs(unnotedTimeRect.right - unnotedExcerptRect.right) <= 1 &&
              Math.abs(unnotedMetaRect.right - unnotedExcerptRect.right) <= 1,
            singleColumnControlsOutsideText:
              unnotedDeleteRect.right <= unnotedQuoteRect.left + 1 &&
              unnotedEditRect.left >= unnotedExcerptRect.right,
            singleColumnControlsFirstLineAligned:
              Math.abs(unnotedDeleteRect.top - unnotedExcerptRect.top) <= 1 &&
              Math.abs(unnotedEditRect.top - unnotedExcerptRect.top) <= 1,
            singleColumnControlsCenteredInPaperRim:
              Math.abs(
                unnotedDeleteRect.left +
                  unnotedDeleteRect.width / 2 -
                  (sheetRect.left + unnotedQuoteRect.left) / 2,
              ) <= 1 &&
              Math.abs(
                unnotedEditRect.left +
                  unnotedEditRect.width / 2 -
                  (unnotedExcerptRect.right + sheetRect.right) / 2,
              ) <= 1,
            withinDayEntryGap:
              secondEntry.getBoundingClientRect().top -
              firstEntry.getBoundingClientRect().bottom,
            dividerContent: dividerStyle.content,
            excerptFontFamily: excerptStyle.fontFamily,
            excerptFontWeight: Number(excerptStyle.fontWeight),
            excerptLineHeight: Number.parseFloat(excerptStyle.lineHeight),
            excerptFontSize: Number.parseFloat(excerptStyle.fontSize),
            noteFontFamily: noteStyle.fontFamily,
            dateFontSize: Number.parseFloat(dateStyle.fontSize),
            dateFontStyle: dateStyle.fontStyle,
            dateFontWeight: Number(dateStyle.fontWeight),
            paperTextUsesTextCursor: [
              dateLabelStyle,
              getComputedStyle(site),
              getComputedStyle(time),
              excerptStyle,
              noteStyle,
            ].every((style) => style.cursor === 'text'),
            titleUsesPointerCursor:
              getComputedStyle(
                firstPageGroup.querySelector('.highlight-history-page-title'),
              ).cursor === 'pointer',
            unifiedTextTypography:
              new Set(
                textStyles.map(
                  (style) =>
                    `${style.fontFamily}|${style.fontSize}|${style.fontStyle}|${style.fontWeight}|${style.lineHeight}|${style.letterSpacing}|${style.color}`,
                ),
              ).size === 1,
            dateLetterSpacing: dateStyle.letterSpacing,
            gentiumBookPlusLoaded: gentiumBookPlusFaces.some(
              (face) => face.style === 'normal' && face.status === 'loaded',
            ),
            gentiumBookPlusBoldItalicLoaded: gentiumBookPlusFaces.some(
              (face) =>
                face.style === 'italic' &&
                face.weight === '700' &&
                face.status === 'loaded',
            ),
            allInkAndRulesAreGrayscale: [
              sheetStyle.borderColor,
              excerptStyle.color,
              noteStyle.color,
              dateStyle.color,
              quoteStyle.borderLeftColor,
              dividerStyle.backgroundColor,
              ...actionButtons.map((button) => getComputedStyle(button).color),
            ].every(colorIsGrayscale),
            actionButtonOpacity: actionButtons.map(
              (button) => getComputedStyle(button).opacity,
            ),
            actionButtonPointerEvents: actionButtons.map(
              (button) => getComputedStyle(button).pointerEvents,
            ),
            hasDedicatedHighlightContentBlock: Boolean(highlightContent),
          };
        });
      expect(paperLayout).toMatchObject({
        dateLabels: ['260730', '260729'],
        entryCounts: [3, 1],
        sheetBorderWidth: '1px',
        sheetWidth: 680,
        sheetCentered: true,
        sheetNarrowerThanResults: true,
        entryBackground: 'rgba(0, 0, 0, 0)',
        entryBorderWidth: '0px',
        entryBoxShadow: 'none',
        titleLineRightAligned: true,
        quoteBorderLeftWidth: '1px',
        quoteBorderLeftStyle: 'solid',
        quoteUsesTextInk: true,
        quoteDoesNotScopeNote: true,
        noteUsesTwoColumns: true,
        noteColumnsSeparated: true,
        unnotedHighlightUsesOneColumn: true,
        unnotedBodyLeavesNoBlankRow: true,
        singleColumnTextRightAligned: true,
        singleColumnControlsOutsideText: true,
        singleColumnControlsFirstLineAligned: true,
        singleColumnControlsCenteredInPaperRim: true,
        pageTitleVerticalPaddingBalanced: true,
        unifiedTextTypography: true,
        dividerContent: 'none',
        paperTextUsesTextCursor: true,
        titleUsesPointerCursor: true,
        sheetBackground: 'rgb(255, 253, 244)',
        gentiumBookPlusLoaded: true,
        gentiumBookPlusBoldItalicLoaded: true,
        allInkAndRulesAreGrayscale: true,
        actionButtonOpacity: ['0', '0'],
        actionButtonPointerEvents: ['none', 'none'],
        hasDedicatedHighlightContentBlock: true,
      });
      expect(paperLayout.sheetBackground).not.toBe('rgba(0, 0, 0, 0)');
      expect(paperLayout.sheetHorizontalPadding).toBeLessThanOrEqual(44);
      expect(paperLayout.quotePaddingLeft).toBeLessThanOrEqual(12);
      expect(paperLayout.notePaddingTop).toBe(0);
      expect(paperLayout.highlightToNoteWidthRatio).toBeGreaterThanOrEqual(1.4);
      expect(paperLayout.highlightToNoteWidthRatio).toBeLessThanOrEqual(1.6);
      expect(paperLayout.titleToTextGap).toBeGreaterThanOrEqual(7);
      expect(paperLayout.titleToTextGap).toBeLessThanOrEqual(10);
      expect(paperLayout.withinDayEntryGap).toBeLessThanOrEqual(10);
      expect(paperLayout.excerptFontFamily).toContain('Gentium Book Plus');
      expect(paperLayout.excerptFontWeight).toBeLessThanOrEqual(400);
      expect(paperLayout.excerptLineHeight).toBeGreaterThan(
        paperLayout.excerptFontSize,
      );
      expect(paperLayout.excerptLineHeight).toBeLessThanOrEqual(
        paperLayout.excerptFontSize * 1.5,
      );
      expect(paperLayout.noteFontFamily).toContain('Gentium Book Plus');
      expect(paperLayout.dateFontSize).toBeGreaterThan(
        paperLayout.excerptFontSize,
      );
      expect(paperLayout.dateFontStyle).toBe('italic');
      expect(paperLayout.dateFontWeight).toBeGreaterThanOrEqual(700);
      expect(paperLayout.dateLetterSpacing).toBe('normal');
      await expect
        .soft(paperSheet)
        .toHaveScreenshot(
          await desktopScreenshotName(
            page,
            process.env.BROWSER_RECALL_PLAYWRIGHT_ENGINE === 'webkit'
              ? 'desktop-highlight-history-webkit.png'
              : 'desktop-highlight-history-amber.png',
          ),
          {
            animations: 'disabled',
          },
        );

      const unnotedEntry = entries.nth(1);
      const unnotedEdit = unnotedEntry.locator('.detail-note-action-btn.edit');
      const rimHoverPoint = await unnotedEntry.evaluate((entry) => {
        const sheet = entry.closest('.highlight-history-list');
        const content = entry.querySelector('.highlight-history-content');
        const sheetRect = sheet.getBoundingClientRect();
        const contentRect = content.getBoundingClientRect();
        return {
          x: sheetRect.left + 10,
          y: contentRect.top + Math.min(8, contentRect.height / 2),
        };
      });
      await page.mouse.move(rimHoverPoint.x, rimHoverPoint.y);
      await expect(unnotedEdit).toHaveCSS('opacity', '1');
      await unnotedEntry.locator('.highlight-history-content').hover();
      await expect(unnotedEdit).toHaveCSS('opacity', '1');
      await expect
        .soft(paperSheet)
        .toHaveScreenshot(
          await desktopScreenshotName(
            page,
            process.env.BROWSER_RECALL_PLAYWRIGHT_ENGINE === 'webkit'
              ? 'desktop-highlight-history-unnoted-hover-webkit.png'
              : 'desktop-highlight-history-unnoted-hover-amber.png',
          ),
          {
            animations: 'disabled',
          },
        );
      await unnotedEdit.click();
      const newNoteEditor = unnotedEntry.locator('.detail-note-editor');
      await expect(newNoteEditor).toBeFocused();
      const newNoteLayout = await unnotedEntry.evaluate((entry) => {
        const content = entry.querySelector('.highlight-history-content');
        const quote = entry.querySelector('.highlight-history-quote');
        const editor = entry.querySelector('.detail-note-editor');
        const quoteRect = quote.getBoundingClientRect();
        const editorRect = editor.getBoundingClientRect();
        return {
          hasNoteLayout: content.classList.contains('has-note'),
          columnCount: getComputedStyle(content)
            .gridTemplateColumns.split(' ')
            .filter(Boolean).length,
          editorIsRightOfHighlight: editorRect.left >= quoteRect.right,
          selectionInsideEditor: editor.contains(
            window.getSelection()?.anchorNode,
          ),
        };
      });
      expect(newNoteLayout).toEqual({
        hasNoteLayout: true,
        columnCount: 2,
        editorIsRightOfHighlight: true,
        selectionInsideEditor: true,
      });
      await expect
        .soft(paperSheet)
        .toHaveScreenshot(
          await desktopScreenshotName(
            page,
            process.env.BROWSER_RECALL_PLAYWRIGHT_ENGINE === 'webkit'
              ? 'desktop-highlight-history-unnoted-editor-webkit.png'
              : 'desktop-highlight-history-unnoted-editor-amber.png',
          ),
          {
            animations: 'disabled',
          },
        );
      await newNoteEditor.press('Escape');

      const firstPageTitle = pageGroups
        .first()
        .locator('.highlight-history-page-title');
      await expect(firstPageTitle).toHaveAttribute('role', 'link');
      await firstPageTitle.click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.openedExternalUrls(),
          ),
        )
        .toEqual([secondUrl]);
      await firstPageTitle.focus();
      await firstPageTitle.press('Enter');
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.openedExternalUrls(),
          ),
        )
        .toEqual([secondUrl, secondUrl]);
      await firstPageTitle.evaluate((title) => title.blur());

      const firstEntry = entries.first();
      const firstEntryActions = firstEntry.locator('.detail-note-action-btn');
      await pageGroups.first().locator('.highlight-history-meta').hover();
      await expect(firstEntryActions.first()).toHaveCSS('opacity', '0');
      await expect(firstEntryActions.last()).toHaveCSS('opacity', '0');
      await firstEntry.locator('.highlight-history-content').hover();
      await expect(firstEntryActions.first()).toHaveCSS('opacity', '1');
      await expect(firstEntryActions.last()).toHaveCSS('opacity', '1');
      const renderedNoteGeometry = await firstEntry.evaluate((entry) => {
        const body = entry.querySelector('.detail-note-body');
        const note = entry.querySelector('.detail-note-content');
        return {
          columnWidth: body.getBoundingClientRect().width,
          textWidth: note.getBoundingClientRect().width,
        };
      });
      await firstEntry.locator('.detail-note-action-btn.edit').click();
      const editor = firstEntry.locator(
        '.detail-note-editor[contenteditable="plaintext-only"]',
      );
      await expect(editor).toBeFocused();
      const editorGeometry = await firstEntry.evaluate((entry) => {
        const body = entry.querySelector('.detail-note-body');
        const editor = entry.querySelector('.detail-note-editor');
        return {
          columnWidth: body.getBoundingClientRect().width,
          textWidth: editor.getBoundingClientRect().width,
        };
      });
      expect(editorGeometry.columnWidth).toBeCloseTo(
        renderedNoteGeometry.columnWidth,
        1,
      );
      expect(editorGeometry.textWidth).toBeCloseTo(
        renderedNoteGeometry.textWidth,
        1,
      );
      await expect
        .soft(paperSheet)
        .toHaveScreenshot(
          await desktopScreenshotName(
            page,
            process.env.BROWSER_RECALL_PLAYWRIGHT_ENGINE === 'webkit'
              ? 'desktop-highlight-history-noted-editor-webkit.png'
              : 'desktop-highlight-history-noted-editor-amber.png',
          ),
          {
            animations: 'disabled',
          },
        );
      await expect(firstEntry.locator('textarea, input')).toHaveCount(0);
      const editorChrome = await editor.evaluate((element) => {
        const style = getComputedStyle(element);
        return {
          backgroundColor: style.backgroundColor,
          borderWidth: style.borderWidth,
          outlineStyle: style.outlineStyle,
          padding: style.padding,
        };
      });
      expect(editorChrome).toEqual({
        backgroundColor: 'rgba(0, 0, 0, 0)',
        borderWidth: '0px',
        outlineStyle: 'none',
        padding: '0px',
      });
      const confirmButton = firstEntry.locator(
        '.detail-note-action-btn.confirm',
      );
      await expect(confirmButton.locator('svg')).toHaveAttribute(
        'data-icon',
        'checkmark',
      );
      await editor.fill('Edited directly in place');
      await confirmButton.click();
      await expect(firstEntry.locator('.detail-note-content')).toHaveText(
        'Edited directly in place',
      );
      await expect
        .poll(async () => {
          const requests = await page.evaluate(() =>
            window.__desktopVisualHarness.bridgeActionInvocations(),
          );
          return requests.filter((request) => request.action === 'updateNote');
        })
        .toContainEqual({
          action: 'updateNote',
          noteSlug: 'highlight-second-page',
          note: 'Edited directly in place',
        });
      const followupEntry = page.locator(
        '.highlight-history-entry[data-note-slug="highlight-second-page-followup"]',
      );
      await followupEntry.locator('.highlight-history-content').hover();
      await followupEntry.locator('.detail-note-action-btn.delete').click();
      await expect(followupEntry).toHaveCount(0);
      await expect(
        pageGroups.first().locator('.highlight-history-entry'),
      ).toHaveCount(1);
      await expect(
        pageGroups.first().locator('.highlight-history-page-title'),
      ).toHaveText('Second highlight page');
      await page.locator('#exploreBtn').click();
      await expect(page.locator('#results [data-justif]')).toHaveCount(0);
    });
  }

  test('highlight history lays out date-grouped highlights on a paper sheet @webkit', async ({
    page,
  }) => {
    await checkHighlightHistoryPaper(
      page,
      page.context().browser().browserType().name() === 'chromium'
        ? 0
        : undefined,
    );
  });
  test('highlight history lays out date-grouped highlights with a reserved scrollbar', async ({
    page,
  }) => {
    await checkHighlightHistoryPaper(page, 11);
  });

  test('deleting a scrolled highlight keeps the neighboring content anchored', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(Date.UTC(2026, 6, 30, 12));
    const deletedSlug = fixtures.noteSlugs[10];
    const anchorSlug = fixtures.noteSlugs[11];
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: fixtures.historyEntries,
        extraSession: fixtures.extraSession,
      });
      await page.setViewportSize({ width: 1280, height: 500 });
      await page.locator('#highlightsHistoryBtn').click();

      const deletedEntry = page.locator(
        `.highlight-history-entry[data-note-slug="${deletedSlug}"]`,
      );
      await deletedEntry.evaluate((entry) =>
        entry.scrollIntoView({ block: 'center' }),
      );
      const anchorEntry = page.locator(
        `.highlight-history-entry[data-note-slug="${anchorSlug}"]`,
      );
      await anchorEntry.evaluate(
        (entry) => (entry.dataset.stabilityProbe = 'retained'),
      );
      await deletedEntry.locator('.highlight-history-content').hover();
      const before = await highlightHistoryViewportState(page, anchorSlug);
      await deletedEntry.locator('.detail-note-action-btn.delete').click();
      await expect(deletedEntry).toHaveCount(0);
      await expect(anchorEntry).toHaveAttribute(
        'data-stability-probe',
        'retained',
      );

      const after = await highlightHistoryViewportState(page, anchorSlug);
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(
        1,
      );
      expect(Math.abs(after.anchorTop - before.anchorTop)).toBeLessThanOrEqual(
        1,
      );
      expect(after.entries).toEqual(
        before.entries.filter((entry) => entry.slug !== deletedSlug),
      );
    });
  });

  test('an external highlight mutation keeps the Book reading position across batches @webkit', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(
      Date.UTC(2026, 6, 30, 12),
      205,
    );
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: fixtures.historyEntries,
        extraSession: fixtures.extraSession,
      });
      await page.setViewportSize({ width: 1280, height: 500 });
      await page.locator('#highlightsHistoryBtn').click();
      const entries = page.locator('.highlight-history-entry');
      await expect(entries).toHaveCount(205);
      const main = page.locator('.main');
      const before = await main.evaluate((element) => {
        element.scrollTop = 600;
        const viewportTop = element.getBoundingClientRect().top;
        const anchor = [
          ...element.querySelectorAll('.highlight-history-entry'),
        ].find((entry) => entry.getBoundingClientRect().bottom > viewportTop);
        anchor.dataset.refreshProbe = 'before';
        return {
          slug: anchor.dataset.noteSlug,
          offset: anchor.getBoundingClientRect().top - viewportTop,
          scrollTop: element.scrollTop,
        };
      });
      expect(before.scrollTop).toBe(600);

      await page.evaluate(() =>
        window.__desktopVisualHarness.emitRuntimeMessage({
          action: 'mutation',
          type: 'note',
          noteSlug: 'external-highlight',
        }),
      );
      await expect(page.locator('[data-refresh-probe="before"]')).toHaveCount(
        0,
      );
      await expect(entries).toHaveCount(205);
      await expect
        .poll(() =>
          page
            .locator('#results')
            .evaluate((element) => element.style.minHeight),
        )
        .toBe('');
      const after = await entries
        .and(page.locator(`[data-note-slug="${before.slug}"]`))
        .evaluate((entry) => {
          const main = entry.closest('.main');
          return {
            offset:
              entry.getBoundingClientRect().top -
              main.getBoundingClientRect().top,
            scrollTop: main.scrollTop,
          };
        });
      expect(after).toEqual({
        offset: before.offset,
        scrollTop: before.scrollTop,
      });
    });
  });

  // Scroll regression tests must cover daemon notifications and user scrolling
  // between delayed refresh batches.
  test('scrolling slightly while Book refreshes keeps the visible highlight in place @webkit', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(
      Date.UTC(2026, 6, 30, 12),
      205,
    );
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        ...fixtures,
      });
      await page.setViewportSize({ width: 1280, height: 500 });
      await page.locator('#highlightsHistoryBtn').click();
      await expect(page.locator('.highlight-history-entry')).toHaveCount(205);
      await page.locator('.main').evaluate((main) => (main.scrollTop = 600));
      const releaseContinuation = await holdHighlightHistoryContinuation(page);
      await page.evaluate(() =>
        window.__desktopVisualHarness.emitRuntimeMessage({
          action: 'mutation',
          type: 'note',
          noteSlug: 'external-highlight',
        }),
      );
      await expect(page.locator('.highlight-history-entry')).toHaveCount(100);
      const anchor = page.locator(
        `.highlight-history-entry[data-note-slug="${fixtures.noteSlugs[99]}"]`,
      );
      const before = await anchor.evaluate((entry) => {
        const main = entry.closest('.main');
        main.scrollTop = 35;
        const viewport = main.getBoundingClientRect();
        return {
          offset: entry.getBoundingClientRect().top - viewport.top,
          height: viewport.height,
          scrollTop: main.scrollTop,
        };
      });
      expect(before.scrollTop).toBe(35);
      expect(before.offset).toBeGreaterThan(0);
      expect(before.offset).toBeLessThan(before.height);
      await releaseContinuation();
      await expect(page.locator('.highlight-history-entry')).toHaveCount(205);
      await expect
        .poll(() =>
          page.locator('#results').evaluate((el) => el.style.minHeight),
        )
        .toBe('');
      const after = await anchor.evaluate(
        (entry) =>
          entry.getBoundingClientRect().top -
          entry.closest('.main').getBoundingClientRect().top,
      );
      expect(Math.abs(after - before.offset)).toBeLessThanOrEqual(1);
    });
  });

  test('editing a scrolled highlight keeps its entry and surrounding content anchored', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(Date.now());
    const editedSlug = fixtures.noteSlugs[10];
    const replacementSlug = `${editedSlug}-updated-1`;
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: fixtures.historyEntries,
        extraSession: fixtures.extraSession,
      });
      await page.setViewportSize({ width: 1280, height: 500 });
      await page.locator('#highlightsHistoryBtn').click();

      const editedEntry = page.locator(
        `.highlight-history-entry[data-note-slug="${editedSlug}"]`,
      );
      await editedEntry.scrollIntoViewIfNeeded();
      await page.locator('.main').evaluate((main) => (main.scrollTop += 80));
      await editedEntry.evaluate(
        (entry) => (entry.dataset.stabilityProbe = 'retained'),
      );
      const before = await highlightHistoryViewportState(page, editedSlug);

      await editedEntry.locator('.highlight-history-content').hover();
      await editedEntry.locator('.detail-note-action-btn.edit').click();
      const editing = await highlightHistoryViewportState(page, editedSlug);
      expect(
        Math.abs(editing.scrollTop - before.scrollTop),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(editing.anchorTop - before.anchorTop),
      ).toBeLessThanOrEqual(1);

      const editor = editedEntry.locator('.detail-note-editor');
      await editor.fill('Edited without moving the history');
      await editedEntry.locator('.detail-note-action-btn.confirm').click();
      const replacementEntry = page.locator(
        `.highlight-history-entry[data-note-slug="${replacementSlug}"]`,
      );
      await expect(replacementEntry).toHaveAttribute(
        'data-stability-probe',
        'retained',
      );
      await expect(replacementEntry.locator('.detail-note-content')).toHaveText(
        'Edited without moving the history',
      );

      const after = await highlightHistoryViewportState(page, replacementSlug);
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(
        1,
      );
      expect(Math.abs(after.anchorTop - before.anchorTop)).toBeLessThanOrEqual(
        1,
      );
      expect(after.entries).toEqual(
        before.entries.map((entry) =>
          entry.slug === editedSlug
            ? {
                ...entry,
                slug: replacementSlug,
                note: 'Edited without moving the history',
              }
            : entry,
        ),
      );
    });
  });

  test('confirming an unchanged highlight note does not hide the next external edit', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(Date.now(), 3);
    const noteSlug = fixtures.noteSlugs[0];
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: fixtures.historyEntries,
        extraSession: fixtures.extraSession,
        updateNoteDelayMs: 150,
      });
      await page.locator('#highlightsHistoryBtn').click();

      const entry = page.locator(
        `.highlight-history-entry[data-note-slug="${noteSlug}"]`,
      );
      await entry.locator('.highlight-history-content').hover();
      await entry.locator('.detail-note-action-btn.edit').click();
      await entry.locator('.detail-note-editor').fill('Stable note 00');
      await entry.locator('.detail-note-action-btn.confirm').click();
      await expect
        .poll(async () => {
          const requests = await page.evaluate(() =>
            window.__desktopVisualHarness.bridgeActionInvocations(),
          );
          return requests.some((request) => request.action === 'updateNote');
        })
        .toBe(true);

      const replacementSlug = await page.evaluate(
        ({ oldSlug, noteText }) =>
          window.__desktopVisualHarness.updateNoteExternally(oldSlug, noteText),
        {
          oldSlug: noteSlug,
          noteText: 'Edited from another surface',
        },
      );

      const replacement = page.locator(
        `.highlight-history-entry[data-note-slug="${replacementSlug}"]`,
      );
      await expect(replacement.locator('.detail-note-content')).toHaveText(
        'Edited from another surface',
      );
      await expect(entry).toHaveCount(0);
    });
  });

  test('deleting the final highlight renders the empty state', async ({
    page,
  }) => {
    const fixtures = denseHighlightHistoryFixtures(Date.now(), 1);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: fixtures.historyEntries,
        extraSession: fixtures.extraSession,
      });
      await page.locator('#highlightsHistoryBtn').click();

      await page.locator('.highlight-history-content').hover();
      await page
        .locator('.highlight-history-entry .detail-note-action-btn.delete')
        .click();

      await expect(
        page.locator('#results .highlight-history-entry'),
      ).toHaveCount(0);
      await expect(page.locator('#results .no-results')).toHaveText(
        'No results',
      );
    });
  });

  test('Book orders highlights within each day across paginated responses @webkit', async ({
    page,
  }) => {
    const now = Date.UTC(2026, 6, 30, 1, 45);
    const fixtures = denseHighlightHistoryFixtures(now, 240);
    const interleavedIndex = 101;
    const interleavedSlug = fixtures.noteSlugs[interleavedIndex];
    const firstPage =
      fixtures.extraSession[
        `page:${generateSlugFromUrl(fixtures.historyEntries[0].url)}`
      ];
    const secondUrl = 'https://example.com/interleaved-highlight';
    const secondSlug = generateSlugFromUrl(secondUrl);
    firstPage.childIds.splice(interleavedIndex, 1);
    fixtures.extraSession[`page:${secondSlug}`] = {
      ...firstPage,
      slug: secondSlug,
      url: secondUrl,
      title: 'Interleaved highlight',
      childIds: [`note:${interleavedSlug}`],
    };
    fixtures.extraSession[`note:${interleavedSlug}`].url = secondUrl;
    fixtures.historyEntries[interleavedIndex].url = secondUrl;
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: fixtures.historyEntries,
        extraSession: fixtures.extraSession,
      });
      await page.setViewportSize({ width: 1280, height: 500 });
      const releaseContinuation = await holdHighlightHistoryContinuation(page);
      await page.locator('#highlightsHistoryBtn').click();

      const entries = page.locator('.highlight-history-entry');
      await expect(entries).toHaveCount(100);
      await releaseContinuation();
      await expect(entries).toHaveCount(240);
      await expect(page.locator('.highlight-history-date-label')).toHaveText([
        '260730',
        '260729',
      ]);
      const expectedOrder = [
        ...fixtures.noteSlugs.slice(0, 106).reverse(),
        ...fixtures.noteSlugs.slice(106).reverse(),
      ];
      expect(
        await entries.evaluateAll((nodes) =>
          nodes.map((node) => node.dataset.noteSlug),
        ),
      ).toEqual(expectedOrder);

      const groups = page.locator(
        '[data-highlight-history-date="260730"] .highlight-history-page-group',
      );
      await expect(groups).toHaveCount(3);
      const separator = groups.nth(1).locator('.highlight-history-entry');
      await expect(separator).toHaveAttribute(
        'data-note-slug',
        interleavedSlug,
      );
      const survivor = groups
        .last()
        .locator('.highlight-history-entry')
        .first();
      await survivor.evaluate(
        (entry) => (entry.dataset.mergeProbe = 'retained'),
      );
      await separator.locator('.highlight-history-content').hover();
      await separator.locator('.detail-note-action-btn.delete').click();
      await expect(entries).toHaveCount(239);
      await expect(groups).toHaveCount(1);
      await expect(
        groups.first().locator('[data-merge-probe="retained"]'),
      ).toHaveAttribute('data-note-slug', fixtures.noteSlugs[100]);
      expect(
        await entries.evaluateAll((nodes) =>
          nodes.map((node) => node.dataset.noteSlug),
        ),
      ).toEqual(expectedOrder.filter((slug) => slug !== interleavedSlug));
    });
  });

  test('history search opens details for a visit-only page without a durable checkpoint', async ({
    page,
  }) => {
    const url =
      'https://techcrunch.com/2026/05/27/tech-ceos-are-apparently-suffering-from-ai-psychosis/';
    const timestamp = new Date('2026-05-28T08:00:00Z').getTime();
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        searchHistoryResults: [
          {
            url,
            title:
              'Tech CEOs are apparently suffering from AI psychosis | TechCrunch',
            timestamp,
            score: 5,
          },
        ],
      });

      await commitDesktopSearch(page, 'tech ceo');
      const row = page.locator(`.result-row[data-url="${url}"]`);
      await expect(row).toBeVisible();
      await row.locator('.att-ctrl-btn').click({ force: true });

      await expect(page.locator('.page-detail-card')).toBeVisible();
      await expect(page.locator('.detail-url a')).toHaveText(url);
      await expect(page.locator('.detail-page-note-add')).toHaveCount(0);
      await expect(page.locator('.page-detail-body')).not.toContainText(
        'Failed to load page details',
      );
    });
  });

  test('page detail URL opens through the desktop bridge', async ({ page }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
      });

      const url = 'https://example.com/product-research';
      const row = page.locator(`.result-row[data-url="${url}"]`);
      await row.locator('.att-ctrl-btn').click({ force: true });

      const detailUrl = page.locator('.detail-url a');
      await expect(detailUrl).toHaveText(url);
      await expect(detailUrl).toHaveCSS('cursor', 'pointer');
      await detailUrl.click();

      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.openedExternalUrls(),
          ),
        )
        .toEqual([url]);
    });
  });

  test('page detail snapshot opens on single click and has a separate folder action', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
      });

      const row = page.locator(
        '.result-row[data-url="https://example.com/product-research"]',
      );
      await row.locator('.att-ctrl-btn').click({ force: true });

      const snapshotRow = page.locator('.detail-snapshot-row');
      await expect(snapshotRow).toBeVisible();
      await expect(snapshotRow).toHaveCSS('cursor', 'pointer');
      await snapshotRow.screenshot({
        path: test.info().outputPath('snapshot-actions.png'),
      });
      const snapshotRequest = await snapshotRow.evaluate((el) => {
        const section = el.closest('.detail-snapshots');
        return {
          slug: section.dataset.slug,
          timestamp: Number(el.dataset.ts),
        };
      });

      await snapshotRow.click();

      await expect
        .poll(() =>
          page.evaluate(() => window.__desktopVisualHarness.openedSnapshots()),
        )
        .toEqual([snapshotRequest]);

      const folderButton = snapshotRow.getByRole('button', {
        name: 'Open snapshot folder',
      });
      await folderButton.click();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .filter((request) => request.action === 'openSnapshotDirectory'),
          ),
        )
        .toEqual([{ action: 'openSnapshotDirectory', ...snapshotRequest }]);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.openedSnapshots(),
        ),
      ).toEqual([snapshotRequest]);
    });
  });

  test('page detail keeps snapshot visible when backend delete fails', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
        deleteSnapshotFails: true,
      });

      const row = page.locator(
        '.result-row[data-url="https://example.com/product-research"]',
      );
      await row.hover();
      await row.locator('.att-ctrl-btn').click({ force: true });

      const snapshotRow = page.locator('.detail-snapshot-row');
      await expect(snapshotRow).toBeVisible();
      await page.locator('.detail-snapshot-delete').click();

      await expect(snapshotRow).toBeVisible();
    });
  });

  test('recycle bin updates immediately after deleting a snapshot', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
      });

      await expect(page.locator('#recycleBinBtn')).toBeHidden();
      const row = page.locator(
        '.result-row[data-url="https://example.com/product-research"]',
      );
      await row.locator('.att-ctrl-btn').click({ force: true });
      const snapshotRow = page.locator('.detail-snapshot-row');
      await expect(snapshotRow).toBeVisible();
      const snapshotKey = await snapshotRow.evaluate((el) => {
        const section = el.closest('.detail-snapshots');
        return `snapshot:${section.dataset.slug}-${el.dataset.ts}`;
      });

      await page.locator('.detail-snapshot-delete').click();

      await expect(page.locator('#recycleBinBtn')).toBeVisible();
      await expect(page.locator('#recycleBinCount')).toHaveText('1');
      await page.keyboard.press('Escape');
      await page.locator('#recycleBinBtn').click();
      await expect(page.locator('.recycle-card-key')).toHaveText(snapshotKey);
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .recycleBinKeys()
              .map((entry) => entry.key),
          ),
        )
        .toEqual([snapshotKey]);
    });
  });

  test('page detail keeps the highlight width when editing adds a classic scrollbar', async ({
    playwright,
    browserName,
  }, testInfo) => {
    test.skip(browserName !== 'chromium', 'Uses Chromium classic scrollbars');
    const browser = await playwright.chromium.launch({
      channel: testInfo.project.use.channel,
      ignoreDefaultArgs: ['--hide-scrollbars'],
    });
    try {
      const page = await browser.newPage({
        timezoneId: 'UTC',
        viewport: { width: 1280, height: 900 },
      });
      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          setupComplete: true,
          includeDetailListMembership: true,
        });
        await page
          .locator(
            '.result-row[data-url="https://example.com/product-research"] .att-ctrl-btn',
          )
          .click({ force: true });
        const card = page.locator('.page-detail-card');
        const entry = card.locator('.detail-note-entry').nth(1);
        await expect(entry).toBeVisible();
        await page.addStyleTag({
          content: `
            .page-detail-body { scrollbar-width: auto; scrollbar-color: auto; }
            .page-detail-body::-webkit-scrollbar { width: 11px; }
          `,
        });
        const { height } = await card.boundingBox();
        await page.setViewportSize({
          width: 1280,
          height: Math.ceil((height + 5) / 0.7),
        });
        const measure = () =>
          entry.evaluate((row) => {
            const body = row.closest('.page-detail-body');
            return {
              overflows: body.scrollHeight > body.clientHeight,
              gutter: body.offsetWidth - body.clientWidth,
              quoteWidth: row
                .querySelector('.detail-note-excerpt')
                .getBoundingClientRect().width,
            };
          });
        const before = await measure();
        await card.screenshot({
          path: testInfo.outputPath('page-detail-before-edit.png'),
        });
        await entry.locator('.detail-note-action-btn.edit').click();
        await expect(entry.locator('.detail-note-editor')).toBeFocused();
        const after = await measure();
        await card.screenshot({
          path: testInfo.outputPath('page-detail-during-edit.png'),
        });
        expect(before.overflows).toBe(false);
        expect(after.overflows).toBe(true);
        expect(after.gutter).toBeGreaterThanOrEqual(11);
        expect(after.quoteWidth).toBe(before.quoteWidth);
      });
    } finally {
      await browser.close();
    }
  });

  test('recycle bin updates immediately after deleting a note', async ({
    page,
  }, testInfo) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
      });

      await expect(page.locator('#recycleBinBtn')).toBeHidden();
      const row = page.locator(
        '.result-row[data-url="https://example.com/product-research"]',
      );
      await row.evaluate((element) => {
        element.dataset.noteMutationRefreshProbe = 'stale';
      });
      await row.locator('.att-ctrl-btn').click({ force: true });

      const noteEntry = page
        .locator('.detail-note-entry')
        .filter({ hasText: 'Important highlighted passage' });
      await expect(noteEntry).toBeVisible();
      const noteKey = await noteEntry.evaluate(
        (el) => `note:${el.dataset.noteSlug}`,
      );

      await noteEntry.screenshot({
        path: testInfo.outputPath('page-detail-highlight.png'),
      });
      const edit = noteEntry.locator('.detail-note-action-btn.edit');
      const remove = noteEntry.locator('.detail-note-action-btn.delete');
      const quote = noteEntry.locator('.detail-note-excerpt');
      const annotation = noteEntry.locator('.detail-note-content');
      const quoteWidth = (await quote.boundingBox()).width;
      const noteWidth = (await annotation.boundingBox()).width;
      await expect(remove).toBeHidden();
      await edit.click();
      await expect(remove).toBeVisible();
      await expect(edit).toBeHidden();
      const editor = noteEntry.locator('.detail-note-editor');
      expect((await quote.boundingBox()).width).toBe(quoteWidth);
      expect((await editor.boundingBox()).width).toBe(noteWidth);
      await editor.press('Escape');
      await expect(remove).toBeHidden();
      expect((await quote.boundingBox()).width).toBe(quoteWidth);
      expect((await annotation.boundingBox()).width).toBe(noteWidth);
      await edit.click();
      await remove.click();

      await expect(row).not.toHaveAttribute(
        'data-note-mutation-refresh-probe',
        'stale',
      );
      await expect(page.locator('#recycleBinBtn')).toBeVisible();
      await expect(page.locator('#recycleBinCount')).toHaveText('1');
      await page.keyboard.press('Escape');
      await page.locator('#recycleBinBtn').click();
      await expect(page.locator('.recycle-card-key')).toHaveText(noteKey);
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .recycleBinKeys()
              .map((entry) => entry.key),
          ),
        )
        .toEqual([noteKey]);
    });
  });

  test('recycle bin refreshes from daemon orphaned mutations', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeDetailListMembership: true,
      });

      await expect(page.locator('#recycleBinBtn')).toBeHidden();
      await page.evaluate(() =>
        window.__desktopVisualHarness.deleteNoteExternally(
          'highlight-product-research',
        ),
      );

      await expect(page.locator('#recycleBinBtn')).toBeVisible();
      await expect(page.locator('#recycleBinCount')).toHaveText('1');
      await page.locator('#recycleBinBtn').click();
      await expect(page.locator('.recycle-card-key')).toHaveText(
        'note:highlight-product-research',
      );

      await page.evaluate(() =>
        window.__desktopVisualHarness.deleteNoteExternally(
          'highlight-product-research-array',
        ),
      );

      await expect(page.locator('#recycleBinCount')).toHaveText('2');
      await expect(page.locator('.recycle-card-key')).toHaveText([
        'note:highlight-product-research',
        'note:highlight-product-research-array',
      ]);
    });
  });

  test('delayed recycle refresh does not reopen recycle bin after navigating away', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeRecycleBin: true,
        readDesktopValueDelayMs: 80,
      });

      await expect(page.locator('#recycleBinBtn')).toBeVisible();
      await page.locator('#recycleBinBtn').click();
      await expect(page.locator('#recycleBinLayout.visible')).toBeVisible();

      await page.evaluate(() =>
        window.__desktopVisualHarness.deleteNoteExternally('deleted-note'),
      );
      await page.locator('#exploreBtn').click();

      await expect(page.locator('#exploreBtn')).toHaveClass(/active/);
      await expect(page.locator('#recycleBinLayout.visible')).toHaveCount(0);
      await expect(page.locator('#relatedChart.visible')).toBeVisible();

      await page.waitForTimeout(160);
      await expect(page.locator('#exploreBtn')).toHaveClass(/active/);
      await expect(page.locator('#recycleBinLayout.visible')).toHaveCount(0);
    });
  });

  test('recycle bin count matches the restorable item list', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeRecycleBin: true,
      });

      await expect(page.locator('#recycleBinCount')).toHaveText('3');
      await page.locator('#recycleBinBtn').click();

      await expect(page.locator('.recycle-card')).toHaveCount(3);
      await expect(page.locator('.recycle-card-key')).toHaveText([
        'note:deleted-note',
        'list:deleted-list',
        /^snapshot:/,
      ]);
      await expect(page.getByText('note:replaced-note')).toHaveCount(0);
      await expect(page.locator('#recycleBinCount')).toHaveText('3');
    });
  });

  test('empty recycle bin immediately clears the count and rendered list', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        includeRecycleBin: true,
      });

      await page.locator('#recycleBinBtn').click();
      await expect(page.locator('.recycle-card')).toHaveCount(3);
      await expect(page.locator('#recycleBinCount')).toHaveText('3');

      await page.locator('.empty-bin-btn').click();

      await expect(page.locator('.recycle-card')).toHaveCount(0);
      await expect(page.locator('#recycleBinEmpty')).toBeVisible();
      await expect(page.locator('#recycleBinCount')).toHaveText('');
      await expect(page.locator('#recycleBinBtn')).toBeHidden();
      await expect
        .poll(() =>
          page.evaluate(() => window.__desktopVisualHarness.recycleBinKeys()),
        )
        .toEqual([]);
    });
  });

  test('settings menu and numeric stepper support keyboard and pointer input @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, { setupComplete: true });
      await page.locator('#settingsBtn').click();

      const theme = page.getByRole('button', { name: 'Theme Light' });
      await theme.focus();
      await theme.press('ArrowDown');
      const options = page.getByRole('listbox', { name: 'Theme' });
      await expect(options.getByRole('option', { selected: true })).toHaveText(
        'Light',
      );
      await expect(
        options.getByRole('option', { name: 'Light' }),
      ).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(options.getByRole('option', { name: 'Dark' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(options).toBeHidden();
      await expect(theme).toBeFocused();
      await theme.click();
      await options.getByRole('option', { name: 'Dark' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(
        page.getByRole('button', { name: 'Theme Dark' }),
      ).toBeFocused();

      const batch = page.getByRole('spinbutton', {
        name: 'History loading batch size',
      });
      await batch
        .locator('..')
        .getByRole('button', { name: '+1', exact: true })
        .click();
      await expect(batch).toHaveValue('11');
      await batch.press('ArrowDown');
      await batch.press('Tab');
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .filter(
                ({ action, key }) =>
                  action === 'saveSettingsKey' && key === 'historyFileBatch',
              )
              .map(({ value }) => value),
          ),
        )
        .toEqual([11, 10]);
    });
  });

  test('settings keeps the latest batch size after an earlier save fails @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, { setupComplete: true });
      await page.locator('#settingsBtn').click();
      await page.evaluate(() => {
        const invoke = window.__TAURI__.core.invoke;
        const firstSave = new Promise((resolve) => {
          window.__releaseFailedBatchSave = resolve;
        });
        window.__TAURI__.core.invoke = async (command, payload) => {
          const request = payload?.request;
          if (
            command === 'bridge_action' &&
            request?.action === 'saveSettingsKey' &&
            request.key === 'historyFileBatch'
          ) {
            if (request.value === 11) {
              window.__batchSaveIsWaiting = true;
              await firstSave;
              return {
                success: false,
                error: 'Could not save the first batch size',
              };
            }
            if (request.value === 14) {
              return {
                success: false,
                error: 'Could not save the last batch size',
              };
            }
          }
          return invoke(command, payload);
        };
      });

      const batch = page.getByRole('spinbutton', {
        name: 'History loading batch size',
      });
      const increment = batch
        .locator('..')
        .getByRole('button', { name: '+1', exact: true });
      await expect(batch).toHaveValue('10');
      await increment.click();
      await page.waitForFunction(() => window.__batchSaveIsWaiting);
      await increment.click();
      await expect(batch).toHaveValue('12');
      await page.evaluate(() => window.__releaseFailedBatchSave());

      await expect(page.locator('#errorBubble')).toContainText(
        'Could not save the first batch size',
      );
      const persistedSettings = () =>
        page.evaluate(() =>
          window.__desktopVisualHarness.sessionValue('manifest:settings'),
        );
      await expect
        .poll(persistedSettings)
        .toMatchObject({ historyFileBatch: 12 });
      await expect(batch).toHaveValue('12');

      await increment.click();
      await expect
        .poll(persistedSettings)
        .toMatchObject({ historyFileBatch: 13 });

      await increment.click();
      await expect(page.locator('#errorBubble')).toContainText(
        'Could not save the last batch size',
      );
      await expect(batch).toHaveValue('13');
      expect(await persistedSettings()).toMatchObject({ historyFileBatch: 13 });
    });
  });

  test('settings distinguishes matching browser profiles and shows only browsers active today @webkit', async ({
    page,
  }) => {
    const now = Date.UTC(2026, 10, 24, 12);
    await page.clock.setFixedTime(now);
    const brave = {
      browserName: 'Brave',
      browserProfile: null,
      extensionId: 'abcdefghijklmnop',
      approvedAt: now - 10 * 86400000,
      lastSeen: now - 60_000,
      connected: false,
    };
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        pairedBrowsers: [
          { ...brave, browserId: 'brave-profile-a' },
          { ...brave, browserId: 'brave-profile-b' },
          {
            browserId: 'old-chrome',
            browserName: 'Chrome',
            browserProfile: 'Default profile',
            extensionId: 'abcdefghijklmnop',
            approvedAt: now - 10 * 86400000,
            lastSeen: now - 3 * 86400000,
            connected: false,
          },
        ],
      });

      await page.locator('#settingsBtn').click();
      await expect(page.getByText('Connection')).toBeVisible();
      await expect(page.getByText('Browsers active today')).toBeVisible();
      const rows = page.locator('.paired-browser');
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText('brave-profile-a');
      await expect(rows.nth(1)).toContainText('brave-profile-b');
      const revoke = rows.nth(1).getByRole('button', { name: 'Revoke' });
      await expect(revoke).toHaveAccessibleDescription(
        /Brave.*brave-profile-b/,
      );
      await expect(rows.nth(1)).not.toContainText('null');
      await expect(page.getByText('Google Chrome')).toHaveCount(0);
      await expect(page.getByText('Desktop Shell')).toHaveCount(0);
      await expect(page.locator('#storagePath')).toHaveText(
        '/tmp/browser-recall-visual',
      );
      await expect(page.locator('#storageDeviceName')).toHaveText(
        'Device visual-device',
      );

      await revoke.press('Enter');
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .filter(({ action }) => action === 'revokePairedBrowser'),
          ),
        )
        .toEqual([
          {
            action: 'revokePairedBrowser',
            browserId: 'brave-profile-b',
            extensionId: brave.extensionId,
          },
        ]);
    });
  });

  test('open settings refreshes browser activity and disconnect status from shell updates', async ({
    page,
  }) => {
    const now = Date.now();
    const browser = {
      browserId: 'long-running-orion',
      browserName: 'Orion',
      browserProfile: null,
      extensionId: 'abcdefghijklmnop',
      approvedAt: now - 14 * 86400000,
      lastSeen: now - 7 * 86400000,
      connected: true,
    };
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        pairedBrowsers: [browser],
      });
      await page.locator('#settingsBtn').click();
      await expect(page.locator('.paired-browser-name')).toHaveText('Orion');
      await expect(page.locator('.paired-browser-status')).toContainText(
        'Connected',
      );
      const staleTimestamp = await page
        .locator('.paired-browser-profile')
        .textContent();
      await page.evaluate(() => {
        document.getElementById('launchAtLoginToggle').checked = false;
      });

      browser.lastSeen = now;
      await page.evaluate((updated) => {
        window.__desktopVisualHarness.updatePairedBrowsers([updated]);
      }, browser);
      await expect(page.locator('.paired-browser-profile')).not.toHaveText(
        staleTimestamp,
      );
      await expect(page.locator('#launchAtLoginToggle')).not.toBeChecked();

      browser.connected = false;
      await page.evaluate((updated) => {
        window.__desktopVisualHarness.updatePairedBrowsers([updated]);
      }, browser);
      await expect(page.locator('.paired-browser-status')).toContainText(
        'Disconnected',
      );
      await expect(page.locator('#settingsModal')).toHaveClass(/open/);
    });
  });

  test('review requests stay out of rule editing after preview @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        appStoreBuild: true,
        saveListMetaDelayMs: 6000,
      });
      const now = Date.now();
      await page.clock.install({ time: new Date(now) });
      await page.clock.pauseAt(new Date(now + 1000));
      await page.locator('#createListBtn').click();
      await page
        .locator('.inline-list-create')
        .fill('Pending review opportunity');
      await page.locator('.inline-list-create').press('Enter');
      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await page.locator('#inboxToggleBtn').click();
      await page.locator('#rulesAddBtn').click();
      await page.locator('.rule-edit-input').fill('needle');
      await page.locator('.rule-preview-btn').click();
      await page.clock.runFor(11000);
      await expect(page.locator('.rule-entry.rule-editing')).toBeVisible();
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness
            .bridgeActionInvocations()
            .filter((request) => request.action === 'requestAppReview'),
        ),
      ).toHaveLength(0);
    });
  });

  test('review requests cancel after dispatch when the user opens an editor @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        appStoreBuild: true,
        requestAppReviewDelayMs: 6000,
      });
      const now = Date.now();
      await page.clock.install({ time: new Date(now) });
      await page.clock.pauseAt(new Date(now + 1000));
      await page.locator('#createListBtn').click();
      await page.locator('.inline-list-create').fill('Delayed review');
      await page.locator('.inline-list-create').press('Enter');
      await page.clock.runFor(3100);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__desktopVisualHarness
                .bridgeActionInvocations()
                .filter((request) => request.action === 'requestAppReview')
                .length,
          ),
        )
        .toBe(1);
      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await page.locator('#inboxToggleBtn').click();
      await page.locator('#rulesAddBtn').click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__desktopVisualHarness
                .bridgeActionInvocations()
                .filter((request) => request.action === 'cancelAppReview')
                .length,
          ),
        )
        .toBeGreaterThan(0);
      await page.clock.runFor(10000);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.reviewPresentations(),
        ),
      ).toHaveLength(0);
    });
  });

  test('review requests wait through a visible error and recover after the error fades @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        appStoreBuild: true,
        saveSettingsKeyFailureKey: 'captureSnapshotVideo',
      });
      const now = Date.now();
      await page.clock.install({ time: new Date(now) });
      await page.clock.pauseAt(new Date(now + 1000));
      await page.locator('#settingsBtn').click();
      await page.locator('#captureSnapshotVideo').locator('..').click();
      await expect(page.locator('#errorBubble')).toContainText(
        'Could not persist captureSnapshotVideo',
      );
      await page.locator('#settingsClose').click();
      const createList = async (name) => {
        await page.locator('#createListBtn').click();
        await page.locator('.inline-list-create').fill(name);
        await page.locator('.inline-list-create').press('Enter');
        await expect(
          page.locator('.sidebar-item .label', { hasText: name }),
        ).toBeVisible();
      };
      await createList('Blocked by error');
      await page.clock.runFor(3100);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.reviewPresentations(),
        ),
      ).toHaveLength(0);
      await page.clock.runFor(1500);
      await expect(page.locator('#errorBubble')).toHaveCSS('opacity', '0');
      await createList('Allowed after error');
      await page.clock.runFor(3100);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.reviewPresentations(),
        ),
      ).toHaveLength(1);
    });
  });

  test('a completed search creates a review opportunity while reading results @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        appStoreBuild: true,
      });
      await page.locator('#searchDraftInput').fill('example');
      await page.locator('#searchDraftInput').press('Enter');
      await expect(page.locator('#contentSearchSpinner')).toBeHidden();
      await expect
        .poll(() =>
          page.evaluate(
            () => window.__desktopVisualHarness.reviewPresentations().length,
          ),
        )
        .toBe(1);
    });
  });

  test('reading Book creates a review opportunity without editing @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        appStoreBuild: true,
      });
      await page.locator('#highlightsHistoryBtn').click();
      await expect(page.locator('#highlightsHistoryBtn')).toHaveClass(/active/);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.__desktopVisualHarness
                .bridgeActionInvocations()
                .filter((request) => request.action === 'requestAppReview')
                .length,
          ),
        )
        .toBe(1);
    });
  });

  for (const appStoreBuild of [false, true]) {
    test(`review requests wait for a completed action and a quiet desktop, App Store build: ${appStoreBuild} @webkit`, async ({
      page,
    }) => {
      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          setupComplete: true,
          appStoreBuild,
          saveListMetaDelayMs: 1000,
        });
        const clockStart = Date.now();
        await page.clock.install({ time: new Date(clockStart) });
        await page.clock.pauseAt(new Date(clockStart + 1000));
        const requests = () =>
          page.evaluate(
            () =>
              window.__desktopVisualHarness
                .bridgeActionInvocations()
                .filter((request) => request.action === 'requestAppReview')
                .length,
          );
        const createList = async (name) => {
          await page.locator('#createListBtn').click();
          await page.locator('.inline-list-create').fill(name);
          await page.locator('.inline-list-create').press('Enter');
          await page.clock.runFor(1000);
          await expect(
            page.locator('.sidebar-item .label', { hasText: name }),
          ).toBeVisible();
        };
        await page.clock.runFor(10_000);
        expect(await requests()).toBe(0);

        await createList('Review cancelled by activity');
        await page.clock.runFor(1000);
        await page.mouse.move(800, 260);
        await page.clock.runFor(4000);
        expect(await requests()).toBe(0);

        await page.locator('#createListBtn').click();
        await page
          .locator('.inline-list-create')
          .fill('Review blocked by dialog');
        await page.locator('.inline-list-create').press('Enter');
        // Complete the save after Settings opens, so the busy guard is exercised.
        await page.locator('#settingsBtn').click();
        await page.clock.runFor(6000);
        await expect(
          page.locator('.sidebar-item .label', {
            hasText: 'Review blocked by dialog',
          }),
        ).toBeVisible();
        expect(await requests()).toBe(0);
        await expect(page.locator('#desktopUpdatesSection')).toBeVisible({
          visible: !appStoreBuild,
        });
        await page.locator('#settingsClose').click();

        await createList('Review cancelled by switching away');
        // Headless tabs retain focus; deliver the webview's blur event explicitly.
        // The native bridge separately checks AppKit application/window focus.
        await page.evaluate(() => window.dispatchEvent(new FocusEvent('blur')));
        await page.clock.runFor(4000);
        expect(await requests()).toBe(0);

        await createList('Review after finishing');
        await page.clock.runFor(2999);
        expect(await requests()).toBe(0);
        await page.clock.runFor(100);
        await expect.poll(requests).toBe(appStoreBuild ? 1 : 0);
      });
    });
  }

  test('desktop updates proceed with incomplete GitHub sync settings', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, { setupComplete: true });
      await page.evaluate(() =>
        window.__desktopVisualHarness.updateDesktopUpdate({
          phase: 'available',
          version: '1.0.2',
        }),
      );
      await page.locator('#desktopUpdateNotice').click();
      await page.evaluate(() => {
        document.getElementById('syncEnabled').checked = true;
        document.getElementById('syncRepoUrl').value = '';
      });
      await page.locator('#desktopUpdateInstall').click();
      await expect(page.locator('#desktopUpdateStatus')).toHaveText(
        'Installing update and restarting…',
      );
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness
            .bridgeActionInvocations()
            .filter((request) => request.action === 'installDesktopUpdate'),
        ),
      ).toHaveLength(1);
    });
  });

  for (const failure of [null, 'Update signature verification failed']) {
    test(`desktop updates require an explicit install click and handle ${failure ? 'download failure' : 'installation'}`, async ({
      page,
    }) => {
      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          setupComplete: true,
          desktopUpdateFailure: failure,
        });
        if (!failure) {
          // Match native upgrade automation: check manually while Settings is
          // already open, rather than entering through the toolbar notice.
          await page.locator('#settingsBtn').click();
          await page
            .getByRole('button', { name: 'Check for updates', exact: true })
            .click();
          await expect(page.locator('#desktopUpdateStatus')).toHaveText(
            'Browser Recall is up to date',
          );
        }
        await page.evaluate(() =>
          window.__desktopVisualHarness.updateDesktopUpdate({
            phase: 'available',
            version: '0.2.0',
          }),
        );
        await expect(page.locator('#desktopUpdateNotice')).toBeVisible();
        expect(
          await page.evaluate(() =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .filter((request) => request.action === 'installDesktopUpdate'),
          ),
        ).toHaveLength(0);
        if (failure) await page.locator('#desktopUpdateNotice').click();
        await expect(page.locator('#desktopUpdateStatus')).toHaveText(
          'Update available (0.2.0)',
        );
        if (failure)
          await expect(page.locator('#desktopUpdateInstall')).toBeInViewport({
            ratio: 1,
          });
        await page.screenshot({
          path: `test-results/desktop-updates-${failure ? 'error' : 'available'}.png`,
        });
        await page
          .getByRole('button', { name: 'Update and restart', exact: true })
          .click();
        if (failure) {
          await expect(page.locator('#desktopUpdateStatus')).toHaveText(
            failure,
          );
          await expect(page.locator('#desktopUpdateInstall')).toBeEnabled();
        } else {
          await expect(page.locator('#desktopUpdateStatus')).toHaveText(
            'Installing update and restarting…',
          );
          await expect(page.locator('#desktopUpdateInstall')).toBeDisabled();
        }
        expect(
          await page.evaluate(() =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .filter((request) => request.action === 'installDesktopUpdate'),
          ),
        ).toHaveLength(1);
      });
    });
  }

  test('settings renders a nonfatal launch-at-login diagnostic next to its toggle', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        loginItemError: 'Registry access was denied',
      });

      await page.locator('#settingsBtn').click();
      await expect(page.locator('#launchAtLoginError')).toHaveText(
        'Registry access was denied',
      );
      await expect(page.locator('#launchAtLoginError')).toBeVisible();
      await expect(page.locator('#serviceErrorBanner')).toBeHidden();
      await expect(page.locator('#launchAtLoginToggle')).toBeEnabled();
    });
  });

  test('settings paths and title-cleanup rules use the desktop body font', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        titleTrimRules: [
          {
            urlPrefix: 'https://example.com/articles/',
            action: 'remove_after_pipe',
          },
        ],
      });

      await page.locator('#settingsBtn').click();
      await expect(page.locator('#trimEntries .blacklist-entry')).toHaveCount(
        1,
      );

      const fontFamilies = await page.evaluate(() => {
        const family = (selector) =>
          getComputedStyle(document.querySelector(selector)).fontFamily;
        return {
          body: family('body'),
          storagePath: family('#storagePath'),
          trimInput: family('#trimUrlInput'),
          trimAction: family('#trimActionSelect'),
          trimEntry: family('#trimEntries .blacklist-entry'),
          excludedInput: family('#blacklistInput'),
          excludedEntry: family('#blacklistEntries .blacklist-entry'),
        };
      });

      expect(fontFamilies).toEqual({
        body: fontFamilies.body,
        storagePath: fontFamilies.body,
        trimInput: fontFamilies.body,
        trimAction: fontFamilies.body,
        trimEntry: fontFamilies.body,
        excludedInput: fontFamilies.body,
        excludedEntry: fontFamilies.body,
      });
    });
  });

  test('settings localizes help text, destructive action, and browser statuses', async ({
    page,
  }) => {
    const now = Date.now();
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        localeOverride: 'zh-CN',
        pairedBrowsers: [
          {
            browserId: 'connected-chrome',
            browserName: 'Chrome',
            browserProfile: '默认配置文件',
            extensionId: 'abcdefghijklmnop',
            approvedAt: now - 10 * 86400000,
            lastSeen: now - 60_000,
            connected: true,
          },
          {
            browserId: 'disconnected-brave',
            browserName: 'Brave',
            browserProfile: '默认配置文件',
            extensionId: 'abcdefghijklmnop',
            approvedAt: now - 10 * 86400000,
            lastSeen: now - 120_000,
            connected: false,
          },
        ],
      });

      await page.locator('#settingsBtn').click();

      await expect(
        page.locator('[data-i18n="desktopDataStorageHint"]'),
      ).toHaveText(
        '数据以按日期组织的人类可读 JSONL 文件形式存储在本地。可使用任何文本编辑器打开，或使用 jq 处理。',
      );
      await expect(
        page.locator('[data-i18n="desktopDeleteAllDataHint"]'),
      ).toHaveText(
        '删除 Browser Recall Desktop 数据文件夹中的所有文件。此操作无法撤销。',
      );
      await expect(
        page.locator('[data-i18n="desktopHistoryBatchSizeHint"]'),
      ).toHaveText(
        '滚动时一次加载的每日历史文件数量。较大的值会预先加载更多历史记录，但在大型数据集上可能感觉较慢。',
      );
      await expect(page.locator('#clearBtn')).toContainText('删除');
      await expect(page.locator('#launchAtLoginUnsupported')).toHaveText(
        '此系统不支持登录时启动。',
      );
      await expect(page.locator('#syncAuthConnected')).toContainText('已连接');
      await expect(page.locator('#syncDisconnectBtn')).toHaveText('清除');
      await expect(page.locator('#syncPatSaveBtn')).toHaveText('连接');
      await expect(page.locator('#syncCheckDevicesBtn')).toHaveText('检查设备');
      await expect(page.locator('#syncNowBtn')).toHaveText('立即同步');
      await expect(page.locator('#syncCancelBtn')).toHaveText('取消');
      await expect(page.locator('#serviceErrorReloadBtn')).toHaveText(
        '重新加载',
      );
      await expect(page.locator('#serviceErrorResumeBtn')).toHaveText(
        '恢复服务',
      );
      await expect(
        page.locator('#onboardingLaunchAtLoginUnsupported'),
      ).toHaveText('此系统不支持登录时启动。');
      await expect(page.locator('.paired-browser-status')).toHaveText([
        '已连接',
        '已断开',
      ]);
      await expect(
        page.locator('.paired-browser-profile').first(),
      ).toContainText('默认配置文件');
      await expect(page.locator('.paired-browser-revoke')).toHaveText([
        '撤销',
        '撤销',
      ]);
    });
  });

  test('default blacklist includes browser-internal URL schemes', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await page.locator('#settingsBtn').click();
      await expect(page.locator('#blacklistEntries')).toContainText(
        'chrome://',
      );
      await expect(page.locator('#blacklistEntries')).toContainText('about:');
    });
  });

  test('settings mutation invalidates cached desktop settings', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await page.evaluate(() => {
        window.__desktopVisualHarness.updateSettingsExternally({
          urlBlacklist: ['https://fresh-settings.example/'],
        });
      });
      await page.locator('#settingsBtn').click();

      await expect(page.locator('#blacklistEntries')).toContainText(
        'https://fresh-settings.example/',
      );
      await expect(page.locator('#blacklistEntries')).not.toContainText(
        'chrome://',
      );
    });
  });

  test('settings marks the Sync addon experimental', async ({ page }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await page.locator('#settingsBtn').click();
      const syncHeader = page.locator('.addon-header', { hasText: 'Sync' });
      await expect(syncHeader.locator('.addon-experimental-badge')).toHaveText(
        'Experimental',
      );
      const syncDescriptionSize = await syncHeader
        .locator('.addon-header-desc')
        .evaluate((el) => ({
          clientWidth: el.clientWidth,
          scrollWidth: el.scrollWidth,
        }));
      expect(syncDescriptionSize.scrollWidth).toBeLessThanOrEqual(
        syncDescriptionSize.clientWidth,
      );
    });
  });

  test('desktop scroll panes stop at their boundaries', async ({ page }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await page.locator('#settingsBtn').click();

      const containedScrollPanes = [
        '.main.scroll-boundary-contained',
        '.sidebar-content.scroll-boundary-contained',
        '#settingsModal .modal-body.scroll-boundary-contained',
        '#rulesPreviewList.scroll-boundary-contained',
        '#rulesPinsPreviewList.scroll-boundary-contained',
      ];
      for (const selector of containedScrollPanes) {
        const pane = page.locator(selector);
        await expect(pane, selector).toHaveCount(1);
        await expect
          .poll(() =>
            pane.evaluate((el) => {
              const style = getComputedStyle(el);
              return {
                x: style.overscrollBehaviorX,
                y: style.overscrollBehaviorY,
              };
            }),
          )
          .toEqual({ x: 'none', y: 'none' });
      }

      const containedHorizontalScrollPanes = [
        '#chartBars.scroll-boundary-contained-x',
        '#relatedChartBars.scroll-boundary-contained-x',
        '#qbBody.scroll-boundary-contained-x',
      ];
      for (const selector of containedHorizontalScrollPanes) {
        const pane = page.locator(selector);
        await expect(pane, selector).toHaveCount(1);
        await expect
          .poll(() =>
            pane.evaluate((el) => {
              const style = getComputedStyle(el);
              return {
                x: style.overscrollBehaviorX,
                y: style.overscrollBehaviorY,
              };
            }),
          )
          .toEqual({ x: 'none', y: 'auto' });
      }
    });
  });

  test('mouse wheel over an excluded site continues scrolling Settings at the list boundary @webkit', async ({
    page,
  }) => {
    const urlBlacklist = Array.from(
      { length: 24 },
      (_, index) => `https://excluded-${index}.example/`,
    );
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        urlBlacklist,
      });

      await page.locator('#settingsBtn').click();
      const modalBody = page.locator('#settingsModal .modal-body');
      const entries = page.locator('#blacklistEntries');
      const excludedSites = entries.locator('.blacklist-entry');
      await expect(excludedSites).toHaveCount(urlBlacklist.length);
      await excludedSites.first().hover();
      const bodyBeforeListScroll = await modalBody.evaluate(
        (element) => element.scrollTop,
      );
      await page.mouse.wheel(0, 80);
      await expect
        .poll(() => entries.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(0);
      expect(await modalBody.evaluate((element) => element.scrollTop)).toBe(
        bodyBeforeListScroll,
      );

      const lastEntry = excludedSites.last();
      await expect(lastEntry).toContainText('excluded-23.example');
      await lastEntry.evaluate((element) =>
        element.scrollIntoView({ block: 'center' }),
      );
      await entries.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });

      const entryBox = await lastEntry.boundingBox();
      expect(entryBox).not.toBeNull();
      const before = await modalBody.evaluate((element) => element.scrollTop);
      await page.mouse.move(
        entryBox.x + entryBox.width / 2,
        entryBox.y + entryBox.height / 2,
      );
      await page.mouse.wheel(0, 360);

      await expect
        .poll(() => modalBody.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(before);
    });
  });

  test('mouse wheel over a short Excluded Sites list scrolls Settings @webkit', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        urlBlacklist: ['https://excluded.example/'],
      });

      await page.locator('#settingsBtn').click();
      const modalBody = page.locator('#settingsModal .modal-body');
      const entry = page.locator('#blacklistEntries .blacklist-entry');
      await expect(entry).toContainText('excluded.example');
      await entry.evaluate((element) =>
        element.scrollIntoView({ block: 'center' }),
      );

      await entry.hover();
      const before = await modalBody.evaluate((element) => element.scrollTop);
      await page.mouse.wheel(0, 80);

      await expect
        .poll(() => modalBody.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(before);
    });
  });

  test('single-clicking a list title enters rename mode', async ({ page }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await expect(page.locator('#mainTitle')).toHaveText('Research');
      await page.locator('#mainTitle').click();

      await expect(page.locator('#mainTitleInput')).toBeVisible();
      await expect(page.locator('#mainTitleInput')).toBeFocused();
    });
  });

  test('device filter applies to daemon search results enriched from page entities', async ({
    page,
  }) => {
    const now = Date.now();
    const deviceAUrl = 'https://example.com/daemon-device-a';
    const deviceBUrl = 'https://example.com/daemon-device-b';
    const deviceASlug = generateSlugFromUrl(deviceAUrl);
    const deviceBSlug = generateSlugFromUrl(deviceBUrl);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: 'https://example.com/local-device-marker',
            title: 'Local marker',
            timestamp: now - 30_000,
            deviceId: 'device-a',
          },
          {
            url: 'https://example.com/remote-device-marker',
            title: 'Remote marker',
            timestamp: now - 20_000,
            deviceId: 'device-b',
          },
        ],
        extraSession: {
          [pageKey(deviceASlug)]: {
            slug: deviceASlug,
            url: deviceAUrl,
            title: 'Needle daemon A',
            timestamps: { 'device-a': now - 10_000 },
          },
          [pageKey(deviceBSlug)]: {
            slug: deviceBSlug,
            url: deviceBUrl,
            title: 'Needle daemon B',
            timestamps: { 'device-b': now - 5_000 },
          },
        },
        searchHistoryResults: [
          {
            url: deviceAUrl,
            title: 'Needle daemon A',
            timestamp: now - 10_000,
            score: 2,
          },
          {
            url: deviceBUrl,
            title: 'Needle daemon B',
            timestamp: now - 5_000,
            score: 2,
          },
        ],
      });

      await commitDesktopSearch(page, 'needle');
      await expect(page.getByText('Needle daemon A')).toBeVisible();
      await expect(page.getByText('Needle daemon B')).toBeVisible();

      await page.locator('#filterToggleBtn').click();
      await page.locator('.filter-bubble[data-device-id="device-a"]').click();

      await expect(page.getByText('Needle daemon A')).toBeVisible();
      await expect(page.getByText('Needle daemon B')).toHaveCount(0);
    });
  });

  test('clear button resets active search filters', async ({ page }) => {
    const now = Date.now();
    const deviceAUrl = 'https://example.com/clear-filter-device-a';
    const deviceBUrl = 'https://example.com/clear-filter-device-b';
    const deviceASlug = generateSlugFromUrl(deviceAUrl);
    const deviceBSlug = generateSlugFromUrl(deviceBUrl);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: 'https://example.com/clear-filter-local-marker',
            title: 'Clear filter local marker',
            timestamp: now - 30_000,
            deviceId: 'device-a',
          },
          {
            url: 'https://example.com/clear-filter-remote-marker',
            title: 'Clear filter remote marker',
            timestamp: now - 20_000,
            deviceId: 'device-b',
          },
        ],
        extraSession: {
          [pageKey(deviceASlug)]: {
            slug: deviceASlug,
            url: deviceAUrl,
            title: 'Clear filter daemon A',
            timestamps: { 'device-a': now - 10_000 },
          },
          [pageKey(deviceBSlug)]: {
            slug: deviceBSlug,
            url: deviceBUrl,
            title: 'Clear filter daemon B',
            timestamps: { 'device-b': now - 5_000 },
          },
        },
        searchHistoryResults: [
          {
            url: deviceAUrl,
            title: 'Clear filter daemon A',
            timestamp: now - 10_000,
            score: 2,
          },
          {
            url: deviceBUrl,
            title: 'Clear filter daemon B',
            timestamp: now - 5_000,
            score: 2,
          },
        ],
      });

      await commitDesktopSearch(page, 'clear filter');
      await expect(page.getByText('Clear filter daemon A')).toBeVisible();
      await expect(page.getByText('Clear filter daemon B')).toBeVisible();

      await page.locator('#filterToggleBtn').click();
      await expect(page.locator('#filterClearBtn')).toBeDisabled();

      await page.locator('.filter-bubble[data-device-id="device-a"]').click();
      await expect(page.locator('#filterToggleBtn')).toHaveClass(/has-filters/);
      await expect(page.locator('#filterClearBtn')).toBeEnabled();
      await expect(page.getByText('Clear filter daemon A')).toBeVisible();
      await expect(page.getByText('Clear filter daemon B')).toHaveCount(0);

      await page.locator('#filterClearBtn').click();
      await expect(page.locator('#filterToggleBtn')).not.toHaveClass(
        /has-filters/,
      );
      await expect(
        page.locator('.filter-bubble[data-device-id="device-a"]'),
      ).not.toHaveClass(/active/);
      await expect(page.locator('#filterClearBtn')).toBeDisabled();
      await expect(page.getByText('Clear filter daemon A')).toBeVisible();
      await expect(page.getByText('Clear filter daemon B')).toBeVisible();
    });
  });

  test('explore filters omit lists and time and render devices from log directories', async ({
    page,
  }) => {
    const now = Date.now();
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        logDevices: ['device-a', 'device-b'],
        historyEntries: [
          {
            url: 'https://example.com/local-device-marker',
            title: 'Only loaded device marker',
            timestamp: now - 30_000,
            deviceId: 'device-a',
          },
        ],
      });

      await page.locator('#filterToggleBtn').click();
      await expect(
        page.locator('#filterPanel .filter-section-label'),
      ).toHaveText(['Devices', 'Page properties']);
      await expect(page.locator('#filterPanel [data-list-slug]')).toHaveCount(
        0,
      );
      await expect(page.locator('#filterPanel .filter-range')).toHaveCount(0);
      await expect(
        page
          .locator('#filterPanel .filter-section-label')
          .filter({ hasText: /^Devices$/ }),
      ).toBeVisible();
      await expect(
        page.locator('.filter-bubble[data-device-id="device-a"]'),
      ).toBeVisible();
      await expect(
        page.locator('.filter-bubble[data-device-id="device-b"]'),
      ).toBeVisible();
      await page.locator('.filter-bubble[data-device-id="device-b"]').click();
      await expect(
        page.locator(
          '.result-row[data-url="https://example.com/local-device-marker"]',
        ),
      ).toHaveCount(0);
      await expect(page.locator('#relatedResults')).toContainText('No results');
    });
  });

  test('device filter does not duplicate a multi-device site by other-device visits', async ({
    page,
  }) => {
    const now = Date.now();
    const sharedUrl = 'https://example.com/shared-device-site';
    const sharedSlug = generateSlugFromUrl(sharedUrl);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [],
        historyEntriesByDate: {
          '2026-05-27': [
            {
              url: sharedUrl,
              title: 'Shared device site',
              timestamp: now - 2 * 86400000,
              deviceId: 'device-b',
            },
          ],
          '2026-05-28': [
            {
              url: sharedUrl,
              title: 'Shared device site',
              timestamp: now - 86400000,
              deviceId: 'device-b',
            },
          ],
          '2026-05-29': [
            {
              url: sharedUrl,
              title: 'Shared device site',
              timestamp: now - 10_000,
              deviceId: 'device-a',
            },
            {
              url: 'https://example.com/device-b-marker',
              title: 'Device B marker',
              timestamp: now - 5_000,
              deviceId: 'device-b',
            },
          ],
        },
        extraSession: {
          [pageKey(sharedSlug)]: {
            slug: sharedSlug,
            url: sharedUrl,
            title: 'Shared device site',
            timestamps: {
              'device-a': now - 10_000,
              'device-b': now - 86400000,
            },
          },
        },
      });

      await page.locator('#filterToggleBtn').click();
      await page.locator('.filter-bubble[data-device-id="device-a"]').click();

      await expect(
        page.locator(`.result-row[data-url="${sharedUrl}"]`),
      ).toHaveCount(1);
    });
  });

  test('desktop history search streams chunks and cancels stale searches', async ({
    page,
  }) => {
    const now = Date.now();
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        searchHistoryResultsByQuery: {
          'stream first': [
            {
              delay: 0,
              results: [
                {
                  url: 'https://example.com/stream-first',
                  title: 'Stream first chunk',
                  timestamp: now - 2000,
                  score: 3,
                },
              ],
            },
            {
              delay: 10_000,
              results: [
                {
                  url: 'https://example.com/stream-stale',
                  title: 'Stream stale late chunk',
                  timestamp: now - 1000,
                  score: 4,
                },
              ],
            },
          ],
          'stream second': [
            {
              delay: 0,
              results: [
                {
                  url: 'https://example.com/stream-second',
                  title: 'Stream second fresh',
                  timestamp: now,
                  score: 5,
                },
              ],
            },
          ],
          'stream duplicate': [
            {
              delay: 0,
              results: [
                {
                  url: 'https://example.com/stream-duplicate',
                  title: 'Stream duplicate older',
                  timestamp: now - 4000,
                  score: 3,
                },
              ],
            },
            {
              delay: 20,
              results: [
                {
                  url: 'https://example.com/stream-duplicate',
                  title: 'Stream duplicate newer',
                  timestamp: now,
                  score: 3,
                },
              ],
            },
          ],
        },
      });

      await commitDesktopSearch(page, 'stream first');
      await expect(page.getByText('Stream first chunk')).toBeVisible();
      await expect(page.getByText('Stream stale late chunk')).toHaveCount(0, {
        timeout: 100,
      });

      await commitDesktopSearch(page, 'stream second');
      await expect(page.getByText('Stream second fresh')).toBeVisible();
      await expect(page.getByText('Stream stale late chunk')).toHaveCount(0, {
        timeout: 250,
      });
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.cancelledHistorySearchIds(),
          ),
        )
        .toHaveLength(1);
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.listenerCount(
              'bridge-search-history',
            ),
          ),
        )
        .toBe(0);

      await commitDesktopSearch(page, 'stream duplicate');
      await expect(page.getByText('Stream duplicate newer')).toBeVisible();
      await expect(page.getByText('Stream duplicate older')).toHaveCount(0);
    });
  });

  async function checkLiveSearch(page, gutter) {
    await configureDesktopVisualAssets(page, gutter);
    const now = Date.now();
    const loadedUrl = 'https://example.com/steady-loaded';
    const streamedUrl = 'https://example.com/steady-streamed';
    const liveUrl = 'https://example.com/steady-live';
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: loadedUrl,
            title: 'Steady loaded result',
            timestamp: now - 2000,
          },
        ],
        searchHistoryResultsByQuery: {
          steady: [
            {
              delay: 400,
              results: [
                {
                  url: streamedUrl,
                  title: 'Steady streamed result',
                  timestamp: now - 1000,
                  score: 4,
                },
              ],
            },
            { delay: 4000, results: [] },
          ],
        },
      });

      if (gutter !== undefined) {
        expect(
          await page
            .locator('.main')
            .evaluate((element) => element.offsetWidth - element.clientWidth),
        ).toBe(gutter);
      }
      await commitDesktopSearch(page, 'steady');
      const loadedRow = page.locator(`.result-row[data-url="${loadedUrl}"]`);
      await expect(loadedRow).toBeVisible();
      await loadedRow.click();
      await expect(loadedRow).toHaveClass(/selected/);

      await page.waitForTimeout(600);
      const searchProgress = page.locator('#contentSearchSpinner');
      await expect(searchProgress).toBeVisible();
      await expect(searchProgress).toHaveJSProperty(
        'namespaceURI',
        'http://www.w3.org/2000/svg',
      );
      await expect(
        page.locator('#searchDraftControl > #contentSearchSpinner'),
      ).toHaveCount(1);
      const tracePath = searchProgress.locator('rect');
      await expect(searchProgress).toHaveCSS('position', 'absolute');
      await expect(tracePath).toHaveCount(1);
      await expect(searchProgress).not.toHaveCSS('filter', 'none');
      const activeSearchColors = await page.evaluate(() => {
        const input = document.getElementById('searchDraftInput');
        const tracer = document.querySelector('#contentSearchSpinner rect');
        return {
          inputBorder: getComputedStyle(input).borderTopColor,
          tracerStroke: getComputedStyle(tracer).stroke,
        };
      });
      expect(activeSearchColors.tracerStroke).not.toBe(
        activeSearchColors.inputBorder,
      );
      const traceGeometry = await tracePath.evaluate((rect) => ({
        perimeter: rect.getTotalLength(),
        authoredDashes: rect.getAttribute('stroke-dasharray'),
        dashes: getComputedStyle(rect)
          .strokeDasharray.split(/[,\s]+/)
          .filter(Boolean)
          .map((value) => Number.parseFloat(value)),
      }));
      expect(traceGeometry.authoredDashes).toMatch(
        /^\d+(?:\.\d+)? \d+(?:\.\d+)?$/,
      );
      expect(traceGeometry.dashes).toHaveLength(2);
      expect(
        Math.abs(
          traceGeometry.dashes[0] +
            traceGeometry.dashes[1] -
            traceGeometry.perimeter,
        ),
      ).toBeLessThan(2);
      const firstTraceOffset = await tracePath.evaluate((rect) =>
        Number.parseFloat(getComputedStyle(rect).strokeDashoffset),
      );
      await page.waitForTimeout(120);
      const secondTraceOffset = await tracePath.evaluate((rect) =>
        Number.parseFloat(getComputedStyle(rect).strokeDashoffset),
      );
      expect(secondTraceOffset).not.toBeCloseTo(firstTraceOffset, 0);
      const initialTraceWidth = await page
        .locator('#searchDraftControl')
        .evaluate((control) => control.getBoundingClientRect().width);
      const resizeHandleBox = await page
        .locator('#sidebarResizeHandle')
        .boundingBox();
      expect(resizeHandleBox).not.toBeNull();
      await page.mouse.move(
        resizeHandleBox.x + resizeHandleBox.width / 2,
        resizeHandleBox.y + resizeHandleBox.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        resizeHandleBox.x + resizeHandleBox.width / 2 + 80,
        resizeHandleBox.y + resizeHandleBox.height / 2,
      );
      await page.mouse.up();
      const resizedTraceGeometry = await page.evaluate(() => {
        const control = document.getElementById('searchDraftControl');
        const spinner = document.getElementById('contentSearchSpinner');
        return {
          controlWidth: control.getBoundingClientRect().width,
          viewBoxWidth: spinner.viewBox.baseVal.width,
        };
      });
      expect(resizedTraceGeometry.controlWidth).not.toBeCloseTo(
        initialTraceWidth,
        0,
      );
      expect(resizedTraceGeometry.viewBoxWidth).toBeCloseTo(
        resizedTraceGeometry.controlWidth + 4,
        1,
      );
      await tracePath.evaluate((rect) => {
        for (const animation of rect.getAnimations()) {
          animation.pause();
          animation.currentTime = 300;
        }
      });
      await expect(page.locator('#listQueryBuilder')).toHaveScreenshot(
        await desktopScreenshotName(page, 'desktop-search-tracer-amber.png'),
        {
          animations: 'allow',
          maxDiffPixelRatio: 0.01,
        },
      );
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-color-scheme', 'mono');
      });
      await expect(searchProgress).toHaveCSS('filter', 'none');
      await expect(tracePath).toHaveCSS('stroke-width', '1.25px');
      await expect(page.locator('#listQueryBuilder')).toHaveScreenshot(
        await desktopScreenshotName(page, 'desktop-search-tracer-mono.png'),
        {
          animations: 'allow',
          maxDiffPixelRatio: 0.01,
        },
      );
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await expect(tracePath).toHaveCSS('stroke-dasharray', 'none');
      await expect
        .poll(() => tracePath.evaluate((rect) => rect.getAnimations().length))
        .toBe(0);
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-color-scheme', 'amber');
      });
      await expect(loadedRow).toHaveClass(/selected/);

      await expect(searchProgress).toBeHidden({
        timeout: 5000,
      });
      await expect(page.getByText('Steady streamed result')).toBeVisible();
      await expect(loadedRow).toHaveClass(/selected/);
      await expect(
        page.locator(
          `#relatedChartBars .chart-bar-group[data-date="${todayKey()}"] .chart-bar`,
        ),
      ).toHaveClass(/highlighted/);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.searchHistoryInvocationCount(),
        ),
      ).toBe(1);

      await page.evaluate(
        ({ url, timestamp }) => {
          window.__desktopVisualHarness.appendHistoryEntry({
            url,
            title: 'Steady live result',
            timestamp,
            action: 'visit_page',
          });
          window.__desktopVisualHarness.emitRuntimeMessage({
            action: 'mutation',
            type: 'history',
          });
        },
        { url: liveUrl, timestamp: now },
      );

      await expect(page.getByText('Steady live result')).toBeVisible({
        timeout: 3000,
      });
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.searchHistoryInvocationCount(),
        ),
      ).toBe(1);
      await expect(page.locator('#contentSearchSpinner')).toBeHidden();
    });
  }

  test('history search keeps loaded results interactive and merges live visits without restarting @webkit', async ({
    page,
  }) => {
    await checkLiveSearch(
      page,
      page.context().browser().browserType().name() === 'chromium'
        ? 0
        : undefined,
    );
  });
  test('history search keeps loaded results interactive with a reserved scrollbar', async ({
    page,
  }) => {
    await checkLiveSearch(page, 11);
  });

  test('filtered history search consumes precise live visits without rereading the day log', async ({
    page,
  }) => {
    const now = Date.now();
    const previousVisitTimestamp = now - 2 * 86_400_000;
    const previousVisitDate = visitDateInt(
      new Date(previousVisitTimestamp).toISOString().slice(0, 10),
    );
    const currentVisitDate = visitDateInt(todayKey());
    const url = 'https://example.com/incremental-filtered-result';
    const slug = generateSlugFromUrl(url);
    const title = 'Incremental filtered result';
    const secondUrl = 'https://example.com/incremental-filtered-second';
    const secondSlug = generateSlugFromUrl(secondUrl);
    const secondTitle = 'Incremental filtered second';
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url,
            title,
            timestamp: previousVisitTimestamp,
            deviceId: 'device-a',
          },
          {
            url: secondUrl,
            title: secondTitle,
            timestamp: previousVisitTimestamp - 1000,
            deviceId: 'device-a',
          },
        ],
        extraSession: {
          [pageKey(slug)]: {
            slug,
            url,
            title,
            parentIds: [],
            childIds: [],
            timestamps: { 'device-a': previousVisitTimestamp },
            visitDates: [previousVisitDate],
            createdAt: previousVisitTimestamp,
          },
          [pageKey(secondSlug)]: {
            slug: secondSlug,
            url: secondUrl,
            title: secondTitle,
            parentIds: [],
            childIds: [],
            timestamps: { 'device-a': previousVisitTimestamp - 1000 },
            visitDates: [previousVisitDate],
            createdAt: previousVisitTimestamp - 1000,
          },
        },
      });

      await commitDesktopSearch(page, 'incremental filtered');
      await expect(
        page.locator(`.result-row[data-url="${url}"]`),
      ).toBeVisible();
      await expect(
        page.locator(`.result-row[data-url="${secondUrl}"]`),
      ).toBeVisible();
      await page.locator('#filterToggleBtn').click();
      await expect(
        page
          .locator('.filter-checkbox')
          .filter({ has: page.locator('[data-key="visitedMultipleTimes"]') }),
      ).toContainText('Visited on multiple days');
      await page
        .locator('.filter-checkbox input[data-key="visitedMultipleTimes"]')
        .click();
      await expect(page.locator(`.result-row[data-url="${url}"]`)).toHaveCount(
        0,
      );
      await expect(
        page.locator(`.result-row[data-url="${secondUrl}"]`),
      ).toHaveCount(0);

      const batchReadsBefore = await page.evaluate(() =>
        window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
      );
      const searchesBefore = await page.evaluate(() =>
        window.__desktopVisualHarness.searchHistoryInvocationCount(),
      );
      await page.evaluate(
        ({ entries, timestamp, visitDates }) => {
          for (const entry of entries) {
            window.__desktopVisualHarness.updateSessionValue(entry.pageKey, {
              slug: entry.slug,
              url: entry.url,
              title: entry.title,
              parentIds: [],
              childIds: [],
              timestamps: { 'device-a': timestamp },
              visitDates,
              createdAt: entry.createdAt,
            });
            window.__desktopVisualHarness.emitRuntimeMessage({
              action: 'mutation',
              type: 'history',
              url: entry.url,
              historyEntry: {
                action: 'visit_page',
                timestamp,
                url: entry.url,
                title: entry.title,
                userTitle: null,
                scrollDepth: null,
                timeOnPage: null,
                likes: null,
                deviceId: 'device-a',
              },
            });
          }
        },
        {
          entries: [
            {
              pageKey: pageKey(slug),
              slug,
              url,
              title,
              createdAt: previousVisitTimestamp,
            },
            {
              pageKey: pageKey(secondSlug),
              slug: secondSlug,
              url: secondUrl,
              title: secondTitle,
              createdAt: previousVisitTimestamp - 1000,
            },
          ],
          timestamp: now,
          visitDates: [previousVisitDate, currentVisitDate],
        },
      );

      await expect(page.locator(`.result-row[data-url="${url}"]`)).toBeVisible({
        timeout: 3000,
      });
      await expect(
        page.locator(`.result-row[data-url="${secondUrl}"]`),
      ).toBeVisible();
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
        ),
      ).toBe(batchReadsBefore);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.searchHistoryInvocationCount(),
        ),
      ).toBe(searchesBefore);
      await expect(page.locator('#contentSearchSpinner')).toBeHidden();
    });
  });

  test('precise metadata mutations preserve visit recency and update query and liked membership', async ({
    page,
  }) => {
    const now = Date.now();
    const visitedAt = now - 86_400_000;
    const url = 'https://example.com/precise-metadata-result';
    const slug = generateSlugFromUrl(url);
    const title = 'Neutral page title';
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url,
            title,
            user_title: 'Mutable alias',
            timestamp: visitedAt,
            deviceId: 'device-a',
          },
        ],
        extraSession: {
          [pageKey(slug)]: {
            slug,
            url,
            title,
            user_title: 'Mutable alias',
            likes: 1,
            scrollDepth: 10,
            timeOnPage: 60_000,
            parentIds: [],
            childIds: [],
            timestamps: { 'device-a': visitedAt },
            visitDates: [
              visitDateInt(new Date(visitedAt).toISOString().slice(0, 10)),
            ],
            createdAt: visitedAt,
          },
        },
      });

      await commitDesktopSearch(page, 'mutable');
      const row = page.locator(`.result-row[data-url="${url}"]`);
      await expect(row).toBeVisible();
      const originalDates = await row.getAttribute('data-dates');

      await page.evaluate(
        ({ key, slug, url, title, visitedAt, timestamp }) => {
          window.__desktopVisualHarness.updateSessionValue(key, {
            slug,
            url,
            title,
            user_title: 'Renamed alias',
            likes: 1,
            parentIds: [],
            childIds: [],
            timestamps: { 'device-a': visitedAt },
            visitDates: [
              Number(
                new Date(visitedAt)
                  .toISOString()
                  .slice(0, 10)
                  .replaceAll('-', ''),
              ),
            ],
            createdAt: visitedAt,
          });
          window.__desktopVisualHarness.emitRuntimeMessage({
            action: 'mutation',
            type: 'history',
            url,
            historyEntry: {
              action: 'rename_page',
              timestamp: timestamp - 1,
              url,
              title: null,
              userTitle: 'Mutable interim alias',
              scrollDepth: null,
              timeOnPage: null,
              likes: null,
              deviceId: 'device-a',
            },
          });
          window.__desktopVisualHarness.emitRuntimeMessage({
            action: 'mutation',
            type: 'history',
            url,
            historyEntry: {
              action: 'rename_page',
              timestamp,
              url,
              title: null,
              userTitle: 'Renamed alias',
              scrollDepth: null,
              timeOnPage: null,
              likes: null,
              deviceId: 'device-a',
            },
          });
        },
        {
          key: pageKey(slug),
          slug,
          url,
          title,
          visitedAt,
          timestamp: now,
        },
      );

      await expect(row).toHaveCount(0, { timeout: 3000 });

      await commitDesktopSearch(page, 'neutral');
      const neutralRow = page.locator(`.result-row[data-url="${url}"]`);
      await expect(neutralRow).toBeVisible();
      await expect(neutralRow).toHaveAttribute('data-dates', originalDates);

      await page.evaluate(
        ({ key, slug, url, title, timestamp }) => {
          window.__desktopVisualHarness.updateSessionValue(key, {
            slug,
            url,
            title,
            user_title: 'Renamed alias',
            likes: 1,
            scrollDepth: 80,
            timeOnPage: 120_000,
            parentIds: [],
            childIds: [],
            timestamps: { 'device-a': timestamp },
            visitDates: [
              Number(
                new Date(timestamp)
                  .toISOString()
                  .slice(0, 10)
                  .replaceAll('-', ''),
              ),
            ],
            createdAt: timestamp - 86_400_000,
          });
          window.__desktopVisualHarness.emitRuntimeMessage({
            action: 'mutation',
            type: 'history',
            url,
            historyEntry: {
              action: 'leave_page',
              timestamp,
              url,
              title,
              userTitle: null,
              scrollDepth: 80,
              timeOnPage: 60_000,
              likes: null,
              deviceId: 'device-a',
            },
          });
        },
        {
          key: pageKey(slug),
          slug,
          url,
          title,
          timestamp: now + 1,
        },
      );

      await expect(neutralRow).toHaveAttribute(
        'data-dates',
        new RegExp(todayKey()),
        { timeout: 3000 },
      );
      await neutralRow.locator('.att-ctrl-btn').click({ force: true });
      await expect(page.locator('.page-detail-card')).toContainText('2m');
      await expect(page.locator('.page-detail-card')).toContainText(
        '80% scrolled',
      );
      await page.locator('.page-detail-close').click();

      await page.locator('#filterToggleBtn').click();
      await page.locator('.filter-checkbox input[data-key="liked"]').click();
      await expect(neutralRow).toBeVisible();

      await page.evaluate(
        ({ key, slug, url, title, visitedAt, timestamp }) => {
          window.__desktopVisualHarness.updateSessionValue(key, {
            slug,
            url,
            title,
            user_title: 'Renamed alias',
            likes: 0,
            parentIds: [],
            childIds: [],
            timestamps: { 'device-a': visitedAt },
            visitDates: [
              Number(
                new Date(visitedAt)
                  .toISOString()
                  .slice(0, 10)
                  .replaceAll('-', ''),
              ),
            ],
            createdAt: visitedAt,
          });
          window.__desktopVisualHarness.emitRuntimeMessage({
            action: 'mutation',
            type: 'history',
            url,
            historyEntry: {
              action: 'rate_page',
              timestamp,
              url,
              title: null,
              userTitle: null,
              scrollDepth: null,
              timeOnPage: null,
              likes: -1,
              deviceId: 'device-a',
            },
          });
        },
        {
          key: pageKey(slug),
          slug,
          url,
          title,
          visitedAt,
          timestamp: now + 1,
        },
      );

      await expect(neutralRow).toHaveCount(0, { timeout: 3000 });
    });
  });

  test('repeat-visit filtering uses the same page projection with and without a query', async ({
    page,
  }) => {
    const now = Date.now();
    const url = 'https://example.com/single-projected-visit';
    const slug = generateSlugFromUrl(url);
    const title = 'Single projected visit';
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        historyEntries: [
          {
            action: 'visit_page',
            url,
            title,
            timestamp: now - 2000,
            deviceId: 'device-a',
          },
          {
            action: 'leave_page',
            url,
            title,
            timestamp: now - 1000,
            deviceId: 'device-a',
          },
        ],
        extraSession: {
          [pageKey(slug)]: {
            slug,
            url,
            title,
            parentIds: [],
            childIds: [],
            timestamps: { 'device-a': now - 1000 },
            visitDates: [visitDateInt(todayKey())],
            createdAt: now - 2000,
          },
        },
      });

      await page.locator('#filterToggleBtn').click();
      await page
        .locator('.filter-checkbox input[data-key="visitedMultipleTimes"]')
        .click();
      await expect(page.locator(`.result-row[data-url="${url}"]`)).toHaveCount(
        0,
      );

      await commitDesktopSearch(page, 'single projected visit');
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.searchHistoryInvocationCount(),
          ),
        )
        .toBe(1);
      await expect(page.locator('#contentSearchSpinner')).toBeHidden();
      await expect(page.locator(`.result-row[data-url="${url}"]`)).toHaveCount(
        0,
      );
    });
  });

  test('Tagged filters Timeline and ignores the current list membership in list view @webkit', async ({
    page,
  }) => {
    const visitedAt = Date.now() - 1000;
    const research = listKey('research');
    const reading = listKey('reading');
    const fixtures = [
      { name: 'liked', parentIds: [research], likes: 1 },
      {
        name: 'snapshot',
        parentIds: [research],
        childIds: ['snapshot:tagged-filter-snapshot'],
      },
      { name: 'other-list', parentIds: [research, reading] },
      { name: 'current-list-only', parentIds: [research] },
      { name: 'untagged', parentIds: [] },
    ].map(({ name, ...properties }) => {
      const url = `https://tagged-filter.example/${name}`;
      return {
        slug: generateSlugFromUrl(url),
        url,
        title: `Tagged filter ${name}`,
        name,
        ...properties,
      };
    });
    const previousFilterState = {
      devices: {},
      hasHighlights: null,
      hasSnapshots: null,
      liked: null,
      visitedMultipleTimes: null,
    };
    const extraSession = {
      exploreFilterState: previousFilterState,
      'listFilterState:research': previousFilterState,
      ...Object.fromEntries(
        fixtures.map(({ name, ...record }) => [
          pageKey(record.slug),
          {
            childIds: [],
            timestamps: { 'device-a': visitedAt },
            createdAt: visitedAt,
            visitDates: [visitDateInt(todayKey())],
            ...record,
          },
        ]),
      ),
      [research]: {
        slug: 'research',
        name: 'Research',
        pins: fixtures
          .filter(({ parentIds }) => parentIds.includes(research))
          .map(({ slug }) => ({ id: pageKey(slug), pinnedAt: visitedAt })),
      },
    };
    const historyEntries = fixtures.map(({ url, title }) => ({
      action: 'visit_page',
      url,
      title,
      timestamp: visitedAt,
      deviceId: 'device-a',
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, { extraSession, historyEntries });
      const rows = page.locator(
        '#relatedResults .result-row[data-url^="https://tagged-filter.example/"]',
      );
      const expectMatchingPages = async (names) => {
        await expect(rows).toHaveCount(names.length);
        for (const name of names) {
          await expect(
            page.locator(
              `#relatedResults .result-row[data-url="https://tagged-filter.example/${name}"]`,
            ),
          ).toBeVisible();
        }
      };
      const listMatches = ['liked', 'snapshot', 'other-list'];
      const timelineMatches = [...listMatches, 'current-list-only'];
      const tagged = page.getByRole('checkbox', {
        name: 'Tagged',
        exact: true,
      });
      const changeReadingMembership = async (name, add) => {
        await page.evaluate(
          async ({ url, add }) => {
            const result = await window.__TAURI__.core.invoke('bridge_action', {
              request: {
                action: add ? 'addListPins' : 'removeListPins',
                listId: 'reading',
                urls: [url],
              },
            });
            if (!result.success) throw new Error(result.error);
            window.__desktopVisualHarness.emitRuntimeMessage({
              action: 'mutation',
              type: 'pins',
              listId: 'reading',
              urls: [url],
            });
          },
          { url: fixtures.find((fixture) => fixture.name === name).url, add },
        );
      };
      await expectMatchingPages([...timelineMatches, 'untagged']);
      await page.locator('#filterToggleBtn').click();
      await expect(tagged).not.toBeChecked();
      await tagged.check();
      await expectMatchingPages(timelineMatches);
      await changeReadingMembership('untagged', true);
      await expectMatchingPages([...timelineMatches, 'untagged']);
      await changeReadingMembership('untagged', false);
      await expectMatchingPages(timelineMatches);

      await commitDesktopSearch(page, 'Tagged filter');
      await expect(page.locator('#relatedResults')).toHaveAttribute(
        'data-search-count',
        String(timelineMatches.length),
      );
      await expect(page.locator('#contentSearchSpinner')).toBeHidden();
      await expectMatchingPages(timelineMatches);
      await changeReadingMembership('untagged', true);
      await expectMatchingPages([...timelineMatches, 'untagged']);
      await changeReadingMembership('untagged', false);
      await expectMatchingPages(timelineMatches);
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.searchHistoryInvocationCount(),
        ),
      ).toBe(1);

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await expectMatchingPages(timelineMatches);
      await expect(tagged).not.toBeChecked();
      await tagged.check();
      await expectMatchingPages(listMatches);
      await changeReadingMembership('current-list-only', true);
      await expectMatchingPages(timelineMatches);
      await changeReadingMembership('current-list-only', false);
      await expectMatchingPages(listMatches);
      await commitDesktopSearch(page, 'Tagged filter current-list-only');
      await expectMatchingPages([]);
      await page.locator('#filterClearBtn').click();
      await expect(tagged).not.toBeChecked();
      await expectMatchingPages(['current-list-only']);
    });
  });

  test('Timeline filters pages without list membership and follows pin changes @webkit', async ({
    page,
  }) => {
    const visitedAt = Date.parse('2026-01-15T12:00:00Z');
    const pages = [
      'pinned',
      'liked',
      'snapshot',
      'system-only',
      'history-only',
    ].map((name) => {
      const url = `https://list-membership-filter.example/${name}`;
      return {
        name,
        url,
        slug: generateSlugFromUrl(url),
        title: `List membership ${name}`,
      };
    });
    const [pinned, liked, snapshot, systemOnly] = pages;
    const research = listKey('research');
    const systemList = listKey('system/example');
    const extraSession = {
      exploreFilterState: {
        devices: {},
        hasHighlights: null,
        hasSnapshots: null,
        liked: null,
        tagged: null,
        visitedMultipleTimes: null,
      },
      [research]: {
        slug: 'research',
        name: 'Research',
        pins: [{ id: pageKey(pinned.slug), pinnedAt: visitedAt }],
      },
      [systemList]: { slug: 'system/example', name: 'System list', pins: [] },
    };
    for (const [record, properties] of [
      [pinned, { parentIds: [research] }],
      [liked, { likes: 1 }],
      [snapshot, { childIds: ['snapshot:list-membership-filter-snapshot'] }],
      [systemOnly, { parentIds: [systemList] }],
    ]) {
      extraSession[pageKey(record.slug)] = {
        slug: record.slug,
        url: record.url,
        title: record.title,
        childIds: [],
        parentIds: [],
        timestamps: { 'device-a': visitedAt },
        createdAt: visitedAt,
        visitDates: [20260115],
        ...properties,
      };
    }
    const history = pages.map(({ url, title }) => ({
      url,
      title,
      timestamp: visitedAt,
      deviceId: 'device-a',
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        extraSession,
        historyEntries: [],
        historyEntriesByDate: { '2026-01-15': history },
      });
      const results = page.locator('#relatedResults');
      const rows = results.locator('.result-row');
      const rowFor = ({ url }) =>
        results.locator(`.result-row[data-url="${url}"]`);
      const noList = page.getByRole('checkbox', {
        name: 'Not in any list',
        exact: true,
      });
      await expect(rows).toHaveCount(pages.length);
      await page.locator('#filterToggleBtn').click();
      await expect(noList).not.toBeChecked();
      await noList.check();
      await expect(rows).toHaveCount(pages.length - 1);
      await expect(rowFor(pinned)).toHaveCount(0);
      for (const candidate of pages.slice(1)) {
        await expect(rowFor(candidate)).toBeVisible();
      }

      await commitDesktopSearch(page, 'List membership');
      await expect(results).toHaveAttribute(
        'data-search-count',
        String(pages.length - 1),
      );
      await expect(page.locator('#contentSearchSpinner')).toBeHidden();

      for (const [action, expectedCount] of [
        ['addListPins', pages.length - 2],
        ['removeListPins', pages.length - 1],
      ]) {
        await page.evaluate(
          async ({ action, url }) => {
            const result = await window.__TAURI__.core.invoke('bridge_action', {
              request: { action, listId: 'reading', urls: [url] },
            });
            if (!result.success) throw new Error(result.error);
            window.__desktopVisualHarness.emitRuntimeMessage({
              action: 'mutation',
              type: 'pins',
              listId: 'reading',
              urls: [url],
            });
          },
          { action, url: liked.url },
        );
        await expect(results).toHaveAttribute(
          'data-search-count',
          String(expectedCount),
        );
      }
      expect(
        await page.evaluate(() =>
          window.__desktopVisualHarness.searchHistoryInvocationCount(),
        ),
      ).toBe(1);

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await expect(rowFor(pinned)).toBeVisible();
      await expect(noList).toHaveCount(0);
      await page.locator('#exploreBtn').click();
      await expect(noList).toBeChecked();
      await page.locator('#filterClearBtn').click();
      await expect(noList).not.toBeChecked();
      await expect(rowFor(pinned)).toBeVisible();
    });
  });

  test('Not in any list finds history-only pages beyond an in-flight Timeline batch', async ({
    page,
  }) => {
    const historyOnlyUrl = 'https://example.com/older-unlisted-visit';
    const recentDay = todayKey();
    const dayMs = 86_400_000;
    const recentNoon = Date.parse(`${recentDay}T12:00:00Z`);
    const [previousDay, olderDay] = [1, 2].map((days) =>
      new Date(recentNoon - days * dayMs).toISOString().slice(0, 10),
    );
    const historyEntries = Array.from({ length: 80 }, (_, index) => ({
      url: `https://example.com/recent-list-member-${index}`,
      title: `Recent list member ${index}`,
      timestamp: recentNoon - index * 1000,
    }));
    const extraSession = Object.fromEntries(
      historyEntries.map(({ url, title, timestamp }) => {
        const slug = generateSlugFromUrl(url);
        return [
          pageKey(slug),
          {
            slug,
            url,
            title,
            parentIds: [listKey('research')],
            childIds: [],
            timestamps: { 'device-a': timestamp },
            createdAt: timestamp,
            visitDates: [visitDateInt(recentDay)],
          },
        ];
      }),
    );
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        historyFileBatch: 1,
        historyEntries,
        historyEntriesByDate: {
          [previousDay]: [
            { ...historyEntries[0], timestamp: recentNoon - dayMs },
          ],
          [olderDay]: [
            {
              url: historyOnlyUrl,
              title: 'Older unlisted visit',
              timestamp: recentNoon - 2 * dayMs,
            },
          ],
        },
        extraSession,
      });
      const pinnedRow = page.getByText('Recent list member 0', { exact: true });
      const olderRow = page.locator(
        `.result-row[data-url="${historyOnlyUrl}"]`,
      );
      await expect(pinnedRow).toBeVisible();
      await expect(olderRow).toHaveCount(0);
      await holdNextTimelineHistoryBatch(page);
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
          ),
        )
        .toBe(2);
      await page.locator('#filterToggleBtn').click();
      await page
        .getByRole('checkbox', { name: 'Not in any list', exact: true })
        .check();
      await page.waitForFunction(() =>
        window.__desktopVisualHarness
          .bridgeActionInvocations()
          .some(({ action }) => action === 'getTimelinePages'),
      );
      await expect(page.locator('html')).toHaveAttribute(
        'data-searching',
        'true',
      );
      await page.evaluate(() =>
        window.__desktopVisualHarness.releaseHeldHistoryBatch(),
      );
      await expect(olderRow).toBeVisible();
      await expect(pinnedRow).toHaveCount(0);
    });
  });

  test('Not in any list ignores scrolls while its Timeline projection is pending @webkit', async ({
    page,
  }) => {
    const recentDay = todayKey();
    const recent = Date.parse(`${recentDay}T12:00:00Z`);
    const older = recent - 86_400_000;
    const olderDay = new Date(older).toISOString().slice(0, 10);
    const listed = {
      url: 'https://example.com/older-list-member',
      title: 'Older list member',
      timestamp: older,
    };
    const slug = generateSlugFromUrl(listed.url);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        historyFileBatch: 1,
        historyEntries: Array.from({ length: 80 }, (_, index) => ({
          url: `https://example.com/unlisted-${index}`,
          title: `Unlisted visit ${index}`,
          timestamp: recent - index * 1000,
        })),
        historyEntriesByDate: { [olderDay]: [listed] },
        extraSession: {
          [pageKey(slug)]: {
            slug,
            url: listed.url,
            title: listed.title,
            parentIds: [listKey('research')],
            childIds: [],
            timestamps: { 'device-a': older },
            visitDates: [visitDateInt(olderDay)],
            createdAt: older,
          },
        },
      });
      await page.evaluate(() => {
        const invoke = window.__TAURI__.core.invoke;
        const held = new Promise((resolve) => {
          window.releaseTimelineProjection = resolve;
        });
        window.__TAURI__.core.invoke = async (command, payload) => {
          const response = await invoke(command, payload);
          if (
            command === 'bridge_action' &&
            payload.request?.action === 'getTimelinePages'
          ) {
            await held;
          }
          return response;
        };
      });
      await page.locator('#filterToggleBtn').click();
      await page.getByRole('checkbox', { name: 'Not in any list' }).check();
      await page.waitForFunction(() =>
        window.__desktopVisualHarness
          .bridgeActionInvocations()
          .some(({ action }) => action === 'getTimelinePages'),
      );
      await holdNextTimelineHistoryBatch(page);
      await page.evaluate(async () => {
        const flushScroll = () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        await flushScroll();
        window.releaseTimelineProjection();
        await flushScroll();
        window.__desktopVisualHarness.releaseHeldHistoryBatch();
      });
      await expect(page.locator('html')).not.toHaveAttribute(
        'data-searching',
        'true',
      );
      const urls = await page
        .locator('#relatedResults')
        .evaluate((results) =>
          results._virtualScroller._fullData.map(({ url }) => url),
        );
      expect(urls).toHaveLength(80);
      expect(urls).not.toContain(listed.url);
    });
  });

  for (const property of [
    'Has highlights',
    'Has snapshots',
    'Liked',
    'Tagged',
  ]) {
    test(`Not in any list skips older history when combined with ${property} @webkit`, async ({
      page,
    }) => {
      const recent = Date.parse(`${todayKey()}T12:00:00Z`);
      const older = recent - 86_400_000;
      const olderDay = new Date(older).toISOString().slice(0, 10);
      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          historyFileBatch: 1,
          historyEntries: [
            {
              url: 'https://example.com/recent',
              title: 'Recent visit',
              timestamp: recent,
            },
          ],
          historyEntriesByDate: {
            [olderDay]: [
              {
                url: 'https://example.com/older',
                title: 'Older visit',
                timestamp: older,
              },
            ],
          },
        });
        const panel = page.locator('#filterPanel');
        await page.locator('#filterToggleBtn').click();
        await panel
          .getByRole('checkbox', { name: property, exact: true })
          .check();
        await panel.getByRole('checkbox', { name: 'Not in any list' }).check();
        await expect(page.locator('html')).not.toHaveAttribute(
          'data-searching',
          'true',
        );
        await expect(page.locator('#relatedResults')).toHaveText('No results');
        await expect(
          page.getByRole('button', { name: 'Load older history' }),
        ).toBeHidden();
        expect(
          await page.evaluate(() =>
            window.__desktopVisualHarness.loadHistoryBatchInvocationCount(),
          ),
        ).toBe(1);
      });
    });
  }

  test('Not in any list fills a short Timeline with older matches @webkit', async ({
    page,
  }) => {
    const recent = Date.parse(`${todayKey()}T12:00:00Z`);
    const older = recent - 86_400_000;
    const olderDay = new Date(older).toISOString().slice(0, 10);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        historyFileBatch: 1,
        historyEntries: [
          {
            url: 'https://example.com/recent',
            title: 'Recent unlisted visit',
            timestamp: recent,
          },
        ],
        historyEntriesByDate: {
          [olderDay]: [
            {
              url: 'https://example.com/older',
              title: 'Older unlisted visit',
              timestamp: older,
            },
          ],
        },
      });
      await expect(page.getByText('Recent unlisted visit')).toBeVisible();
      await expect(page.getByText('Older unlisted visit')).toHaveCount(0);
      await page.locator('#filterToggleBtn').click();
      await page.getByRole('checkbox', { name: 'Not in any list' }).check();
      await expect(page.getByText('Older unlisted visit')).toBeVisible();
    });
  });

  test('Not in any list can load older matches after Timeline stops scrolling @webkit', async ({
    page,
  }) => {
    const recent = Date.parse(`${todayKey()}T12:00:00Z`);
    const older = recent - 86_400_000;
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        historyFileBatch: 1,
        historyEntries: Array.from({ length: 14 }, (_, index) => ({
          url: `https://example.com/recent-${index}`,
          title: `Recent visit ${index}`,
          timestamp: recent - index * 1000,
        })),
        historyEntriesByDate: {
          [new Date(older).toISOString().slice(0, 10)]: [
            {
              url: 'https://example.com/older',
              title: 'Older match',
              timestamp: older,
            },
          ],
        },
      });
      await page.setViewportSize({ width: 1280, height: 600 });
      await page.locator('#filterToggleBtn').click();
      await page.getByRole('checkbox', { name: 'Not in any list' }).check();
      await expect(page.locator('html')).not.toHaveAttribute(
        'data-searching',
        'true',
      );
      await expect(page.getByText('Older match')).toHaveCount(0);
      const pageProjectionReads = () =>
        page.evaluate(
          () =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .filter(({ action }) => action === 'getTimelinePages').length,
        );
      await page.setViewportSize({ width: 1280, height: 1400 });
      await page.waitForFunction(() => {
        const main = document.querySelector('.main');
        return (
          main.clientHeight > 1200 && main.scrollHeight === main.clientHeight
        );
      });
      const initialReads = await pageProjectionReads();
      expect(initialReads).toBe(1);
      const loadOlder = page.getByRole('button', {
        name: 'Load older history',
      });
      await loadOlder.click();
      await expect(page.getByText('Older match')).toBeVisible();
      await expect(loadOlder).toBeHidden();
      expect(await pageProjectionReads()).toBe(initialReads);
    });
  });

  test('Not in any list counts distinct history-only visit days @webkit', async ({
    page,
  }) => {
    const recent = Date.parse(`${todayKey()}T12:00:00Z`);
    const older = recent - 86_400_000;
    const olderDay = new Date(older).toISOString().slice(0, 10);
    const repeat = {
      url: 'https://example.com/repeat',
      title: 'Visited on two days',
    };
    const overnight = {
      url: 'https://example.com/overnight',
      title: 'Left on a second day',
    };
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        historyFileBatch: 1,
        historyEntries: [
          { ...repeat, timestamp: recent },
          { ...overnight, timestamp: recent, action: 'leave_page' },
        ],
        historyEntriesByDate: {
          [olderDay]: [
            { ...repeat, timestamp: older },
            { ...overnight, timestamp: older },
          ],
        },
      });
      await page.locator('#filterToggleBtn').click();
      await page.getByRole('checkbox', { name: 'Not in any list' }).check();
      await page
        .getByRole('checkbox', { name: 'Visited on multiple days' })
        .check();
      await expect(page.getByText(repeat.title)).toBeVisible();
      await expect(page.getByText(overnight.title)).toHaveCount(0);

      await commitDesktopSearch(page, 'day');
      await expect(page.locator('#relatedResults')).toHaveAttribute(
        'data-search-count',
        '1',
      );
      await expect(page.getByText(repeat.title)).toBeVisible();
    });
  });

  for (const scenario of [
    { action: 'clear the filter' },
    { action: 'clear the filter', batchError: 'Older history read failed' },
    { action: 'switch to a list' },
  ]) {
    const { action, batchError } = scenario;
    const outcome = batchError ? ' when the batch fails' : '';
    test(`Timeline can ${action} while filtered history is loading${outcome} @webkit`, async ({
      page,
    }) => {
      const recent = Date.parse(`${todayKey()}T12:00:00Z`);
      const older = recent - 86_400_000;
      const olderDay = new Date(older).toISOString().slice(0, 10);
      const olderPage = {
        url: 'https://example.com/held-history',
        title: 'Visit from the held batch',
        timestamp: older,
      };
      const listedPage = {
        url: 'https://example.com/listed-visit',
        title: 'Visit already in Research',
        timestamp: recent,
      };
      const listedSlug = generateSlugFromUrl(listedPage.url);
      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          historyFileBatch: 1,
          historyEntries: [
            listedPage,
            ...Array.from({ length: 80 }, (_, i) => ({
              url: `https://example.com/current-${i}`,
              title: `Current visit ${i}`,
              timestamp: recent - (i + 1) * 1000,
            })),
          ],
          historyEntriesByDate: { [olderDay]: [olderPage] },
          extraSession: {
            [pageKey(listedSlug)]: {
              slug: listedSlug,
              url: listedPage.url,
              title: listedPage.title,
              parentIds: [listKey('research')],
            },
          },
        });
        const listedRow = page.getByText(listedPage.title, { exact: true });
        await expect(listedRow).toBeVisible();
        await page.locator('#filterToggleBtn').click();
        await page.getByRole('checkbox', { name: 'Not in any list' }).check();
        const html = page.locator('html');
        await expect(
          page.getByText('Current visit 0', { exact: true }),
        ).toBeVisible();
        await expect(html).not.toHaveAttribute('data-searching', 'true');
        await expect(listedRow).toHaveCount(0);
        await holdNextTimelineHistoryBatch(page);
        await expect(html).toHaveAttribute('data-searching', 'true');
        if (action === 'clear the filter') {
          await page.locator('#filterClearBtn').click();
          await expect(listedRow).toBeVisible();
        } else {
          await page.locator('.sidebar-item[data-list-id="research"]').click();
          await expect(page.locator('#mainTitle')).toHaveText('Research');
          await expect(html).not.toHaveAttribute('data-searching', 'true');
        }
        await page.evaluate(
          (error) =>
            window.__desktopVisualHarness.releaseHeldHistoryBatch(error),
          batchError,
        );
        await expect(html).not.toHaveAttribute('data-searching', 'true');
        if (batchError) {
          await expect(page.locator('#errorBubble')).toContainText(batchError);
          await expect(listedRow).toBeVisible();
        } else if (action === 'clear the filter') {
          await expect
            .poll(() =>
              page.evaluate(
                (url) =>
                  document
                    .getElementById('relatedResults')
                    ._virtualScroller._fullData.filter((row) => row.url === url)
                    .length,
                olderPage.url,
              ),
            )
            .toBe(1);
        }
      });
    });
  }

  test('desktop search starts only when Enter commits the draft query', async ({
    page,
  }) => {
    const staleUrl = 'https://example.com/stale-cleared-note';
    const staleSlug = generateSlugFromUrl(staleUrl);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        extraSession: {
          [pageKey(staleSlug)]: {
            slug: staleSlug,
            url: staleUrl,
            title: 'Stale cleared note result',
            childIds: ['note:stale-cleared-note'],
            parentIds: [],
            visitDates: [],
            timestamps: { 'device-a': Date.now() },
          },
        },
        searchHistoryResultsByQuery: {
          deliberate: [
            {
              delay: 0,
              results: [
                {
                  url: 'https://example.com/deliberate-search',
                  title: 'Deliberate search result',
                  timestamp: Date.now(),
                  score: 4,
                },
              ],
            },
          ],
        },
        searchNotesResultsByQuery: {
          'stale note': {
            delay: 250,
            results: [
              {
                url: staleUrl,
                noteSlug: 'stale-cleared-note',
                score: 5,
              },
            ],
          },
        },
      });

      const draft = page.locator('#searchDraftInput');
      const clearDraft = page.locator('#searchDraftClearBtn');
      await expect(draft).toHaveAttribute('placeholder', 'Search...');
      await expect(page.getByText('Product research notes')).toBeVisible();
      await expect(clearDraft).toBeHidden();
      await draft.click();
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);

      await draft.fill('deliberate');
      await expect(clearDraft).toBeVisible();
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await page.waitForTimeout(500);

      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.searchHistoryInvocations(),
          ),
        )
        .toEqual([]);
      await expect(page.getByText('Deliberate search result')).toHaveCount(0);

      await draft.press('Enter');

      const searchInvocationsAfterEnter = await page.evaluate(
        () => window.__desktopVisualHarness.searchHistoryInvocations().length,
      );
      expect(searchInvocationsAfterEnter).toBe(1);
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .searchHistoryInvocations()
              .map((request) => request.query),
          ),
        )
        .toEqual(['deliberate']);
      await expect(page.getByText('Deliberate search result')).toBeVisible();
      await expect(page.locator('.search-row-input')).toHaveCount(0);
      await expect(page.locator('#searchDraftInput')).toHaveValue('deliberate');
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.sessionValue('searchQueries:explore'),
          ),
        )
        .toBe('deliberate');

      await clearDraft.click();
      await expect(draft).toHaveValue('');
      await expect(clearDraft).toBeHidden();
      await expect(page.getByText('Deliberate search result')).toHaveCount(0);
      await expect(page.getByText('Product research notes')).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.sessionValue('searchQueries:explore'),
          ),
        )
        .toBe('');

      await draft.fill('draft escape');
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await draft.press('Escape');
      await expect(draft).toHaveValue('');
      await expect(page.getByText('Product research notes')).toBeVisible();

      await draft.fill('draft blur');
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);
      await page.locator('#mainTitle').click();
      await expect(draft).toHaveValue('draft blur');
      await expect
        .poll(() =>
          page.evaluate(
            () => document.activeElement?.id === 'searchDraftInput',
          ),
        )
        .toBe(true);
      await expect(page.locator('#relatedResults .result-row')).toHaveCount(0);

      await draft.fill('stale note');
      await draft.press('Enter');
      await clearDraft.click();
      await expect(draft).toHaveValue('');
      await expect(page.getByText('Product research notes')).toBeVisible();
      await page.waitForTimeout(400);
      await expect(page.getByText('Stale cleared note result')).toHaveCount(0);
      await expect(page.getByText('Product research notes')).toBeVisible();
    });
  });

  test('note search merge preserves history visit recency', async ({
    page,
  }) => {
    const now = Date.now();
    const oldUrl = 'https://example.com/note-recency-old';
    const recentUrl = 'https://example.com/note-recency-recent';
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        searchHistoryResultsByQuery: {
          'recency note': [
            {
              delay: 0,
              results: [
                {
                  url: oldUrl,
                  title: 'Recency note old',
                  timestamp: now - 10 * 86_400_000,
                  score: 1,
                },
                {
                  url: recentUrl,
                  title: 'Recency note recent',
                  timestamp: now - 86_400_000,
                  score: 1,
                },
              ],
            },
          ],
        },
        searchNotesResultsByQuery: {
          'recency note': [{ url: oldUrl, noteSlug: 'note-recency-old' }],
        },
      });

      await commitDesktopSearch(page, 'recency note');
      await expect(page.getByText('Recency note recent')).toBeVisible();
      await expect(page.getByText('Recency note old')).toBeVisible();

      const titles = await page
        .locator('.result-row .result-title')
        .evaluateAll((nodes) =>
          nodes.slice(0, 2).map((node) => node.textContent.trim()),
        );
      expect(titles).toEqual(['Recency note recent', 'Recency note old']);
    });
  });

  test('note-only search result uses the page timestamp', async ({ page }) => {
    const noteTime = Date.now() - 4 * 86_400_000;
    const url = 'https://example.com/note-result-timestamp';
    const slug = generateSlugFromUrl(url);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [],
        extraSession: {
          [pageKey(slug)]: {
            slug,
            url,
            title: 'Note result timestamp',
            childIds: ['note:note-result-timestamp'],
            parentIds: [],
            visitDates: [],
            timestamps: { 'device-a': noteTime },
          },
        },
        searchNotesResultsByQuery: {
          'note timestamp': [
            {
              url,
              noteSlug: 'note-result-timestamp',
              score: 1,
            },
          ],
        },
      });

      await commitDesktopSearch(page, 'note timestamp');

      const row = page.locator(`.result-row[data-url="${url}"]`);
      await expect(row).toBeVisible();
      await expect(row.locator('.result-title')).toHaveText(
        'Note result timestamp',
      );
      await expect(row.locator('.result-time')).toHaveText('4d ago');
      await expect(page.locator('.card-tag-match-note')).toBeVisible();
    });
  });

  test('snapshot search result uses the matched snapshot timestamp', async ({
    page,
  }) => {
    const snapshotTime = Date.now() - 3 * 86_400_000;
    const url = 'https://example.com/snapshot-result-timestamp';
    const slug = generateSlugFromUrl(url);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [],
        extraSession: {
          [pageKey(slug)]: {
            slug,
            url,
            title: 'Snapshot result timestamp',
            childIds: [`snapshot:${slug}-${snapshotTime}`],
            parentIds: [],
            visitDates: [],
          },
        },
        searchSnapshotsResultsByQuery: {
          'snapshot timestamp': [{ slug, timestamp: snapshotTime, score: 1 }],
        },
      });

      await commitDesktopSearch(page, 'snapshot timestamp');

      const row = page.locator(`.result-row[data-url="${url}"]`);
      await expect(row).toBeVisible();
      await expect(row.locator('.result-title')).toHaveText(
        'Snapshot result timestamp',
      );
      await expect(row.locator('.result-time')).toHaveText('3d ago');
      await expect(page.locator('.card-tag-match-snap')).toBeVisible();
    });
  });

  test('snapshot matches do not boost pages that already match by url', async ({
    page,
  }) => {
    const now = Date.now();
    const query = 'orderingtoken';
    const newerUrl = `https://example.com/url-order-newer/${query}`;
    const olderUrl = `https://example.com/url-order-older/${query}`;
    const noteOnlyUrl = 'https://example.com/note-only-ordering';
    const snapshotOnlyUrl = 'https://example.com/snapshot-only-ordering';
    const olderSlug = generateSlugFromUrl(olderUrl);
    const noteOnlySlug = generateSlugFromUrl(noteOnlyUrl);
    const snapshotOnlySlug = generateSlugFromUrl(snapshotOnlyUrl);
    const snapshotTime = now - 5 * 86_400_000;
    const snapshotOnlyTime = now - 30_000;

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: newerUrl,
            title: 'Newer URL match',
            timestamp: now - 60_000,
            deviceId: 'device-a',
          },
          {
            url: olderUrl,
            title: 'Older URL and snapshot match',
            timestamp: now - 3_600_000,
            deviceId: 'device-a',
          },
        ],
        extraSession: {
          [pageKey(olderSlug)]: {
            slug: olderSlug,
            url: olderUrl,
            title: 'Older URL and snapshot match',
            childIds: [`snapshot:${olderSlug}-${snapshotTime}`],
            parentIds: [],
            visitDates: [],
          },
          [pageKey(noteOnlySlug)]: {
            slug: noteOnlySlug,
            url: noteOnlyUrl,
            title: 'Note only match',
            childIds: ['note:note-only-ordering'],
            parentIds: [],
            visitDates: [],
            timestamps: { 'device-a': now - 2 * 86_400_000 },
          },
          [pageKey(snapshotOnlySlug)]: {
            slug: snapshotOnlySlug,
            url: snapshotOnlyUrl,
            title: 'Snapshot only match',
            childIds: [`snapshot:${snapshotOnlySlug}-${snapshotOnlyTime}`],
            parentIds: [],
            visitDates: [],
          },
        },
        searchNotesResultsByQuery: {
          [query]: [
            { url: noteOnlyUrl, noteSlug: 'note-only-ordering', score: 1 },
          ],
        },
        searchSnapshotsResultsByQuery: {
          [query]: [
            { slug: olderSlug, timestamp: snapshotTime, score: 1 },
            { slug: snapshotOnlySlug, timestamp: snapshotOnlyTime, score: 1 },
          ],
        },
      });

      await commitDesktopSearch(page, query);
      await expect(page.locator('.card-tag-match-snap')).toHaveCount(2);

      const titles = await page
        .locator('.result-row .result-title')
        .evaluateAll((nodes) =>
          nodes.slice(0, 4).map((node) => node.textContent.trim()),
        );
      expect(titles).toEqual([
        'Newer URL match',
        'Older URL and snapshot match',
        'Note only match',
        'Snapshot only match',
      ]);
    });
  });

  test('phase 0 search preserves shared relevance scores', async ({ page }) => {
    const now = Date.now();
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: 'https://example.com/phase-zero/relevance',
            title: 'Recent URL-only hit',
            timestamp: now - 5_000,
            deviceId: 'device-a',
          },
          {
            url: 'https://example.com/phase-zero/older',
            title: 'Older relevance title hit',
            timestamp: now - 10 * 86_400_000,
            deviceId: 'device-a',
          },
        ],
      });

      await commitDesktopSearch(page, 'relevance');
      await expect(page.locator('.result-row')).toHaveCount(2);
      const titles = await page
        .locator('.result-row .result-title')
        .evaluateAll((nodes) =>
          nodes.slice(0, 2).map((node) => node.textContent.trim()),
        );
      expect(titles).toEqual([
        'Older relevance title hit',
        'Recent URL-only hit',
      ]);
    });
  });

  test('equal relevance search results sort by most recent visit first', async ({
    page,
  }) => {
    const now = Date.now();
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: 'https://example.com/needle-older',
            title: 'needle older',
            timestamp: now - 60_000,
            deviceId: 'device-a',
          },
          {
            url: 'https://example.com/needle-newer',
            title: 'needle newer',
            timestamp: now - 5_000,
            deviceId: 'device-a',
          },
        ],
      });

      await commitDesktopSearch(page, '"needle"');
      await expect(page.locator('.result-row')).toHaveCount(2);
      const titles = await page
        .locator('.result-row .result-title')
        .evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()));
      expect(titles).toEqual(['needle newer', 'needle older']);
    });
  });

  test('large virtualized list remains stable after scrolling to the end', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from(
      { length: VIRTUALIZED_ENTRY_COUNT },
      (_, i) => ({
        url: `https://example.com/scroll-stability-${i}`,
        title: `Scroll stability ${i}`,
        timestamp: now - i * 1000,
        deviceId: 'device-a',
      }),
    );
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries,
      });

      const samples = await page.evaluate(async () => {
        const scrollEl = document.querySelector('.main');
        const values = [];
        scrollEl.scrollTop = scrollEl.scrollHeight;
        const started = performance.now();
        while (performance.now() - started < 700) {
          values.push(scrollEl.scrollTop);
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }
        return values;
      });
      const tail = samples.slice(-12);
      const spread = Math.max(...tail) - Math.min(...tail);
      expect(spread).toBeLessThanOrEqual(1);
    });
  });

  for (const [delivery, entryCount] of [
    ['mutation', 80],
    ['mutation', VIRTUALIZED_ENTRY_COUNT],
    ['visibility', 80],
    ['visibility', VIRTUALIZED_ENTRY_COUNT],
  ]) {
    test(`returning from an opened Timeline page preserves scroll after ${delivery} refresh with ${entryCount} entries @webkit`, async ({
      page,
    }) => {
      const now = Date.now();
      const historyEntries = Array.from({ length: entryCount }, (_, i) => ({
        action: 'visit_page',
        url: `https://example.com/return-to-timeline-${i}`,
        title: `Return to Timeline ${i}`,
        timestamp: now - 1000 - i * 1000,
        deviceId: 'device-a',
      }));
      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          setupComplete: true,
          historyEntries,
        });
        await page.waitForFunction((count) => {
          const scroller =
            document.getElementById('relatedResults')._virtualScroller;
          return (
            scroller?.data.length === count && scroller._topLockFrames === 0
          );
        }, historyEntries.length);
        await page.locator('.main').evaluate(async (main, count) => {
          main.scrollTop = count > 80 ? 32000 : 1600;
          await new Promise((resolve) => requestAnimationFrame(resolve));
          await new Promise((resolve) => requestAnimationFrame(resolve));
        }, entryCount);
        const before = await page.evaluate(() => {
          const main = document.querySelector('.main');
          const top = main.getBoundingClientRect().top;
          const rows = [
            ...document.querySelectorAll('#relatedResults .result-row'),
          ].filter((row) => {
            const rect = row.getBoundingClientRect();
            return (
              rect.top >= top &&
              rect.bottom <= main.getBoundingClientRect().bottom
            );
          });
          return {
            scrollTop: main.scrollTop,
            anchorUrl: rows[1].dataset.url,
            anchorTop: rows[1].getBoundingClientRect().top,
            openedUrl: rows[2].dataset.url,
          };
        });
        expect(before.scrollTop).toBeGreaterThan(1000);
        await page
          .locator(
            `#relatedResults .result-row[data-url="${before.openedUrl}"]`,
          )
          .dblclick();
        await expect
          .poll(() =>
            page.evaluate(() =>
              window.__desktopVisualHarness.openedExternalUrls(),
            ),
          )
          .toContain(before.openedUrl);
        await page.evaluate(
          ({ url, timestamp, delivery }) => {
            Object.defineProperty(document, 'visibilityState', {
              configurable: true,
              value: 'hidden',
            });
            document.dispatchEvent(new Event('visibilitychange'));
            const harness = window.__desktopVisualHarness;
            harness.appendHistoryEntry({
              action: 'visit_page',
              url,
              title: 'Revisited Timeline page',
              timestamp,
              deviceId: 'device-a',
            });
            if (delivery === 'mutation') {
              harness.emitRuntimeMessage({
                action: 'mutation',
                type: 'history',
                url,
                historyEntry: {
                  action: 'visit_page',
                  url,
                  title: 'Revisited Timeline page',
                  timestamp,
                  deviceId: 'device-a',
                  userTitle: null,
                  scrollDepth: null,
                  timeOnPage: null,
                  likes: null,
                },
              });
            } else {
              Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                value: 'visible',
              });
              document.dispatchEvent(new Event('visibilitychange'));
            }
          },
          { url: before.openedUrl, timestamp: now, delivery },
        );
        await expect
          .poll(() =>
            page.evaluate(
              () =>
                document.getElementById('relatedResults')._virtualScroller
                  .data[0]?.title,
            ),
          )
          .toBe('Revisited Timeline page');
        await page.evaluate(() => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await expect
          .poll(() =>
            page.evaluate(({ anchorUrl, anchorTop }) => {
              const row = document.querySelector(
                `#relatedResults .result-row[data-url="${anchorUrl}"]`,
              );
              return row
                ? Math.abs(row.getBoundingClientRect().top - anchorTop)
                : Infinity;
            }, before),
          )
          .toBeLessThanOrEqual(1);
        expect(
          await page.locator('.main').evaluate((main) => main.scrollTop),
        ).toBeGreaterThan(1000);
      });
    });
  }

  test('fresh explore render starts at the top of a virtualized list', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from(
      { length: VIRTUALIZED_ENTRY_COUNT },
      (_, i) => ({
        url: `https://example.com/fresh-top-${i}`,
        title: `Fresh top ${i}`,
        timestamp: now - i * 1000,
        deviceId: 'device-a',
      }),
    );
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries,
      });

      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );
      const state = await page.evaluate(() => {
        const main = document.querySelector('.main');
        const scroller =
          document.getElementById('relatedResults')._virtualScroller;
        return {
          scrollTop: main.scrollTop,
          paddingTop: getComputedStyle(
            document.getElementById('relatedResults'),
          ).paddingTop,
          range: scroller.renderedRange,
          firstTitle: document
            .querySelector('.result-row .result-title')
            ?.textContent?.trim(),
        };
      });
      expect(state).toMatchObject({
        scrollTop: 0,
        paddingTop: '0px',
        firstTitle: 'Fresh top 0',
      });
    });
  });

  test('initial virtualized explore batch does not demand-load until near bottom', async ({
    page,
  }) => {
    const now = Date.now();
    const dayMs = 86_400_000;
    const historyEntriesByDate = {};
    const totalDays = 3;
    const entriesPerDay = VIRTUAL_SCROLLER_BUFFER - 100;
    for (let day = 0; day < totalDays; day++) {
      const date = new Date(now - day * dayMs).toISOString().slice(0, 10);
      historyEntriesByDate[date] = Array.from(
        { length: entriesPerDay },
        (_, i) => ({
          url: `https://example.com/no-initial-drain-${day}-${i}`,
          title: `No initial drain ${day}-${i}`,
          timestamp: now - day * dayMs - i * 1000,
          deviceId: 'device-a',
        }),
      );
    }

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries: [],
        historyEntriesByDate,
      });

      await page.waitForFunction(
        ({ entriesPerDay }) =>
          document.getElementById('relatedResults')._virtualScroller?._fullData
            ?.length === entriesPerDay,
        { entriesPerDay },
      );
      await page.waitForTimeout(700);

      const loadedBeforeScroll = await page.evaluate(() => {
        return document.getElementById('relatedResults')._virtualScroller
          ._fullData.length;
      });
      expect(loadedBeforeScroll).toBe(entriesPerDay);

      await page.evaluate(async () => {
        const main = document.querySelector('.main');
        main.scrollTop = main.scrollHeight;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      await page.waitForFunction(
        ({ entriesPerDay }) =>
          document.getElementById('relatedResults')._virtualScroller?._fullData
            ?.length > entriesPerDay,
        { entriesPerDay },
      );
    });
  });

  test('history metadata refresh preserves demand-load cursor for new front files', async ({
    page,
  }) => {
    const dayMs = 86_400_000;
    const base = Date.now();
    const nextDay = base + dayMs;
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries: [
          {
            url: 'https://example.com/already-loaded-day',
            title: 'Already loaded day',
            timestamp: base,
            deviceId: 'device-a',
          },
        ],
      });

      await expect(page.getByText('Already loaded day')).toBeVisible();
      await page.evaluate(
        ({ nextDay }) => {
          window.__desktopVisualHarness.appendHistoryEntry({
            url: 'https://example.com/new-front-day',
            title: 'New front day',
            timestamp: nextDay,
            deviceId: 'device-a',
          });
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            value: 'visible',
          });
          document.dispatchEvent(new Event('visibilitychange'));
        },
        { nextDay },
      );

      await expect(page.getByText('New front day')).toBeVisible({
        timeout: 3000,
      });
      await page.evaluate(async () => {
        const main = document.querySelector('.main');
        main.scrollTop = main.scrollHeight;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });
      await expect(page.getByText('Already loaded day')).toHaveCount(1);
      await expect(page.getByText('New front day')).toHaveCount(1);
    });
  });

  test('list view renders all pins directly and starts at the top after previous scroll state', async ({
    page,
  }) => {
    const now = Date.now();
    const pins = [];
    const extraSession = {};
    for (let i = 0; i < VIRTUALIZED_ENTRY_COUNT; i++) {
      const url = `https://example.com/list-top-${i}`;
      const slug = generateSlugFromUrl(url);
      pins.push({ id: pageKey(slug), pinnedAt: now - i * 1000 });
      extraSession[pageKey(slug)] = {
        slug,
        url,
        title: `List top ${i}`,
        timestamps: { 'device-a': now - i * 1000 },
      };
    }
    extraSession[listKey('research')] = {
      slug: 'research',
      name: 'Research',
      pins,
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        extraSession,
      });
      await page.evaluate(() => {
        const main = document.querySelector('.main');
        main.scrollTop = main.scrollHeight;
      });

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );
      const state = await page.evaluate(() => {
        const main = document.querySelector('.main');
        return {
          scrollTop: main.scrollTop,
          paddingTop: getComputedStyle(
            document.getElementById('relatedResults'),
          ).paddingTop,
          hasVirtualScroller: Boolean(
            document.getElementById('relatedResults')._virtualScroller,
          ),
          renderedRows: document.querySelectorAll('.result-row').length,
          firstTitle: document
            .querySelector('.result-row .result-title')
            ?.textContent?.trim(),
        };
      });

      expect(state).toMatchObject({
        scrollTop: 0,
        paddingTop: '0px',
        hasVirtualScroller: false,
        renderedRows: VIRTUALIZED_ENTRY_COUNT,
        firstTitle: 'List top 0',
      });

      const bottomVisibility = await page.evaluate(async () => {
        const main = document.querySelector('.main');
        main.scrollTop = main.scrollHeight;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        main.scrollTop = main.scrollHeight;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const item = document.querySelector('.result-item:last-child');
        const sidebar = document.querySelector('.sidebar');
        const itemRect = item.getBoundingClientRect();
        const mainRect = main.getBoundingClientRect();
        const sidebarRect = sidebar.getBoundingClientRect();
        return {
          itemBottom: itemRect.bottom,
          sidebarBottom: sidebarRect.bottom,
          bottomGutter: mainRect.bottom - itemRect.bottom,
        };
      });
      expect(
        Math.abs(bottomVisibility.itemBottom - bottomVisibility.sidebarBottom),
      ).toBeLessThanOrEqual(1);
      expect(bottomVisibility.bottomGutter).toBeGreaterThanOrEqual(11);
      expect(bottomVisibility.bottomGutter).toBeLessThanOrEqual(13);

      await page.keyboard.press(
        process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
      );
      await expect(page.locator('.result-row.selected')).toHaveCount(
        VIRTUALIZED_ENTRY_COUNT,
      );
    });
  });

  test('diagonal wheel noise does not cancel native vertical scrolling', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 120 }, (_, i) => ({
      url: `https://example.com/wheel-noise-${i}`,
      title: `Wheel noise ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      const defaultPrevented = await page.evaluate(() => {
        const target = document.querySelector('.result-row');
        const event = new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaX: 0.8,
          deltaY: 24,
        });
        return !target.dispatchEvent(event);
      });

      expect(defaultPrevented).toBe(false);
    });
  });

  test('wheel at a nested scroller edge does not bubble into the main pane', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 120 }, (_, i) => ({
      url: `https://example.com/nested-edge-${i}`,
      title: `Nested edge ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      const defaultPrevented = await page.evaluate(() => {
        const main = document.querySelector('.main');
        const nested = document.createElement('div');
        nested.style.cssText =
          'height:40px; overflow-y:auto; overscroll-behavior:auto;';
        nested.innerHTML = '<div style="height:160px"></div>';
        document.querySelector('.result-item').appendChild(nested);
        nested.scrollTop = nested.scrollHeight;
        const beforeMainScrollTop = main.scrollTop;
        const event = new WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaY: 48,
        });
        const dispatched = nested.dispatchEvent(event);
        return {
          prevented: !dispatched,
          mainScrollTop: main.scrollTop,
          beforeMainScrollTop,
        };
      });

      expect(defaultPrevented.prevented).toBe(true);
      expect(defaultPrevented.mainScrollTop).toBe(
        defaultPrevented.beforeMainScrollTop,
      );
    });
  });

  test('mouse wheel scrolls the main results pane', async ({ page }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 120 }, (_, i) => ({
      url: `https://example.com/mouse-wheel-${i}`,
      title: `Mouse wheel ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      const main = page.locator('.main');
      const firstRow = page.locator('.result-row').first();
      const rowBox = await firstRow.boundingBox();
      expect(rowBox).not.toBeNull();
      await page.mouse.move(rowBox.x + rowBox.width / 2, rowBox.y + 8);
      await page.mouse.wheel(0, 480);
      await expect
        .poll(async () => main.evaluate((el) => el.scrollTop))
        .toBeGreaterThan(0);
    });
  });

  test('Timeline vertical scrollbars hide while idle even with focused controls @webkit', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 120 }, (_, i) => ({
      url: `https://example.com/scrollbar-hide-${i}`,
      title: `Scrollbar hide ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));
    const lists = Array.from({ length: 40 }, (_, i) => ({
      slug: `scrollbar-list-${i}`,
      name: `Scrollbar list ${i}`,
      pins: [],
    }));
    const extraSession = Object.fromEntries(
      lists.map((list) => [listKey(list.slug), list]),
    );
    extraSession['manifest:list-order'] = {
      tree: lists.map((list) => ({ id: listKey(list.slug), children: [] })),
    };
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries,
        extraSession,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      const main = page.locator('.main');
      const mainBox = await main.boundingBox();
      expect(mainBox).not.toBeNull();
      const thumbIsHidden = (scroller) =>
        scroller.evaluate((el) => {
          const transparent = 'rgba(0, 0, 0, 0)';
          const color = getComputedStyle(el).scrollbarColor;
          if (color && color !== 'auto') {
            return color === `${transparent} ${transparent}`;
          }
          return (
            getComputedStyle(el, '::-webkit-scrollbar-thumb')
              .backgroundColor === transparent
          );
        });

      const sidebar = page.locator('.sidebar-content');
      await expect
        .poll(() => sidebar.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBeGreaterThan(0);
      const firstList = sidebar.locator('.sidebar-item').first();
      await firstList.focus();
      await expect(firstList).toBeFocused();
      expect(await thumbIsHidden(sidebar)).toBe(true);
      await firstList.hover();
      await expect.poll(() => thumbIsHidden(sidebar)).toBe(false);
      await page.mouse.move(0, 0);
      await expect.poll(() => thumbIsHidden(sidebar)).toBe(true);

      const search = page.locator('#searchDraftInput');
      await search.focus();
      await expect(search).toBeFocused();
      expect(await thumbIsHidden(main)).toBe(true);

      await page.mouse.move(mainBox.x + mainBox.width / 2, mainBox.y + 160);
      await page.mouse.wheel(0, 480);
      await expect
        .poll(async () =>
          main.evaluate((el) => el.classList.contains('is-scrolling')),
        )
        .toBe(true);
      await expect
        .poll(async () =>
          main.evaluate((el) => el.classList.contains('is-scrolling')),
        )
        .toBe(false);

      await expect(search).toBeFocused();
      expect(await thumbIsHidden(main)).toBe(true);

      await page.mouse.move(mainBox.x + mainBox.width / 2, mainBox.y + 220);
      await expect.poll(() => thumbIsHidden(main)).toBe(true);

      await page.mouse.move(mainBox.x + mainBox.width - 11, mainBox.y + 220);
      await expect.poll(() => thumbIsHidden(main)).toBe(false);

      await page.mouse.move(mainBox.x + mainBox.width / 2, mainBox.y + 220);
      await expect.poll(() => thumbIsHidden(main)).toBe(true);
    });
  });

  test('slow virtualized scrolling does not snap while measuring variable-height rows', async ({
    page,
  }) => {
    test.slow();
    const now = Date.now();
    const historyEntries = Array.from(
      { length: VIRTUALIZED_ENTRY_COUNT },
      (_, i) => ({
        url: `https://example.com/slow-scroll-${i}`,
        title: `Slow scroll ${i}`,
        timestamp: now - i * 1000,
        deviceId: 'device-a',
        likes: i % 5 === 0 ? 1 : 0,
      }),
    );
    const extraSession = {};
    for (let i = 0; i < historyEntries.length; i++) {
      const entry = historyEntries[i];
      const slug = generateSlugFromUrl(entry.url);
      const childIds = [];
      if (i % 4 === 0) {
        const noteId = `note:slow-scroll-${i}`;
        childIds.push(noteId);
        extraSession[noteId] = {
          slug: `slow-scroll-${i}`,
          excerpt: ['highlighted text'],
          text: 'highlighted text',
        };
      }
      if (i % 7 === 0) childIds.push(`snapshot:slow-scroll-${i}`);
      extraSession[pageKey(slug)] = {
        slug,
        url: entry.url,
        title: entry.title,
        childIds,
        parentIds: i % 3 === 0 ? [listKey('research')] : [],
        likes: i % 5 === 0 ? 1 : 0,
      };
    }

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries,
        extraSession,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      const metrics = await page.evaluate(
        async ({ buffer }) => {
          const scrollEl = document.querySelector('.main');
          const scroller =
            document.getElementById('relatedResults')._virtualScroller;
          const samples = [];
          let previousRows = null;
          let previousScrollTop = scrollEl.scrollTop;
          let maxCorrection = 0;
          let maxVisualShift = 0;
          let backwardCorrections = 0;
          scrollEl.scrollTop = 0;
          await new Promise((resolve) => requestAnimationFrame(resolve));
          const measuredItemHeight =
            document.querySelector('.result-item')?.getBoundingClientRect?.()
              .height || 0;
          const stepPx = Math.max(scroller.rowHeight || 0, measuredItemHeight);
          const scrollSteps = buffer + 80;
          for (let i = 0; i < scrollSteps; i++) {
            const target = scrollEl.scrollTop + stepPx;
            scrollEl.scrollTop = target;
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const actual = scrollEl.scrollTop;
            const correction = actual - target;
            samples.push(actual);
            maxCorrection = Math.max(maxCorrection, Math.abs(correction));
            if (correction < -1) backwardCorrections++;
            if (samples.length > 1) {
              const prev = samples[samples.length - 2];
              if (actual < prev - 1) backwardCorrections++;
            }
            const rows = new Map(
              [...document.querySelectorAll('.result-row[data-url]')].map(
                (row) => [
                  row.dataset.url,
                  row.closest('.result-item').getBoundingClientRect().top,
                ],
              ),
            );
            if (previousRows) {
              const scrollDelta = actual - previousScrollTop;
              for (const [url, previousTop] of previousRows) {
                if (!rows.has(url)) continue;
                const expectedTop = previousTop - scrollDelta;
                maxVisualShift = Math.max(
                  maxVisualShift,
                  Math.abs(rows.get(url) - expectedTop),
                );
              }
            }
            previousRows = rows;
            previousScrollTop = actual;
          }
          return {
            maxCorrection,
            maxVisualShift,
            backwardCorrections,
            rangeStart: scroller.renderedRange.start,
            samples,
          };
        },
        { buffer: VIRTUAL_SCROLLER_BUFFER },
      );

      expect(metrics.rangeStart).toBeGreaterThan(0);
      expect(metrics.backwardCorrections).toBe(0);
      expect(metrics.maxCorrection).toBeLessThanOrEqual(1);
      expect(metrics.maxVisualShift).toBeLessThanOrEqual(1);
    });
  });

  test('multi-batch virtualized explore can fully reveal the final row', async ({
    page,
  }) => {
    const now = Date.now();
    const dayMs = 86_400_000;
    const historyEntriesByDate = {};
    const totalDays = 8;
    const entriesPerDay = Math.ceil(VIRTUALIZED_ENTRY_COUNT / totalDays);
    for (let day = 0; day < totalDays; day++) {
      const date = new Date(now - day * dayMs).toISOString().slice(0, 10);
      historyEntriesByDate[date] = Array.from(
        { length: entriesPerDay },
        (_, i) => ({
          url: `https://example.com/end-reveal-${day}-${i}`,
          title: `End reveal ${day}-${i}`,
          timestamp: now - day * dayMs - i * 1000,
          deviceId: 'device-a',
        }),
      );
    }
    const lastDay = totalDays - 1;
    const lastEntry = entriesPerDay - 1;
    const lastTitle = `End reveal ${lastDay}-${lastEntry}`;
    const lastUrl = `https://example.com/end-reveal-${lastDay}-${lastEntry}`;
    const totalEntries = totalDays * entriesPerDay;

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyFileBatch: 1,
        historyEntries: [],
        historyEntriesByDate,
      });

      await page.waitForFunction(
        ({ totalEntries }) =>
          document.getElementById('relatedResults')._virtualScroller?._fullData
            ?.length > 0 &&
          document.getElementById('relatedResults')._virtualScroller?._fullData
            ?.length <= totalEntries,
        { totalEntries },
      );

      await page.evaluate(
        async ({ totalEntries }) => {
          const scrollEl = document.querySelector('.main');
          const scroller =
            document.getElementById('relatedResults')._virtualScroller;
          const deadline = performance.now() + 6000;
          while (
            performance.now() < deadline &&
            scroller._fullData.length < totalEntries
          ) {
            scrollEl.scrollTop = scrollEl.scrollHeight;
            await new Promise((resolve) => setTimeout(resolve, 80));
          }
          scrollEl.scrollTop = scrollEl.scrollHeight;
          await new Promise((resolve) => requestAnimationFrame(resolve));
          scrollEl.scrollTop = scrollEl.scrollHeight;
          await new Promise((resolve) => requestAnimationFrame(resolve));
        },
        { totalEntries },
      );

      await expect(page.getByText(lastTitle)).toBeVisible();
      const visibility = await page.evaluate(
        ({ lastUrl }) => {
          const row = [
            ...document.querySelectorAll('.result-row[data-url]'),
          ].find((row) => row.dataset.url === lastUrl);
          if (!row) return { found: false };
          const item = row.closest('.result-item');
          const main = document.querySelector('.main');
          const sidebar = document.querySelector('.sidebar');
          const rowRect = row.getBoundingClientRect();
          const itemRect = item.getBoundingClientRect();
          const mainRect = main.getBoundingClientRect();
          const sidebarRect = sidebar.getBoundingClientRect();
          return {
            found: true,
            rowBottom: rowRect.bottom,
            itemBottom: itemRect.bottom,
            mainBottom: mainRect.bottom,
            sidebarBottom: sidebarRect.bottom,
            bottomGutter: mainRect.bottom - itemRect.bottom,
          };
        },
        { lastUrl },
      );
      expect(visibility.found).toBe(true);
      expect(visibility.rowBottom).toBeLessThanOrEqual(
        visibility.mainBottom + 1,
      );
      expect(
        Math.abs(visibility.itemBottom - visibility.sidebarBottom),
      ).toBeLessThanOrEqual(1);
      expect(visibility.bottomGutter).toBeGreaterThanOrEqual(11);
      expect(visibility.bottomGutter).toBeLessThanOrEqual(13);
    });
  });

  test('command-click selection does not select text and selected pages drag together', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 8 }, (_, i) => ({
      url: `https://example.com/drag-selected-${i}`,
      title: `Drag selected ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length >= 2,
      );

      const rows = page.locator('.result-row');
      await rows.nth(0).click();

      const secondTitleBox = await rows
        .nth(1)
        .locator('.result-title')
        .boundingBox();
      expect(secondTitleBox).not.toBeNull();
      await page.keyboard.down('Meta');
      await page.mouse.move(
        secondTitleBox.x + 12,
        secondTitleBox.y + secondTitleBox.height / 2,
      );
      await page.mouse.down();
      await page.mouse.up();
      await page.keyboard.up('Meta');

      await expect(page.locator('.result-row.selected')).toHaveCount(2);
      await expect
        .poll(() => page.evaluate(() => getSelection()?.toString() || ''))
        .toBe('');

      const firstTitleBox = await rows
        .nth(0)
        .locator('.result-title')
        .boundingBox();
      expect(firstTitleBox).not.toBeNull();
      await page.mouse.move(
        firstTitleBox.x + 12,
        firstTitleBox.y + firstTitleBox.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        firstTitleBox.x + 120,
        firstTitleBox.y + firstTitleBox.height / 2 + 16,
        { steps: 8 },
      );
      await page.mouse.up();
      await expect
        .poll(() => page.evaluate(() => getSelection()?.toString() || ''))
        .toBe('');

      const dragResult = await page.evaluate(() => {
        const row = document.querySelector('.result-row.selected');
        const data = new Map();
        let dragImage = null;
        const event = new DragEvent('dragstart', {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, 'dataTransfer', {
          value: {
            types: [],
            effectAllowed: '',
            setData(type, value) {
              data.set(type, value);
              if (!this.types.includes(type)) this.types.push(type);
            },
            getData(type) {
              return data.get(type) || '';
            },
            setDragImage(element, x, y) {
              dragImage = { text: element.textContent, x, y };
            },
          },
        });
        row.dispatchEvent(event);
        return {
          payload: JSON.parse(data.get('text/plain') || '{}'),
          dragImage,
        };
      });

      expect(dragResult.payload.items.map((item) => item.url)).toEqual([
        'https://example.com/drag-selected-0',
        'https://example.com/drag-selected-1',
      ]);
      expect(dragResult.dragImage.text).toContain('Drag selected 0');
      expect(dragResult.dragImage.text).toContain('Drag selected 1');
    });
  });

  for (const view of ['timeline', 'search', 'list']) {
    test(`dropping selected pages updates list tags in place (${view}) @webkit`, async ({
      page,
    }) => {
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      const now = Date.UTC(2026, 10, 1, 12);
      const historyEntries = Array.from({ length: 3 }, (_, index) => {
        const url = `https://example.com/drag-membership-${index}`;
        return {
          url: view === 'list' && index === 0 ? `${url}?_tracking=1` : url,
          title: `Drag membership ${index}`,
          timestamp: now - index * 1000,
          deviceId: 'test-device',
        };
      });
      // Bookmark import uses the stored URL, including underscore parameters.
      const slugs = historyEntries.map(({ url }, index) =>
        view === 'list' && index === 0
          ? generateSlug('example/drag-membership-0', url)
          : generateSlugFromUrl(url),
      );
      const extraSession = Object.fromEntries(
        historyEntries.map((entry, index) => {
          const slug = slugs[index];
          return [
            pageKey(slug),
            {
              slug,
              url: entry.url,
              title: entry.title,
              parentIds: [listKey('research')],
            },
          ];
        }),
      );
      extraSession[listKey('research')] = {
        slug: 'research',
        name: 'Research',
        pins: historyEntries.map((entry, index) => ({
          id: pageKey(slugs[index]),
          pinnedAt: entry.timestamp,
        })),
      };
      await serveDesktopUi(async (desktopUrl) => {
        await page.route('**/favicon.ico', (route) =>
          route.fulfill({ status: 204 }),
        );
        await openDesktopUi(page, desktopUrl, { historyEntries, extraSession });
        if (view === 'list') {
          await page.locator('.sidebar-item[data-list-id="research"]').click();
        } else if (view === 'search') {
          await commitDesktopSearch(page, 'Drag membership');
          await expect(page.locator('#relatedResults')).toHaveAttribute(
            'data-search-count',
            '3',
          );
        }
        const rows = page.locator('#relatedResults .result-row');
        await expect(rows).toHaveCount(3);
        if (view !== 'list') {
          await expect(
            rows.first().locator('..').locator('.card-tag-list'),
          ).toHaveText('Research');
        }
        await rows.nth(0).locator('.result-title').click();
        await rows
          .nth(2)
          .locator('.result-title')
          .click({ modifiers: ['ControlOrMeta'] });
        await expect(
          page.locator('#relatedResults .result-row.selected'),
        ).toHaveCount(2);
        await rows.evaluateAll((elements) =>
          elements.forEach((row) => (row.dataset.dropProbe = 'preserved')),
        );
        const searchCount = await page.evaluate(() =>
          window.__desktopVisualHarness.searchHistoryInvocationCount(),
        );
        await rows
          .nth(0)
          .locator('..')
          .dragTo(page.locator('.sidebar-item[data-list-id="reading"]'));
        for (const index of [0, 2]) {
          await expect(
            rows
              .nth(index)
              .locator('..')
              .locator('.card-tag-list', { hasText: 'Reading queue' }),
          ).toHaveCount(1);
          await expect(rows.nth(index)).toHaveAttribute(
            'data-drop-probe',
            'preserved',
          );
        }
        await expect(
          rows
            .nth(1)
            .locator('..')
            .locator('.card-tag-list', { hasText: 'Reading queue' }),
        ).toHaveCount(0);
        await expect(
          page.locator('#relatedResults .result-row.selected'),
        ).toHaveCount(2);
        expect(
          await page.evaluate(() =>
            window.__desktopVisualHarness.searchHistoryInvocationCount(),
          ),
        ).toBe(searchCount);
        await expect(page.locator('#errorBubble')).toHaveCount(0);
        expect(errors).toEqual([]);

        await rows
          .nth(0)
          .locator('..')
          .dragTo(page.locator('.sidebar-item[data-list-id="reading"]'));
        for (const index of [0, 2]) {
          await expect(
            rows
              .nth(index)
              .locator('..')
              .locator('.card-tag-list', { hasText: 'Reading queue' }),
          ).toHaveCount(1);
        }
        expect(
          await page.evaluate(
            () =>
              window.__desktopVisualHarness.sessionValue('list:reading').pins
                .length,
          ),
        ).toBe(2);

        if (view === 'timeline') {
          await page.evaluate(() => {
            const invoke = window.__TAURI__.core.invoke;
            window.__TAURI__.core.invoke = (command, payload) => {
              if (
                command === 'bridge_action' &&
                payload?.request?.action === 'addListPins'
              ) {
                return { success: false, error: 'List write rejected' };
              }
              return invoke(command, payload);
            };
          });
          await rows
            .nth(0)
            .locator('..')
            .dragTo(page.locator('.sidebar-item[data-list-id="design"]'));
          await expect(page.locator('#errorBubble')).toContainText(
            'List write rejected',
          );
          await expect(
            page.locator('#relatedResults .card-tag-list', {
              hasText: 'Design references',
            }),
          ).toHaveCount(0);
          expect(errors).toHaveLength(1);
          expect(errors[0]).toContain('List write rejected');
        } else {
          await expect(page.locator('#errorBubble')).toHaveCount(0);
          expect(errors).toEqual([]);
        }
      });
    });
  }

  test('a delayed Timeline page read preserves a list tag confirmed by a drop @webkit', async ({
    page,
  }) => {
    const url = 'https://example.com/delayed-page-membership';
    const slug = generateSlugFromUrl(url);
    const title = 'Delayed page membership';
    const timestamp = Date.UTC(2026, 10, 1, 12);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        historyEntries: [{ url, title, timestamp, deviceId: 'test-device' }],
        extraSession: {
          [pageKey(slug)]: {
            slug,
            url,
            title,
            parentIds: [listKey('research')],
          },
        },
      });
      await page.locator('.sidebar-item[data-list-id="design"]').click();
      await expect(page.locator('#mainTitle')).toHaveText('Design references');
      await page.evaluate((slug) => {
        const invoke = window.__TAURI__.core.invoke;
        let held = false;
        window.__TAURI__.core.invoke = async (command, payload) => {
          if (
            !held &&
            command === 'bridge_action' &&
            payload.request.action === 'getPageContext' &&
            payload.request.slugs.includes(slug)
          ) {
            held = true;
            const response = await invoke(command, payload);
            await new Promise((resolve) => {
              window.__releaseOlderPageContext = resolve;
            });
            return response;
          }
          return invoke(command, payload);
        };
      }, slug);
      await page.locator('#exploreBtn').click();
      await page.waitForFunction(() => window.__releaseOlderPageContext);
      const item = page.locator(`.result-row[data-url="${url}"]`).locator('..');
      const tags = item.locator('.card-tag-list');
      await expect(tags).toHaveCount(0);
      await item.dragTo(page.locator('.sidebar-item[data-list-id="reading"]'));
      await expect(tags).toHaveText(['Reading queue']);
      await page.evaluate(() => window.__releaseOlderPageContext());
      await expect(tags.filter({ hasText: 'Research' })).toHaveCount(1);
      await expect(tags.filter({ hasText: 'Reading queue' })).toHaveCount(1);
      await expect(page.locator('#errorBubble')).toHaveCount(0);
    });
  });

  test('marquee selection intersects the full page card bounds', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 4 }, (_, i) => {
      const url = `https://example.com/marquee-card-bounds-${i}`;
      return {
        url,
        title: `Marquee card bounds ${i}`,
        timestamp: now - i * 1000,
        deviceId: 'device-a',
      };
    });
    const extraSession = {};
    for (const entry of historyEntries) {
      const slug = generateSlugFromUrl(entry.url);
      extraSession[pageKey(slug)] = {
        slug,
        url: entry.url,
        title: entry.title,
        likes: 1,
        parentIds: [],
        childIds: [],
        visitDates: [],
      };
    }

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
        extraSession,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-item').length >= 4,
      );
      await expect(page.locator('.card-tag-liked')).toHaveCount(4);

      const drag = await page.evaluate(() => {
        const wrapper = document.querySelector('#relatedResultsWrapper');
        const items = [...document.querySelectorAll('.result-item')];
        const firstItemRect = items[0].getBoundingClientRect();
        const thirdItemRect = items[2].getBoundingClientRect();
        const wrapperRect = wrapper.getBoundingClientRect();
        return {
          startX:
            firstItemRect.left -
            Math.min(8, firstItemRect.left - wrapperRect.left - 2),
          endX: firstItemRect.left + firstItemRect.width / 2,
          startY: firstItemRect.bottom - 4,
          endY: thirdItemRect.top + 4,
        };
      });

      await page.mouse.move(drag.startX, drag.startY);
      await page.mouse.down();
      await page.mouse.move(drag.endX, drag.endY, { steps: 8 });
      await page.mouse.up();

      await expect(page.locator('.result-row.selected')).toHaveCount(3);
      await expect(
        page.locator('.result-row.selected .result-title'),
      ).toHaveText([
        'Marquee card bounds 0',
        'Marquee card bounds 1',
        'Marquee card bounds 2',
      ]);
    });
  });

  test('pressing enter opens selected pages in the browser', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 4 }, (_, i) => ({
      url: `https://example.com/open-selected-${i}`,
      title: `Open selected ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length >= 2,
      );

      const rows = page.locator('.result-row');
      await rows.nth(0).click();
      await page.keyboard.down('Meta');
      await rows.nth(1).click();
      await page.keyboard.up('Meta');

      await expect(page.locator('.result-row.selected')).toHaveCount(2);
      await page.keyboard.press('Enter');

      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.openedExternalUrls(),
          ),
        )
        .toEqual([
          'https://example.com/open-selected-0',
          'https://example.com/open-selected-1',
        ]);
    });
  });

  test('pressing enter on a focused control does not open selected pages', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 3 }, (_, i) => ({
      url: `https://example.com/focused-control-${i}`,
      title: `Focused control ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length >= 2,
      );

      const rows = page.locator('.result-row');
      await rows.nth(0).click();
      await page.keyboard.down('Meta');
      await rows.nth(1).click();
      await page.keyboard.up('Meta');
      await expect(page.locator('.result-row.selected')).toHaveCount(2);

      await page.locator('#settingsBtn').focus();
      await page.keyboard.press('Enter');

      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness.openedExternalUrls(),
          ),
        )
        .toEqual([]);
      await expect(page.locator('#settingsModal')).toBeVisible();
    });
  });

  test('dragging a page from second-line badges does not select text', async ({
    page,
  }) => {
    const now = Date.now();
    const url = 'https://example.com/drag-from-badge';
    const slug = generateSlugFromUrl(url);
    const historyEntries = [
      {
        url,
        title: 'Drag from badge',
        timestamp: now,
        deviceId: 'device-a',
      },
    ];
    const extraSession = {
      [pageKey(slug)]: {
        slug,
        url,
        title: 'Drag from badge',
        likes: 1,
        parentIds: [],
        childIds: [],
        visitDates: [],
      },
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
        extraSession,
      });
      await expect(page.locator('.card-tag-liked')).toBeVisible();

      const badgeBox = await page.locator('.card-tag-liked').boundingBox();
      expect(badgeBox).not.toBeNull();
      await page.mouse.move(badgeBox.x + 4, badgeBox.y + badgeBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        badgeBox.x + 90,
        badgeBox.y + badgeBox.height / 2 + 10,
        { steps: 8 },
      );
      await page.mouse.up();
      await expect
        .poll(() => page.evaluate(() => getSelection()?.toString() || ''))
        .toBe('');

      const dragPayload = await page.evaluate(() => {
        const badge = document.querySelector('.card-tag-liked');
        const data = new Map();
        const event = new DragEvent('dragstart', {
          bubbles: true,
          cancelable: true,
        });
        Object.defineProperty(event, 'dataTransfer', {
          value: {
            types: [],
            effectAllowed: '',
            setData(type, value) {
              data.set(type, value);
              if (!this.types.includes(type)) this.types.push(type);
            },
            getData(type) {
              return data.get(type) || '';
            },
          },
        });
        badge.dispatchEvent(event);
        return JSON.parse(data.get('text/plain') || '{}');
      });

      expect(dragPayload.items).toEqual([
        {
          url: 'https://example.com/drag-from-badge',
          title: 'Drag from badge',
        },
      ]);
    });
  });

  test('fixed documentation activity can be scrolled into view years later without filtering Timeline @webkit', async ({
    page,
  }) => {
    await page.clock.setFixedTime(Date.UTC(2036, 9, 14, 12));
    const seed = documentationSeed();
    const historyEntries = seed.events
      .filter((event) => event.action === 'visit_page')
      .map((event) => ({
        url: event.url,
        title: event.title,
        timestamp: event.timestamp,
        deviceId: seed.deviceId,
      }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        historyEntries,
      });
      const chart = page.locator('#relatedChartBars');
      await expect(chart).toBeVisible();
      await expect(chart).toHaveRole('group');
      const visibleActivity = () =>
        chart.evaluate((element) => {
          const viewport = element.getBoundingClientRect();
          return [...element.querySelectorAll('.chart-bar-group.has-data')]
            .filter((bar) => {
              const rect = bar.getBoundingClientRect();
              return rect.left >= viewport.left && rect.right <= viewport.right;
            })
            .map((bar) => bar.dataset.date);
        });
      await expect.poll(visibleActivity).toEqual([]);
      const rowsBefore = await page.locator('#relatedResults').innerText();
      await chart.hover();
      await page.mouse.wheel(-1_000_000, 0);
      await expect.poll(visibleActivity).toContain('2026-09-16');
      await expect.poll(visibleActivity).toContain('2026-08-12');
      await expect(chart.locator('.chart-bar-group.active')).toHaveCount(0);
      await expect(page.locator('#relatedResults')).toHaveText(rowsBefore);
    });
  });

  test('time chart scrollbar has a generous drag target without changing date filters @webkit', async ({
    playwright,
    browserName,
  }, testInfo) => {
    // Headless Chromium hides native scrollbars unless this default is removed.
    const browser = await playwright[browserName].launch({
      channel: testInfo.project.use.channel,
      ignoreDefaultArgs: ['--hide-scrollbars'],
    });
    try {
      const page = await browser.newPage({ timezoneId: 'UTC' });
      await page.clock.setFixedTime(Date.UTC(2026, 9, 28, 12));
      const historyEntries = ['2025-01-01', '2026-10-28'].map((date) => ({
        url: `https://example.com/scrollbar-${date}`,
        title: `Scrollbar ${date}`,
        timestamp: Date.parse(`${date}T12:00:00Z`),
        deviceId: 'device-a',
      }));

      await serveDesktopUi(async (desktopUrl) => {
        await openDesktopUi(page, desktopUrl, {
          setupComplete: true,
          historyEntries,
        });
        const chart = page.locator('#relatedChartBars');
        await expect(chart).toBeVisible();
        const thumbColor = () =>
          chart.evaluate(
            (el) =>
              getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor,
          );
        // Opening Timeline scrolls the chart to the newest dates automatically.
        await expect
          .poll(() => chart.evaluate((el) => el.scrollLeft))
          .toBeGreaterThan(0);
        expect(await thumbColor()).toBe('rgba(0, 0, 0, 0)');
        await chart.hover();
        await expect.poll(thumbColor).not.toBe('rgba(0, 0, 0, 0)');

        const selectedBar = chart.locator(
          '.chart-bar-group[data-date="2026-10-28"] .chart-bar',
        );
        await selectedBar.click();
        const rowsBefore = await page.locator('#relatedResults').innerText();
        await page.locator('#listLayout').screenshot({
          path: testInfo.outputPath('time-chart.png'),
        });
        const metrics = await chart.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return {
            right: bounds.right,
            bottom: bounds.bottom,
            scrollbarHeight: element.offsetHeight - element.clientHeight,
            maxScroll: element.scrollWidth - element.clientWidth,
          };
        });
        expect(metrics.maxScroll).toBeGreaterThan(0);
        expect(metrics.scrollbarHeight).toBeGreaterThanOrEqual(16);

        // Grab both edges of the scrollbar, outside the thin painted thumb.
        for (const inset of [2, 14]) {
          await chart.hover();
          await page.mouse.wheel(1_000_000, 0);
          await expect
            .poll(() => chart.evaluate((element) => element.scrollLeft))
            .toBe(metrics.maxScroll);
          const y = metrics.bottom - inset;
          await page.mouse.move(metrics.right - 12, y);
          await page.mouse.down();
          await page.mouse.move(metrics.right - 132, y, { steps: 12 });
          await page.mouse.up();
          await expect
            .poll(() => chart.evaluate((element) => element.scrollLeft))
            .toBeLessThan(metrics.maxScroll - 100);
          await expect(chart.locator('.chart-bar-group.active')).toHaveCount(1);
          await expect(page.locator('#relatedResults')).toHaveText(rowsBefore);
          await expect(page.locator('.chart-select-band')).toHaveCount(0);
        }
        await page.mouse.move(0, 0);
        await expect.poll(thumbColor).toBe('rgba(0, 0, 0, 0)');
      });
    } finally {
      await browser.close();
    }
  });

  test('highest time chart bar has vertical breathing room', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from({ length: 12 }, (_, i) => ({
      url: `https://example.com/chart-peak-${i}`,
      title: `Chart peak ${i}`,
      timestamp: now - i * 1000,
      deviceId: 'device-a',
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
      });
      await expect(page.locator('#relatedChart.visible')).toBeVisible();

      const chartMetrics = await page.evaluate(() => {
        const bars = document.getElementById('relatedChartBars');
        const row = bars.querySelector('.chart-bars-row');
        const tallest = [...bars.querySelectorAll('.chart-bar')].reduce(
          (max, bar) => {
            return !max ||
              bar.getBoundingClientRect().height >
                max.getBoundingClientRect().height
              ? bar
              : max;
          },
          null,
        );
        const rowRect = row.getBoundingClientRect();
        const barRect = tallest.getBoundingClientRect();
        return {
          rowTop: rowRect.top,
          barTop: barRect.top,
        };
      });

      expect(chartMetrics.barTop).toBeGreaterThan(chartMetrics.rowTop);
    });
  });

  test('explore chart date click keeps per-day duplicate rows scoped to their row date', async ({
    page,
  }) => {
    const selectedDate = new Date(Date.now() - 4 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const otherDate = new Date(Date.now() - 2 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const selectedTimestamp = new Date(`${selectedDate}T12:00:00Z`).getTime();
    const otherTimestamp = new Date(`${otherDate}T12:00:00Z`).getTime();
    const url = 'https://example.com/history-chart-per-day-duplicate';
    const slug = generateSlugFromUrl(url);
    const extraSession = {
      [pageKey(slug)]: {
        slug,
        url,
        title: 'History chart per-day duplicate',
        parentIds: [],
        childIds: [],
        visitDates: [visitDateInt(selectedDate), visitDateInt(otherDate)],
        timestamps: {
          'device-a': otherTimestamp,
        },
      },
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntriesByDate: {
          [selectedDate]: [
            {
              url,
              title: 'History chart per-day duplicate',
              timestamp: selectedTimestamp,
              deviceId: 'device-a',
            },
          ],
          [otherDate]: [
            {
              url,
              title: 'History chart per-day duplicate',
              timestamp: otherTimestamp,
              deviceId: 'device-a',
            },
          ],
        },
        extraSession,
      });

      await page.waitForFunction(() =>
        document
          .getElementById('relatedResults')
          ?._virtualScroller?._fullData?.some(
            (item) =>
              item.url ===
                'https://example.com/history-chart-per-day-duplicate' &&
              Array.isArray(item.listSlugs),
          ),
      );

      const selectedBar = page.locator(
        `#relatedChartBars .chart-bar-group[data-date="${selectedDate}"] .chart-bar`,
      );
      await expect(selectedBar).toBeVisible();
      await selectedBar.click();

      const visibleDuplicateTimestamps = await page.evaluate((rowUrl) => {
        const scroller =
          document.getElementById('relatedResults')._virtualScroller;
        return scroller.data
          .filter((item) => item.url === rowUrl)
          .map((item) => item.timestamps[0])
          .sort((left, right) => left - right);
      }, url);
      expect(visibleDuplicateTimestamps).toEqual([selectedTimestamp]);
    });
  });

  test('explore chart date click filters rows by durable visit dates', async ({
    page,
  }) => {
    const now = Date.now();
    const selectedDate = new Date(now - 3 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const otherDate = new Date(now - 2 * 86_400_000).toISOString().slice(0, 10);
    const todayVisitDate = visitDateInt(todayKey());
    const revisitedUrl = 'https://example.com/chart-filter-revisited';
    const otherRevisitedUrl =
      'https://example.com/chart-filter-other-revisited';
    const revisitedSlug = generateSlugFromUrl(revisitedUrl);
    const otherRevisitedSlug = generateSlugFromUrl(otherRevisitedUrl);
    const extraSession = {
      [pageKey(revisitedSlug)]: {
        slug: revisitedSlug,
        url: revisitedUrl,
        title: 'Chart filter revisited',
        parentIds: [],
        childIds: [],
        visitDates: [visitDateInt(selectedDate), todayVisitDate],
        timestamps: {
          'device-a': now,
        },
      },
      [pageKey(otherRevisitedSlug)]: {
        slug: otherRevisitedSlug,
        url: otherRevisitedUrl,
        title: 'Chart filter other revisited',
        parentIds: [],
        childIds: [],
        visitDates: [visitDateInt(otherDate), todayVisitDate],
        timestamps: {
          'device-a': now - 1000,
        },
      },
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [],
        extraSession,
      });

      await page.locator('#filterToggleBtn').click();
      await page
        .locator('.filter-checkbox input[data-key="visitedMultipleTimes"]')
        .click();
      await expect(
        page.locator(`.result-row[data-url="${revisitedUrl}"]`),
      ).toBeVisible();
      await expect(
        page.locator(`.result-row[data-url="${otherRevisitedUrl}"]`),
      ).toBeVisible();

      const selectedBar = page.locator(
        `#relatedChartBars .chart-bar-group[data-date="${selectedDate}"] .chart-bar`,
      );
      await expect(selectedBar).toBeVisible();
      await selectedBar.click();

      await expect(
        page.locator(`.result-row[data-url="${revisitedUrl}"]`),
      ).toBeVisible();
      await expect(
        page.locator(`.result-row[data-url="${otherRevisitedUrl}"]`),
      ).toHaveCount(0);

      const visibleUrls = await page.evaluate(() => {
        const scroller =
          document.getElementById('relatedResults')._virtualScroller;
        return scroller.data.map((item) => item.url);
      });
      expect(visibleUrls).toEqual([revisitedUrl]);
    });
  });

  test('explore time chart marquee selects every intersected date', async ({
    page,
  }) => {
    const dates = Array.from({ length: 5 }, (_, index) =>
      new Date(Date.now() - (6 - index) * 86_400_000)
        .toISOString()
        .slice(0, 10),
    );
    const historyEntriesByDate = Object.fromEntries(
      dates.map((date, index) => [
        date,
        [
          {
            url: `https://example.com/chart-marquee-${index}`,
            title: `Chart marquee ${index}`,
            timestamp: new Date(`${date}T12:00:00Z`).getTime(),
            deviceId: 'device-a',
          },
        ],
      ]),
    );

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [],
        historyEntriesByDate,
      });

      await expect(page.locator('#relatedResults .result-row')).toHaveCount(
        dates.length,
      );
      const firstSelectedGroup = page.locator(
        `#relatedChartBars .chart-bar-group[data-date="${dates[1]}"]`,
      );
      const lastSelectedGroup = page.locator(
        `#relatedChartBars .chart-bar-group[data-date="${dates[3]}"]`,
      );
      await expect(firstSelectedGroup.locator('.chart-bar')).toBeVisible();
      await expect(lastSelectedGroup.locator('.chart-bar')).toBeVisible();
      const firstBox = await firstSelectedGroup.boundingBox();
      const lastBox = await lastSelectedGroup.boundingBox();
      expect(firstBox).not.toBeNull();
      expect(lastBox).not.toBeNull();

      await page.mouse.move(firstBox.x + 2, firstBox.y + 4);
      await page.mouse.down();
      await page.mouse.move(
        lastBox.x + lastBox.width - 2,
        lastBox.y + lastBox.height - 4,
      );
      await expect(page.locator('.chart-select-band')).toBeVisible();
      await page.mouse.up();

      const activeGroups = page.locator(
        '#relatedChartBars .chart-bar-group.active',
      );
      await expect(activeGroups).toHaveCount(3);
      expect(
        await activeGroups.evaluateAll((groups) =>
          groups.map((group) => group.dataset.date),
        ),
      ).toEqual(dates.slice(1, 4));
      await expect(page.locator('.chart-select-band')).toHaveCount(0);
      await expect
        .poll(() =>
          page.evaluate(() =>
            document
              .getElementById('relatedResults')
              ._virtualScroller.data.map((item) => item.url),
          ),
        )
        .toEqual(
          dates
            .slice(1, 4)
            .map((_, index) => `https://example.com/chart-marquee-${index + 1}`)
            .reverse(),
        );
    });
  });

  test('committed search renders directly and date filters visible rows', async ({
    page,
  }) => {
    const selectedDate = new Date(Date.now() - 8 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const otherDate = new Date(Date.now() - 2 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const selectedTimestamp = new Date(`${selectedDate}T12:00:00Z`).getTime();
    const otherTimestamp = new Date(`${otherDate}T12:00:00Z`).getTime();
    const searchResults = Array.from({ length: 40 }, (_, i) => ({
      url: `https://example.com/search-date-filter-${i}`,
      title: `Search date filter ${i}`,
      timestamp: i === 0 ? selectedTimestamp : otherTimestamp - i * 1000,
      score: 4,
    }));

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [],
        searchHistoryResults: searchResults,
      });

      await commitDesktopSearch(page, 'date filter');
      await page.waitForFunction(
        ({ expected }) =>
          Number(
            document.getElementById('relatedResults').dataset.searchCount || 0,
          ) >= expected,
        { expected: searchResults.length },
      );
      await expect
        .poll(() =>
          page.evaluate(
            () => document.getElementById('relatedResults')._virtualScroller,
          ),
        )
        .toBe(null);

      await page.evaluate(async () => {
        const main = document.querySelector('.main');
        main.scrollTop = main.scrollHeight;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      });

      const selectedBar = page.locator(
        `#relatedChartBars .chart-bar-group[data-date="${selectedDate}"] .chart-bar`,
      );
      await expect(selectedBar).toBeVisible();
      await selectedBar.click();

      const metrics = await page.evaluate(() => {
        const main = document.querySelector('.main');
        const rows = [
          ...document.querySelectorAll('#relatedResults .result-row'),
        ];
        const visibleRows = rows.filter((row) => row.offsetParent !== null);
        return {
          scroller: document.getElementById('relatedResults')._virtualScroller,
          renderedCount: rows.length,
          visibleUrls: visibleRows.map((row) => row.dataset.url),
          scrollTop: main.scrollTop,
          maxScroll: main.scrollHeight - main.clientHeight,
          bottomPadding:
            parseFloat(
              getComputedStyle(document.getElementById('relatedResults'))
                .paddingBottom,
            ) || 0,
        };
      });
      expect(metrics.scroller).toBe(null);
      expect(metrics.renderedCount).toBeGreaterThanOrEqual(
        searchResults.length,
      );
      expect(metrics.visibleUrls).toEqual([
        'https://example.com/search-date-filter-0',
      ]);
      expect(metrics.scrollTop).toBeLessThanOrEqual(metrics.maxScroll + 1);
      expect(metrics.bottomPadding).toBeLessThan(200);
    });
  });

  test('select-all keyboard shortcut selects direct committed search rows', async ({
    page,
  }) => {
    const now = Date.now();
    const searchHistoryResults = [
      {
        url: 'https://example.com/search-select-all-one',
        title: 'Search select all one',
        timestamp: now - 1000,
        score: 4,
      },
      {
        url: 'https://example.com/search-select-all-two',
        title: 'Search select all two',
        timestamp: now - 2000,
        score: 4,
      },
    ];

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [],
        searchHistoryResults,
      });

      await commitDesktopSearch(page, 'select all');
      await page.waitForFunction(
        ({ expected }) =>
          Number(
            document.getElementById('relatedResults').dataset.searchCount || 0,
          ) === expected,
        { expected: searchHistoryResults.length },
      );
      await expect
        .poll(() =>
          page.evaluate(
            () => document.getElementById('relatedResults')._virtualScroller,
          ),
        )
        .toBe(null);

      await page.locator('#relatedResults .result-row').first().click();
      await expect(
        page.locator('#relatedResults .result-row.selected'),
      ).toHaveCount(1);
      await page.evaluate(() => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'a',
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });

      await expect(
        page.locator('#relatedResults .result-row.selected'),
      ).toHaveCount(searchHistoryResults.length);
      await expect(
        page.locator('#relatedResults .result-row.selected .result-title'),
      ).toHaveText(['Search select all one', 'Search select all two']);
    });
  });

  test('list chart date click filters pinned rows by page visit dates', async ({
    page,
  }) => {
    const selectedDate = new Date(Date.now() - 5 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const now = Date.now();
    const pinnedUrl = 'https://example.com/list-chart-visit-date';
    const pinnedSlug = generateSlugFromUrl(pinnedUrl);
    const otherUrl = 'https://example.com/list-chart-other-date';
    const otherSlug = generateSlugFromUrl(otherUrl);
    const extraSession = {
      [pageKey(pinnedSlug)]: {
        slug: pinnedSlug,
        url: pinnedUrl,
        title: 'List chart visit date',
        parentIds: [listKey('research')],
        childIds: [],
        visitDates: [visitDateInt(selectedDate)],
        timestamps: {
          'device-a': now,
        },
      },
      [pageKey(otherSlug)]: {
        slug: otherSlug,
        url: otherUrl,
        title: 'List chart other date',
        parentIds: [listKey('research')],
        childIds: [],
        visitDates: [visitDateInt(todayKey())],
        timestamps: {
          'device-a': now - 1000,
        },
      },
      [listKey('research')]: {
        slug: 'research',
        name: 'Research',
        pins: [
          { id: pageKey(pinnedSlug), pinnedAt: now },
          { id: pageKey(otherSlug), pinnedAt: now - 1000 },
        ],
      },
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        extraSession,
      });

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await expect(
        page.locator(`.result-row[data-url="${pinnedUrl}"]`),
      ).toBeVisible();

      const selectedBar = page.locator(
        `#relatedChartBars .chart-bar-group[data-date="${selectedDate}"] .chart-bar`,
      );
      await expect(selectedBar).toBeVisible();
      await selectedBar.click();

      await expect(
        page.locator(`.result-row[data-url="${pinnedUrl}"]`),
      ).toBeVisible();
      await expect(
        page.locator(`.result-row[data-url="${otherUrl}"]`),
      ).toBeHidden();
    });
  });

  test('recycle bin updates immediately after deleting a list', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await expect(page.locator('#recycleBinBtn')).toBeHidden();
      await page.locator('.sidebar-item[data-list-id="research"]').hover();
      await page
        .locator('.sidebar-item[data-list-id="research"] .remove-list')
        .click({ force: true });

      await expect(page.locator('#recycleBinBtn')).toBeVisible();
      await expect(page.locator('#recycleBinCount')).toHaveText('1');
      await page.locator('#recycleBinBtn').click();
      await expect(page.locator('.recycle-card-key')).toContainText(
        'list:research',
      );
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .recycleBinKeys()
              .map((entry) => entry.key),
          ),
        )
        .toEqual(['list:research']);
    });
  });

  test('empty recycle bin works immediately after deleting a list', async ({
    page,
  }) => {
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
      });

      await page.locator('.sidebar-item[data-list-id="research"]').hover();
      await page
        .locator('.sidebar-item[data-list-id="research"] .remove-list')
        .click({ force: true });
      await page.locator('#recycleBinBtn').click();
      await expect(page.locator('.recycle-card-key')).toHaveText(
        'list:research',
      );

      await page.locator('.empty-bin-btn').click();

      await expect(page.locator('.recycle-card')).toHaveCount(0);
      await expect(page.locator('#recycleBinEmpty')).toBeVisible();
      await expect(page.locator('#recycleBinBtn')).toBeHidden();
      await expect
        .poll(() =>
          page.evaluate(() =>
            window.__desktopVisualHarness
              .recycleBinKeys()
              .map((entry) => entry.key),
          ),
        )
        .toEqual([]);
    });
  });

  test('sidebar auto-scrolls while dragging lists or pages near its edges', async ({
    page,
  }) => {
    const extraSession = {
      'manifest:list-order': { tree: [] },
    };
    for (let i = 0; i < 48; i++) {
      const slug = `overflow-${i}`;
      extraSession['manifest:list-order'].tree.push({
        id: listKey(slug),
        children: [],
      });
      extraSession[listKey(slug)] = {
        slug,
        name: `Overflow ${i}`,
        pins: [],
      };
    }

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        extraSession,
      });

      await page.waitForFunction(
        () => document.querySelectorAll('.sidebar-item').length >= 40,
      );

      const scrollDelta = await page.evaluate(async () => {
        const sidebar = document.querySelector('.sidebar-content');
        const target = document.querySelector(
          '.sidebar-item[data-list-id="overflow-1"]',
        );
        const rect = sidebar.getBoundingClientRect();
        const dispatchDragover = async ({ clientY, dataTransfer }) => {
          const event = new DragEvent('dragover', {
            bubbles: true,
            cancelable: true,
            clientX: rect.left + 20,
            clientY,
          });
          Object.defineProperty(event, 'dataTransfer', {
            value: dataTransfer,
          });
          target.dispatchEvent(event);
          await new Promise((resolve) => setTimeout(resolve, 250));
        };
        const listTransfer = {
          types: ['application/x-list-reorder'],
          dropEffect: '',
          getData() {
            return 'overflow-0';
          },
          setData() {},
        };
        const pageTransfer = {
          types: ['text/plain'],
          dropEffect: '',
          getData(type) {
            if (type === 'text/plain') {
              return JSON.stringify({
                items: [
                  {
                    url: 'https://example.com/sidebar-page-drag',
                    title: 'Sidebar page drag',
                  },
                ],
              });
            }
            return '';
          },
          setData() {},
        };

        sidebar.scrollTop = 0;
        await dispatchDragover({
          clientY: rect.bottom - 2,
          dataTransfer: listTransfer,
        });
        const afterDown = sidebar.scrollTop;

        sidebar.scrollTop = sidebar.scrollHeight;
        await dispatchDragover({
          clientY: rect.top + 2,
          dataTransfer: listTransfer,
        });
        const afterUp =
          sidebar.scrollHeight - sidebar.clientHeight - sidebar.scrollTop;

        sidebar.scrollTop = 0;
        await dispatchDragover({
          clientY: rect.bottom - 2,
          dataTransfer: pageTransfer,
        });
        const pageDown = sidebar.scrollTop;

        sidebar.scrollTop = 0;
        target.dispatchEvent(
          new DragEvent('dragover', {
            bubbles: true,
            cancelable: true,
            clientX: rect.left + 20,
            clientY: rect.bottom - 2,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
        const beforeDragEnd = sidebar.scrollTop;
        target.dispatchEvent(
          new DragEvent('dragend', {
            bubbles: false,
            cancelable: true,
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        const afterDragEnd = sidebar.scrollTop;

        return {
          down: afterDown,
          up: afterUp,
          pageDown,
          dragEndDelta: afterDragEnd - beforeDragEnd,
        };
      });

      expect(scrollDelta.down).toBeGreaterThan(0);
      expect(scrollDelta.up).toBeGreaterThan(0);
      expect(scrollDelta.pageDown).toBeGreaterThan(0);
      expect(scrollDelta.dragEndDelta).toBeLessThanOrEqual(1);
    });
  });

  test('keyword rule preview checks recent visits from desktop history', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = [
      {
        url: 'https://example.com/rule-preview-match',
        title: 'Rule preview needle',
        timestamp: now,
        deviceId: 'device-a',
      },
    ];

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
        previewRuleMatchesByPattern: {
          needle: ['https://example.com/rule-preview-match'],
        },
      });

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await page.locator('#inboxToggleBtn').click();
      await page.locator('#rulesAddBtn').click();
      await page.locator('.rule-edit-input').fill('needle');
      await page.locator('.rule-preview-btn').click();

      await expect(page.locator('#rulesPreviewList')).toContainText(
        'Rule preview needle',
      );
      await expect
        .poll(() =>
          page.evaluate(
            () => window.__desktopVisualHarness.previewRuleInvocations().length,
          ),
        )
        .toBeGreaterThan(0);
      await expect(
        page.getByText('No visits found to match against'),
      ).toHaveCount(0);
    });
  });

  test('keyword rule preview replaces stale results on repeated previews', async ({
    page,
  }) => {
    const now = Date.now();
    const firstTitle = 'Rule preview first needle';
    const secondTitle = 'Rule preview second marker';
    const historyEntries = [
      {
        url: 'https://example.com/rule-preview/first',
        title: firstTitle,
        timestamp: now,
        deviceId: 'device-a',
      },
      {
        url: 'https://example.com/rule-preview/second',
        title: secondTitle,
        timestamp: now - 1000,
        deviceId: 'device-a',
      },
    ];

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
        previewRuleMatchesByPattern: {
          needle: ['https://example.com/rule-preview/first'],
          marker: ['https://example.com/rule-preview/second'],
        },
      });

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await page.locator('#inboxToggleBtn').click();
      await page.locator('#rulesAddBtn').click();
      await page.locator('.rule-edit-input').fill('needle');
      await page.locator('.rule-preview-btn').click();
      await expect(page.locator('#rulesPreviewList')).toContainText(firstTitle);

      await page.locator('.rule-edit-input').fill('marker');
      await page.locator('.rule-preview-btn').click();

      await expect(page.locator('#rulesPreviewList')).toContainText(
        secondTitle,
      );
      await expect(page.locator('#rulesPreviewList')).not.toContainText(
        firstTitle,
      );
    });
  });

  test(`keyword rule preview combines recent visits and active list pins seed=${DESKTOP_RULE_PREVIEW_SEED}`, async ({
    page,
  }) => {
    const random = seededRandom(DESKTOP_RULE_PREVIEW_SEED);
    const now = Date.now();
    const nouns = ['Atlas', 'Beacon', 'Cinder', 'Drift', 'Ember', 'Fjord'];
    const verbs = ['audit', 'brief', 'index', 'map', 'review', 'trace'];
    const titleMatch = `${pickSeeded(random, nouns)} Mixed NEEDLE ${pickSeeded(random, verbs)}`;
    const urlOnlyMiss = `${pickSeeded(random, nouns)} plain ${pickSeeded(random, verbs)}`;
    const pinnedTitle = `${pickSeeded(random, nouns)} pinned NeEdLe ${pickSeeded(random, verbs)}`;
    const pinnedUrl = 'https://example.com/rule-preview/pinned-active-list';
    const pinnedSlug = generateSlugFromUrl(pinnedUrl);
    const historyEntries = [
      {
        url: 'https://example.com/rule-preview/title-match',
        title: titleMatch,
        timestamp: now,
        deviceId: 'device-a',
      },
      {
        url: 'https://example.com/rule-preview/needle-url-only',
        title: urlOnlyMiss,
        timestamp: now - 1000,
        deviceId: 'device-a',
      },
    ];
    const extraSession = {
      [pageKey(pinnedSlug)]: {
        slug: pinnedSlug,
        url: pinnedUrl,
        title: pinnedTitle,
        parentIds: [listKey('research')],
        childIds: [],
        visitDates: [visitDateInt(todayKey())],
        timestamps: { 'device-a': now - 2000 },
      },
      [listKey('research')]: {
        slug: 'research',
        name: 'Research',
        pins: [{ id: pageKey(pinnedSlug), pinnedAt: now - 2000 }],
      },
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
        extraSession,
        previewRuleMatchesByPattern: {
          needle: ['https://example.com/rule-preview/title-match', pinnedUrl],
        },
      });

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await expect(
        page.locator(`.result-row[data-url="${pinnedUrl}"]`),
      ).toBeVisible();
      await page.locator('#inboxToggleBtn').click();
      await page.locator('#rulesAddBtn').click();
      await page.locator('.rule-edit-input').fill('needle');
      await page.locator('.rule-preview-btn').click();

      await expect(page.locator('#rulesPreviewList')).toContainText(titleMatch);
      await expect(page.locator('#rulesPreviewList')).not.toContainText(
        urlOnlyMiss,
      );
      await expect(page.locator('#rulesPinsPreviewList')).toContainText(
        pinnedTitle,
      );
    });
  });

  for (const { query, structured } of [
    { query: '', structured: false },
    { query: 'needle', structured: false },
    { query: 'needle', structured: true },
  ]) {
    test(`deleting nonadjacent list pages refreshes after all unpins (${structured ? 'structured filter' : query || 'unfiltered'}) @webkit`, async ({
      page,
    }) => {
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      const now = Date.UTC(2026, 10, 1, 12);
      const urls = Array.from(
        { length: 6 },
        (_, index) => `https://example.com/bulk-delete-${index}`,
      );
      const extraSession = Object.fromEntries(
        urls.map((url, index) => {
          const slug = generateSlugFromUrl(url);
          return [
            pageKey(slug),
            {
              slug,
              url,
              title: `${index < 5 ? 'needle' : 'keep'} ${index}`,
              likes: 1,
            },
          ];
        }),
      );
      extraSession[listKey('research')] = {
        slug: 'research',
        name: 'Research',
        pins: urls.map((url, index) => ({
          id: pageKey(generateSlugFromUrl(url)),
          pinnedAt: now - index,
        })),
      };

      await serveDesktopUi(async (desktopUrl) => {
        await page.route('**/favicon.ico', (route) =>
          route.fulfill({ status: 204 }),
        );
        await openDesktopUi(page, desktopUrl, { extraSession });
        await page.locator('.sidebar-item[data-list-id="research"]').click();
        await expect(page.locator('#relatedResults .result-row')).toHaveCount(
          6,
        );
        if (query) {
          await commitDesktopSearch(page, query);
          await expect(page.locator('#relatedResults .result-row')).toHaveCount(
            5,
          );
        }
        if (structured) {
          await page.locator('#filterToggleBtn').click();
          await page
            .locator('.filter-checkbox input[data-key="liked"]')
            .click();
          await expect(page.locator('#relatedResults .result-row')).toHaveCount(
            5,
          );
        }
        await page.locator('#relatedResults .result-title').first().click();
        await page
          .locator('#relatedResults .result-title')
          .nth(2)
          .click({ modifiers: ['ControlOrMeta'] });
        await expect(
          page.locator('#relatedResults .result-row.selected'),
        ).toHaveCount(2);
        await page
          .locator('#relatedResults .result-title')
          .nth(4)
          .click({ modifiers: ['ControlOrMeta'] });
        await expect(
          page.locator('#relatedResults .result-row.selected'),
        ).toHaveCount(3);

        await page.evaluate(
          ({ olderRefreshFails, structured }) => {
            const invoke = window.__TAURI__.core.invoke;
            const olderRefresh = new Promise((resolve) => {
              window.__releaseOlderPinRefresh = resolve;
            });
            let heldRead = false;
            let heldEnrichment = false;
            let completedUnpins = 0;
            window.__deletionRefreshReads = [];
            window.__olderPinRefreshDelivered = false;
            window.__TAURI__.core.invoke = async (command, payload) => {
              const action = payload?.request?.action;
              if (command === 'bridge_action' && action === 'getListDisplay') {
                if (!heldRead) {
                  heldRead = true;
                  const response = await invoke(command, payload);
                  if (structured) return response;
                  window.__olderPinReadWaiting = true;
                  await olderRefresh;
                  window.__olderPinRefreshDelivered = true;
                  if (olderRefreshFails) {
                    throw new Error(
                      'list pin references missing page deleted-during-refresh',
                    );
                  }
                  return response;
                }
                window.__deletionRefreshReads.push(completedUnpins);
                if (completedUnpins < 3) {
                  // A real native run hit this error when an earlier projection
                  // was resolving a page removed by a later unpin command.
                  throw new Error(
                    'list pin references missing page deleted-during-refresh',
                  );
                }
              }
              if (
                command === 'bridge_action' &&
                action === 'getPageContext' &&
                structured &&
                !heldEnrichment
              ) {
                heldEnrichment = true;
                const response = await invoke(command, payload);
                window.__olderPinReadWaiting = true;
                await olderRefresh;
                window.__olderPinRefreshDelivered = true;
                return response;
              }
              const response = await invoke(command, payload);
              if (command === 'bridge_action' && action === 'removeListPins') {
                completedUnpins += payload.request.urls.length;
                window.__desktopVisualHarness.emitRuntimeMessage({
                  action: 'mutation',
                  type: 'pins',
                  listId: 'research',
                });
              }
              return response;
            };
            window.__desktopVisualHarness.emitRuntimeMessage({
              action: 'mutation',
              type: 'pins',
              listId: 'research',
            });
          },
          { olderRefreshFails: Boolean(query) && !structured, structured },
        );

        await page.waitForFunction(() => window.__olderPinReadWaiting);
        await page.keyboard.press('Delete');

        await expect
          .poll(() =>
            page.evaluate(
              () =>
                window.__desktopVisualHarness.sessionValue('list:research')
                  .pins,
            ),
          )
          .toEqual(
            [1, 3, 5].map(
              (index) => extraSession[listKey('research')].pins[index],
            ),
          );
        await expect(page.locator('#relatedResults .result-row')).toHaveCount(
          query ? 2 : 3,
        );
        await page.evaluate(async () => {
          window.__releaseOlderPinRefresh();
          // Let the delivered response finish the normal asynchronous render.
          await new Promise((resolve) => requestAnimationFrame(resolve));
        });
        expect(
          await page.evaluate(() => window.__olderPinRefreshDelivered),
        ).toBe(true);
        await expect(page.locator('#relatedResults .result-row')).toHaveCount(
          query ? 2 : 3,
        );
        await expect(
          page.locator('.sidebar-item[data-list-id="research"] .pin-count'),
        ).toHaveText('3');
        await expect(page.locator('#errorBubble')).toHaveCount(0);
        expect(errors).toEqual([]);
        expect(
          await page.evaluate(() => window.__deletionRefreshReads),
        ).toEqual([3]);
        if (query) {
          await page.locator('#searchDraftClearBtn').click();
          await expect(page.locator('#relatedResults .result-row')).toHaveCount(
            3,
          );
          expect(
            await page
              .locator('#relatedResults .result-row')
              .evaluateAll((rows) => rows.map((row) => row.dataset.url)),
          ).toEqual([1, 3, 5].map((index) => urls[index]));
        }
        expect(
          await page.evaluate(() =>
            window.__desktopVisualHarness
              .bridgeActionInvocations()
              .filter((request) => request.action === 'removeListPins')
              .map((request) => request.urls),
          ),
        ).toEqual([[0, 2, 4].map((index) => urls[index])]);
      });
    });
  }

  test('deleting a pinned page preserves the list scroll position', async ({
    page,
  }) => {
    const now = Date.now();
    const pins = [];
    const extraSession = {};
    for (let i = 0; i < VIRTUALIZED_ENTRY_COUNT; i++) {
      const url = `https://example.com/delete-scroll-${i}`;
      const slug = generateSlugFromUrl(url);
      pins.push({ id: pageKey(slug), pinnedAt: now - i * 1000 });
      extraSession[pageKey(slug)] = {
        slug,
        url,
        title: `Delete scroll ${i}`,
        watermark: now - i * 1000,
      };
    }
    extraSession[listKey('research')] = {
      slug: 'research',
      name: 'Research',
      pins,
    };

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        extraSession,
      });

      await page.locator('.sidebar-item[data-list-id="research"]').click();
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      const before = await page.evaluate(async () => {
        const main = document.querySelector('.main');
        main.scrollTop = 1800;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        return main.scrollTop;
      });
      await page.evaluate(async () => {
        const rows = [...document.querySelectorAll('.result-row')];
        rows[6].classList.add('selected');
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Delete',
          }),
        );
      });
      await page.waitForFunction(
        () =>
          ![...document.querySelectorAll('.result-title')].some(
            (node) => node.textContent.trim() === 'Delete scroll 6',
          ),
      );

      const after = await page.evaluate(() => {
        const main = document.querySelector('.main');
        return {
          scrollTop: main.scrollTop,
          maxScroll: main.scrollHeight - main.clientHeight,
        };
      });
      expect(Math.abs(after.scrollTop - before)).toBeLessThanOrEqual(80);
      expect(after.scrollTop).toBeLessThan(after.maxScroll - 200);

      await page
        .locator('#relatedResults .result-row')
        .first()
        .evaluate((row) => (row.dataset.refreshProbe = 'before-mutation'));
      await page.evaluate(() =>
        window.__desktopVisualHarness.emitRuntimeMessage({
          action: 'mutation',
          type: 'pins',
          listId: 'research',
        }),
      );
      await expect(
        page.locator('[data-refresh-probe="before-mutation"]'),
      ).toHaveCount(0);
      const afterNotification = await page
        .locator('.main')
        .evaluate((main) => main.scrollTop);
      expect(Math.abs(afterNotification - before)).toBeLessThanOrEqual(100);

      const externallyRemovedUrl = 'https://example.com/delete-scroll-3';
      const externallyRemovedId = pageKey(
        generateSlugFromUrl(externallyRemovedUrl),
      );
      await page.evaluate((pinId) => {
        const harness = window.__desktopVisualHarness;
        const list = harness.sessionValue('list:research');
        harness.updateSessionValue('list:research', {
          ...list,
          pins: list.pins.filter((pin) => pin.id !== pinId),
        });
        harness.emitRuntimeMessage({
          action: 'mutation',
          type: 'pins',
          listId: 'research',
        });
      }, externallyRemovedId);
      await expect(
        page.locator(
          `#relatedResults .result-row[data-url="${externallyRemovedUrl}"]`,
        ),
      ).toHaveCount(0);
      const afterExternalChange = await page
        .locator('.main')
        .evaluate((main) => main.scrollTop);
      expect(Math.abs(afterExternalChange - before)).toBeLessThanOrEqual(160);
    });
  });

  test('a failed list refresh shows the daemon error and keeps the current rows', async ({
    page,
  }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const url = 'https://example.com/refresh-failure';
    const slug = generateSlugFromUrl(url);
    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        extraSession: {
          [listKey('research')]: {
            slug: 'research',
            name: 'Research',
            pins: [{ id: pageKey(slug), pinnedAt: Date.now() }],
          },
          [pageKey(slug)]: {
            slug,
            url,
            title: 'Refresh failure page',
            watermark: Date.now(),
          },
        },
      });
      await page.locator('.sidebar-item[data-list-id="research"]').click();
      const row = page.locator(
        `#relatedResults .result-row[data-url="${url}"]`,
      );
      await expect(row).toBeVisible();
      await row.evaluate((el) => (el.dataset.refreshProbe = 'unchanged'));
      await page.evaluate(() => {
        const invoke = window.__TAURI__.core.invoke;
        window.__TAURI__.core.invoke = async (command, payload) => {
          if (
            command === 'bridge_action' &&
            payload?.request?.action === 'getListDisplay'
          ) {
            throw 'Daemon read failed';
          }
          return invoke(command, payload);
        };
        window.__desktopVisualHarness.emitRuntimeMessage({
          action: 'mutation',
          type: 'pins',
          listId: 'research',
        });
      });
      await expect(page.locator('#errorBubble')).toBeVisible();
      await expect(page.locator('#errorBubble')).toContainText(
        'Daemon read failed',
      );
      await expect(row).toHaveAttribute('data-refresh-probe', 'unchanged');
      expect(errors).toEqual([]);
    });
  });

  test('clearing a search query does not jump the results scroll to the end', async ({
    page,
  }) => {
    const now = Date.now();
    const historyEntries = Array.from(
      { length: VIRTUALIZED_ENTRY_COUNT },
      (_, i) => ({
        url: `https://example.com/search-clear-${i}`,
        title: `Search clear ${i}`,
        timestamp: now - i * 1000,
        deviceId: 'device-a',
      }),
    );

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      await commitDesktopSearch(page, 'Search clear');
      await page.waitForFunction(
        () =>
          Number(
            document.getElementById('relatedResults').dataset.searchCount || 0,
          ) > 0,
      );
      const before = await page.evaluate(async () => {
        const main = document.querySelector('.main');
        main.scrollTop = 1600;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const mainTop = main.getBoundingClientRect().top;
        const firstVisible = [...document.querySelectorAll('.result-row')].find(
          (row) => row.getBoundingClientRect().bottom > mainTop + 1,
        );
        return {
          scrollTop: main.scrollTop,
          firstUrl: firstVisible?.dataset.url || '',
        };
      });
      await page.evaluate(() => {
        const input = document.getElementById('searchDraftInput');
        input.value = '';
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        input.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Enter',
          }),
        );
      });
      await page.waitForFunction(
        () =>
          document.getElementById('relatedResults')._virtualScroller?._fullData
            ?.length > 0,
      );

      const after = await page.evaluate(() => {
        const main = document.querySelector('.main');
        const mainTop = main.getBoundingClientRect().top;
        const firstVisible = [...document.querySelectorAll('.result-row')].find(
          (row) => row.getBoundingClientRect().bottom > mainTop + 1,
        );
        return {
          scrollTop: main.scrollTop,
          maxScroll: main.scrollHeight - main.clientHeight,
          firstUrl: firstVisible?.dataset.url || '',
        };
      });
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(
        120,
      );
      expect(after.scrollTop).toBeLessThan(after.maxScroll - 200);
    });
  });

  test('reopening a hidden searched desktop window preserves current results without re-searching', async ({
    page,
  }) => {
    const now = Date.now();
    const searchHistoryResults = Array.from(
      { length: VIRTUALIZED_ENTRY_COUNT },
      (_, i) => ({
        url: `https://example.com/search-reopen-${i}`,
        title: `Search reopen ${i}`,
        timestamp: now - i * 1000,
        score: 1,
      }),
    );

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: 'https://example.com/search-reopen-loaded-decoy',
            title: 'Loaded decoy',
            timestamp: now,
            deviceId: 'device-a',
          },
        ],
        searchHistoryResults,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      await commitDesktopSearch(page, 'Search reopen');
      await page.waitForFunction(
        ({ expected }) =>
          Number(
            document.getElementById('relatedResults').dataset.searchCount || 0,
          ) >= expected,
        { expected: searchHistoryResults.length },
      );

      const before = await page.evaluate(async () => {
        const main = document.querySelector('.main');
        main.scrollTop = 1600;
        await new Promise((resolve) => requestAnimationFrame(resolve));
        const mainTop = main.getBoundingClientRect().top;
        const firstVisible = [...document.querySelectorAll('.result-row')].find(
          (row) => row.getBoundingClientRect().bottom > mainTop + 1,
        );
        return {
          scrollTop: main.scrollTop,
          firstUrl: firstVisible?.dataset.url || '',
        };
      });
      const searchInvocationsBeforeReopen = await page.evaluate(() =>
        window.__desktopVisualHarness.searchHistoryInvocationCount(),
      );

      await expectNoHistorySearchDuringVisibilityRefresh(
        page,
        searchInvocationsBeforeReopen,
        () =>
          page.evaluate(() => {
            const input = document.getElementById('searchDraftInput');
            input.blur();
            Object.defineProperty(document, 'visibilityState', {
              configurable: true,
              value: 'hidden',
            });
            document.dispatchEvent(new Event('visibilitychange'));
            Object.defineProperty(document, 'visibilityState', {
              configurable: true,
              value: 'visible',
            });
            document.dispatchEvent(new Event('visibilitychange'));
            input.focus({ preventScroll: true });
          }),
      );
      await expect(
        page.locator(`.result-row[data-url="${before.firstUrl}"]`),
      ).toBeVisible();
      await page.evaluate((scrollTop) => {
        document.querySelector('.main').scrollTop = scrollTop;
      }, before.scrollTop);

      await expectNoHistorySearchDuringVisibilityRefresh(
        page,
        searchInvocationsBeforeReopen,
        () =>
          page.evaluate(
            ({ now }) => {
              const main = document.querySelector('.main');
              Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                value: 'hidden',
              });
              document.dispatchEvent(new Event('visibilitychange'));
              main.dataset.previousDisplay = main.style.display;
              main.style.display = 'none';
              window.__desktopVisualHarness.appendHistoryEntry({
                url: 'https://example.com/search-reopen-new',
                title: 'Search reopen new',
                timestamp: now + 10_000,
                deviceId: 'device-a',
              });
              Object.defineProperty(document, 'visibilityState', {
                configurable: true,
                value: 'visible',
              });
              document.dispatchEvent(new Event('visibilitychange'));
              setTimeout(() => {
                main.style.display = main.dataset.previousDisplay || '';
              }, 50);
            },
            { now },
          ),
      );
      await page.waitForFunction(() => {
        const related = document.getElementById('relatedResults');
        return (
          Number(related?.dataset.searchCount || 0) > 0 &&
          document.querySelectorAll('#relatedResults .result-row').length > 0
        );
      });
      await page.waitForFunction(
        () => document.querySelector('.main')?.clientHeight > 0,
      );

      const after = await page.evaluate(() => {
        const main = document.querySelector('.main');
        const mainTop = main.getBoundingClientRect().top;
        const firstVisible = [...document.querySelectorAll('.result-row')].find(
          (row) => row.getBoundingClientRect().bottom > mainTop + 1,
        );
        return {
          scrollTop: main.scrollTop,
          maxScroll: main.scrollHeight - main.clientHeight,
          firstUrl: firstVisible?.dataset.url || '',
        };
      });
      expect(after.firstUrl).toBe(before.firstUrl);
      expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThanOrEqual(
        120,
      );
      expect(after.scrollTop).toBeLessThan(after.maxScroll - 200);
    });
  });

  test('entering a search query from a short top view keeps results at the top', async ({
    page,
  }) => {
    const now = Date.now();
    const searchHistoryResults = Array.from(
      { length: VIRTUALIZED_ENTRY_COUNT },
      (_, i) => ({
        url: `https://example.com/search-enter-${i}`,
        title: `Search enter ${i}`,
        timestamp: now - i * 1000,
        score: 1,
      }),
    );

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: 'https://example.com/short-before-search',
            title: 'Short before search',
            timestamp: now,
            deviceId: 'device-a',
          },
        ],
        searchHistoryResults,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      const before = await page.evaluate(() => {
        const main = document.querySelector('.main');
        return {
          scrollTop: main.scrollTop,
          maxScroll: main.scrollHeight - main.clientHeight,
        };
      });
      expect(before.scrollTop).toBe(0);
      expect(before.maxScroll).toBe(0);

      await commitDesktopSearch(page, 'Search enter');
      await expect(
        page.locator('.result-row .result-title').first(),
      ).toHaveText('Search enter 0');
      await page.waitForFunction(
        () => {
          const main = document.querySelector('.main');
          return main && main.scrollHeight - main.clientHeight > 1000;
        },
        null,
        { timeout: 5000 },
      );

      const after = await page.evaluate(() => {
        const main = document.querySelector('.main');
        return {
          scrollTop: main.scrollTop,
          maxScroll: main.scrollHeight - main.clientHeight,
          firstTitle: document
            .querySelector('.result-row .result-title')
            ?.textContent?.trim(),
        };
      });
      expect(after.maxScroll).toBeGreaterThan(1000);
      expect(after.scrollTop).toBe(0);
      expect(after.firstTitle).toBe('Search enter 0');
    });
  });

  test('search does not append unrelated history after matching results', async ({
    page,
  }) => {
    const now = Date.now();
    const searchHistoryResults = [
      {
        url: 'https://example.com/canon-result-one',
        title: 'Canon result one',
        timestamp: now - 1000,
        score: 2,
      },
      {
        url: 'https://example.com/canon-result-two',
        title: 'Canon result two',
        timestamp: now - 2000,
        score: 2,
      },
    ];

    await serveDesktopUi(async (desktopUrl) => {
      await openDesktopUi(page, desktopUrl, {
        setupComplete: true,
        colorScheme: 'amber',
        historyEntries: [
          {
            url: 'https://example.com/irrelevant-before-search',
            title: 'Irrelevant before search',
            timestamp: now,
            deviceId: 'device-a',
          },
        ],
        searchHistoryResults,
      });
      await page.waitForFunction(
        () => document.querySelectorAll('.result-row').length > 0,
      );

      await commitDesktopSearch(page, 'Canon');
      await page.waitForFunction(
        ({ expected }) =>
          Number(
            document.getElementById('relatedResults').dataset.searchCount || 0,
          ) === expected,
        { expected: searchHistoryResults.length },
      );
      await expect
        .poll(() =>
          page.evaluate(
            () => document.getElementById('relatedResults')._virtualScroller,
          ),
        )
        .toBe(null);

      const resultTitles = await page.evaluate(() => {
        return [
          ...document.querySelectorAll('#relatedResults .result-title'),
        ].map((item) => item.textContent.trim());
      });
      expect(resultTitles).toEqual(['Canon result one', 'Canon result two']);
    });
  });
});
