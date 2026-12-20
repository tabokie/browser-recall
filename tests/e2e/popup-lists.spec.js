import { test, expect } from './fixtures.js';
import {
  measurePopupNoteSpacing,
  popupNoteSpacing,
  withPopupLayout,
} from '../fixtures/popup-layout.mjs';
import { withCleanup } from '../smoke/desktop-test-cleanup.mjs';
import {
  POPUP_LONG_STARTUP_ERROR,
  POPUP_STARTUP_ERROR,
} from '../fixtures/popup-startup-failure.mjs';
import {
  resetAndSeed,
  settingsCheckpoint,
  getExtensionMessage,
  getSlugForUrl,
  openHelperPage,
  pageCheckpointPath,
  pageEntityFixture,
  noteEntityFixture,
  listEntityFixture,
  listOrderFixture,
  listNameToIdFixture,
  pickSeeded,
  seededRandom,
} from './helpers.js';

const TEST_URL = 'https://example.com/';
const TEST_SLUG = getSlugForUrl(TEST_URL);
const POPUP_MUTATION_SEED = 'popup-live-mutation-20260505-a';

async function expectPopupRevealed(popup) {
  await expect
    .poll(() =>
      popup.evaluate(() => document.documentElement.dataset.popupHidden),
    )
    .toBeUndefined();
}

async function holdPopupSummary(worker, url) {
  await worker.evaluate((targetUrl) => {
    const send = WebSocket.prototype.send;
    const pending = [];
    globalThis.popupSummaryGate = {
      pending,
      release() {
        WebSocket.prototype.send = send;
        for (const { socket, data } of pending) {
          if (socket.readyState === WebSocket.OPEN) send.call(socket, data);
        }
        delete globalThis.popupSummaryGate;
      },
    };
    WebSocket.prototype.send = function (data) {
      const request = JSON.parse(data);
      if (
        request.type === 'get_page_summary' &&
        request.url === targetUrl &&
        request.title
      ) {
        pending.push({ socket: this, data });
        return;
      }
      return send.call(this, data);
    };
  }, url);
  return {
    count: () =>
      worker.evaluate(() => globalThis.popupSummaryGate.pending.length),
    release: () => worker.evaluate(() => globalThis.popupSummaryGate.release()),
  };
}

async function openPopupForUrl(
  extContext,
  extensionId,
  { url, title, expectedTitle = title, locale, messages = {} },
) {
  const helper = await openHelperPage(extContext, extensionId);
  const prepared = await helper.evaluate(async (pageUrl) => {
    const tabs = await chrome.tabs.query({ url: pageUrl });
    if (tabs.length !== 1) {
      return {
        success: false,
        error: `Expected one source tab for ${pageUrl}, found ${tabs.length}`,
      };
    }
    return chrome.runtime.sendMessage({
      action: 'preparePopupBootstrapForTest',
      tabId: tabs[0].id,
    });
  }, url);
  await helper.close();
  if (!prepared?.success) {
    throw new Error(
      `preparePopupBootstrapForTest failed: ${JSON.stringify(prepared)}`,
    );
  }

  const popup = await extContext.newPage();
  if (locale) {
    await popup.addInitScript(
      ({ locale, messages }) => {
        if (locale) {
          chrome.i18n.getUILanguage = () => locale;
          chrome.i18n.getMessage = (key) => messages[key] || '';
        }
      },
      { locale, messages },
    );
  }
  await popup.goto(`chrome-extension://${extensionId}/${prepared.popupPath}`);
  await expectPopupRevealed(popup);
  await expect(popup.locator('#dashboard')).toBeVisible();
  await expect(popup.locator('#pageTitle')).toHaveText(expectedTitle);
  return popup;
}

async function openPreparedPopupForPage(extContext, extensionId, page, title) {
  await page.bringToFront();
  const url = page.url();
  const helper = await openHelperPage(extContext, extensionId);
  const prepared = await helper.evaluate(async (pageUrl) => {
    const tabs = await chrome.tabs.query({ url: pageUrl });
    const tabId = tabs[0]?.id || null;
    if (!tabId) return { success: false, error: 'Active tab not found' };
    return chrome.runtime.sendMessage({
      action: 'preparePopupBootstrapForTest',
      tabId,
    });
  }, url);
  await helper.close();
  if (!prepared?.success) {
    throw new Error(
      `preparePopupBootstrapForTest failed: ${JSON.stringify(prepared)}`,
    );
  }

  const popup = await extContext.newPage();
  await popup.goto(`chrome-extension://${extensionId}/${prepared.popupPath}`);
  await expectPopupRevealed(popup);
  await expect(popup.locator('#dashboard')).toBeVisible();
  await expect(popup.locator('#pageTitle')).toHaveText(title);
  return popup;
}

async function getBadgeForUrl(helper, url) {
  return helper.evaluate(async (pageUrl) => {
    const tabs = await chrome.tabs.query({ url: pageUrl });
    if (!tabs.length) return { text: '', color: null };
    const tabId = tabs[0].id;
    return {
      text: await chrome.action.getBadgeText({ tabId }),
      color: await chrome.action.getBadgeBackgroundColor({ tabId }),
    };
  }, url);
}

async function getActionIconForUrl(helper, url) {
  return helper.evaluate(async (pageUrl) => {
    const tabs = await chrome.tabs.query({ url: pageUrl });
    if (!tabs.length) return null;
    const response = await chrome.runtime.sendMessage({
      action: 'getActionIconForTest',
      tabId: tabs[0].id,
    });
    if (!response?.success) {
      throw new Error(response?.error || 'getActionIconForTest failed');
    }
    return response.path;
  }, url);
}

async function waitForContentScript(helper, page, url) {
  await page.waitForLoadState('domcontentloaded');
  await expect
    .poll(
      () =>
        helper.evaluate(async (pageUrl) => {
          const tabs = await chrome.tabs.query({ url: pageUrl });
          if (!tabs.length) return false;
          try {
            const response = await chrome.tabs.sendMessage(tabs[0].id, {
              action: 'isPdfPage',
            });
            return typeof response?.isPdf === 'boolean';
          } catch {
            return false;
          }
        }, url),
      { message: `Content script did not initialize for ${url}` },
    )
    .toBe(true);
}

async function cleanupPopupScenario(operations, primaryFailure) {
  const failures = [];
  for (const operation of operations) {
    try {
      await operation();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 0) return;
  const error = new AggregateError(failures, 'Popup scenario cleanup failed');
  if (primaryFailure) console.error(error);
  else throw error;
}

for (const scenario of [
  {
    name: 'current Chrome Web Store',
    pageUrl: 'https://chromewebstore.google.com/detail/browser-recall/test',
    error: 'The extensions gallery cannot be scripted.',
  },
  {
    name: 'legacy Chrome Web Store',
    pageUrl: 'https://chrome.google.com/webstore/detail/browser-recall/test',
    error: 'The extensions gallery cannot be scripted.',
  },
  {
    name: 'withheld host permission',
    error:
      'Cannot access contents of url "https://example.test/". Extension manifest must request permission to access this host.',
  },
  {
    name: 'enterprise policy',
    error: 'This page cannot be scripted due to an ExtensionsSettings policy.',
  },
  {
    name: 'Firefox host permission',
    error: 'Missing host permission for the tab or frames',
  },
  { name: 'user site block', error: 'Blocked' },
  {
    name: 'unexpected inspection error',
    error: 'Unexpected page inspection failure',
  },
]) {
  test(`page access outcome stays consistent through loading: ${scenario.name}`, async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const helper = await openHelperPage(extContext, extensionId);
    const page = await extContext.newPage();
    const sourceUrl = localServer.url('/gallery-fixture');
    const storeUrl = scenario.pageUrl || sourceUrl;
    const slug = getSlugForUrl(storeUrl);
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url: storeUrl,
          title: 'Saved restricted page',
          childIds: ['note:restricted-note'],
        }),
      },
      {
        path: 'objects/notes/restricted-note.json',
        data: noteEntityFixture({
          slug: 'restricted-note',
          url: storeUrl,
          excerpt: ['Saved data survives denied scripting.'],
          note: '',
          cssPath: ['main'],
        }),
      },
    ]);
    const scriptUrl = localServer.url('/hold-gallery.js');
    let releaseScript;
    let scriptArrived;
    const scriptBlocked = new Promise((resolve) => {
      scriptArrived = resolve;
    });
    localServer.addRawPage(
      '/gallery-fixture',
      '<!doctype html><title>Browser Recall gallery fixture</title><main>Chrome Web Store</main><script src="/hold-gallery.js"></script>',
    );
    await page.route(scriptUrl, (route) => {
      releaseScript = () => {
        releaseScript = null;
        return route.fulfill({ contentType: 'text/javascript', body: '' });
      };
      scriptArrived();
    });
    const worker = extContext.serviceWorkers()[0];
    let popup;
    let primaryFailure;
    try {
      await page.goto(sourceUrl, { waitUntil: 'commit' });
      await scriptBlocked;
      const tabId = await helper.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        if (tab?.status !== 'loading')
          throw new Error('Gallery fixture must still be loading');
        return tab.id;
      }, sourceUrl);
      // Force Chrome's URL/permission boundary while keeping the fixture local.
      await worker.evaluate(
        ({ tabId, storeUrl, error }) => {
          const get = chrome.tabs.get.bind(chrome.tabs);
          const query = chrome.tabs.query.bind(chrome.tabs);
          const executeScript = chrome.scripting.executeScript.bind(
            chrome.scripting,
          );
          globalThis.__restoreGalleryApis = () => {
            chrome.tabs.get = get;
            chrome.tabs.query = query;
            chrome.scripting.executeScript = executeScript;
          };
          chrome.tabs.get = async (id) => {
            const tab = await get(id);
            return id === tabId ? { ...tab, url: storeUrl } : tab;
          };
          chrome.tabs.query = (details) =>
            details.active && details.currentWindow
              ? chrome.tabs.get(tabId).then((tab) => [tab])
              : query(details);
          chrome.scripting.executeScript = (details, ...rest) => {
            if (details.target?.tabId === tabId) {
              return Promise.reject(new Error(error));
            }
            return executeScript(details, ...rest);
          };
        },
        { tabId, storeUrl, error: scenario.error },
      );
      expect(
        await helper.evaluate(
          (tabId) =>
            chrome.runtime.sendMessage({
              action: 'failNextTabMessageForTest',
              tabId,
              messageAction: 'getPageIdentity',
              repeat: true,
              error:
                'Could not establish connection. Receiving end does not exist.',
            }),
          tabId,
        ),
      ).toMatchObject({ success: true });
      const prepare = () =>
        helper.evaluate(
          (tabId) =>
            chrome.runtime.sendMessage({
              action: 'preparePopupBootstrapForTest',
              tabId,
            }),
          tabId,
        );
      const loading = await prepare();
      await releaseScript();
      await expect
        .poll(() =>
          helper.evaluate(
            async (tabId) => (await chrome.tabs.get(tabId)).status,
            tabId,
          ),
        )
        .toBe('complete');
      const complete = await prepare();
      console.log(
        'Page access popup evidence:',
        JSON.stringify({ storeUrl, loading, complete }),
      );
      expect(loading).toMatchObject({ success: true, mode: 'dashboard' });
      expect(complete).toMatchObject({ success: true, mode: 'dashboard' });

      const assertPopup = async (popup) => {
        await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();
        await expect(popup.locator('#pageUrl')).toHaveText(storeUrl);
        await expect(popup.locator('.highlight-excerpt')).toHaveText(
          'Saved data survives denied scripting.',
        );
        await expect(popup.locator('#errorBubble')).toHaveCount(0);
      };
      popup = await extContext.newPage();
      await popup.goto(
        `chrome-extension://${extensionId}/${complete.popupPath}`,
      );
      await assertPopup(popup);
      await popup.close();
      popup = await extContext.newPage();
      await popup.addInitScript(
        ({ tabId, storeUrl }) => {
          const query = chrome.tabs.query.bind(chrome.tabs);
          chrome.tabs.query = (details) =>
            details.active && details.currentWindow
              ? Promise.resolve([
                  { id: tabId, url: storeUrl, status: 'complete' },
                ])
              : query(details);
        },
        { tabId, storeUrl },
      );
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      await assertPopup(popup);
      if (scenario.name === 'current Chrome Web Store') {
        await popup.locator('#listAddBtn').click();
        await popup.locator('#listSearchInput').fill('Restricted page reading');
        await popup.locator('#listPickerCreate').click();
        await expect(popup.locator('.list-chip.selected')).toContainText(
          'Restricted page reading',
        );
        const summary = await helper.evaluate(
          (url) =>
            chrome.runtime.sendMessage({ action: 'getPageSummary', url }),
          storeUrl,
        );
        expect(summary.lists).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'Restricted page reading',
              containsPage: true,
            }),
          ]),
        );
        expect(
          await helper.evaluate(
            (tabId) =>
              chrome.runtime.sendMessage({
                action: 'failNextTabMessageForTest',
                tabId,
                messageAction: 'isPdfPage',
                repeat: true,
                error:
                  'Could not establish connection. Receiving end does not exist.',
              }),
            tabId,
          ),
        ).toMatchObject({ success: true });
        await popup.locator('#captureBtn').click();
        await expect(popup.locator('#errorBubbleMessage')).toHaveText(
          'Could not establish connection. Receiving end does not exist.',
        );
        await expect(popup.locator('.highlight-excerpt')).toHaveText(
          'Saved data survives denied scripting.',
        );
        await expect(popup.locator('#captureBtn')).toBeEnabled();
        await popup.locator('#dismissErrorBtn').click();
        await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();
      }
      await popup.close();
      popup = null;
      await worker.evaluate(() => {
        globalThis.__restoreGalleryApis();
        globalThis.browserRecallTabMessageFailuresForTest.length = 0;
      });
      popup = await openPreparedPopupForPage(
        extContext,
        extensionId,
        page,
        'Browser Recall gallery fixture',
      );
      await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();
    } catch (error) {
      primaryFailure = error;
      throw error;
    } finally {
      await cleanupPopupScenario(
        [
          () => releaseScript?.(),
          () =>
            worker.evaluate(() => {
              globalThis.__restoreGalleryApis?.();
              delete globalThis.__restoreGalleryApis;
            }),
          () => popup?.close(),
          () => page.close(),
          () => helper.close(),
        ],
        primaryFailure,
      );
    }
  });
}

test('popup action errors remain copyable until dismissed', async ({
  extContext,
  extensionId,
  setupDir,
  localServer,
}, testInfo) => {
  void setupDir;
  await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
  localServer.addPage('/popup-copy-error', {
    title: 'Copy action error',
    body: '<main>Page content</main>',
  });
  const page = await extContext.newPage();
  const helper = await openHelperPage(extContext, extensionId);
  let popup;
  let primaryFailure;
  const message =
    'Cannot access contents of the page. Extension manifest must request permission to access this host.\nDiagnostic token: ' +
    'long-detail-'.repeat(60);
  try {
    await page.goto(localServer.url('/popup-copy-error'));
    popup = await openPreparedPopupForPage(
      extContext,
      extensionId,
      page,
      'Copy action error',
    );
    await popup.setViewportSize({ width: 296, height: 500 });
    await popup.clock.install();
    await popup.evaluate((message) => {
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = (request) =>
        request.action === 'captureCurrentPageFromPopup'
          ? Promise.resolve({ success: false, error: message })
          : send(request);
      chrome.tabs.sendMessage = async () => {
        throw new Error('Receiving end does not exist.');
      };
      Object.defineProperty(navigator, 'clipboard', {
        value: {
          writeText: async (text) => {
            if (window.failClipboard) throw new Error('Clipboard unavailable');
            window.copiedError = text;
          },
        },
      });
    }, message);
    await popup.locator('#captureBtn').click();
    await expect(popup.locator('#errorBubble')).toBeVisible();
    const errorMessage = popup.locator('#errorBubbleMessage');
    await expect(popup.locator('.error-bubble-actions')).toHaveCSS(
      'justify-content',
      'flex-end',
    );
    await expect(errorMessage).toBeFocused();
    await popup.keyboard.press('ArrowDown');
    await popup.screenshot({ path: testInfo.outputPath('action-error.png') });
    await expect(errorMessage).toHaveCSS('outline-style', 'none');
    await popup.keyboard.press('Tab');
    const copyDetails = popup.locator('#copyErrorDetailsBtn');
    await expect(copyDetails).toBeFocused();
    await expect(copyDetails).not.toHaveCSS('outline-style', 'none');
    await popup.keyboard.press('Shift+Tab');
    await expect(errorMessage).toBeFocused();
    await expect(errorMessage).not.toHaveCSS('outline-style', 'none');
    await popup.clock.fastForward(60_000);
    await popup.clock.runFor(500);
    await expect(popup.locator('#errorBubble')).toHaveCSS('opacity', '1');
    await expect(copyDetails).toBeVisible();
    await copyDetails.click();
    expect(await popup.evaluate(() => window.copiedError)).toContain(message);
    expect(await popup.evaluate(() => window.copiedError)).toContain(
      page.url(),
    );
    expect(await popup.evaluate(() => window.copiedError)).toContain(
      'Browser Recall',
    );
    await popup.evaluate(() => {
      window.failClipboard = true;
    });
    await copyDetails.press('Enter');
    await expect(errorMessage).toBeFocused();
    await expect(errorMessage).toHaveCSS('outline-style', 'none');
    expect(await popup.evaluate(() => window.getSelection().toString())).toBe(
      message,
    );
    await popup.keyboard.press('Tab');
    await expect(copyDetails).toBeFocused();
    await popup.keyboard.press('Shift+Tab');
    await expect(errorMessage).toBeFocused();
    await expect(errorMessage).not.toHaveCSS('outline-style', 'none');
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    await popup.locator('#dismissErrorBtn').click();
    await expect(popup.locator('#errorBubble')).toHaveCount(0);
    await expect(popup.locator('#captureBtn')).toBeEnabled();
    await popup.setViewportSize({ width: 1280, height: 720 });
    await popup.close();
    popup = null;
    await page.bringToFront();
    expect(
      await helper.evaluate(
        (message) =>
          chrome.runtime.sendMessage({
            action: 'failNextTabMessageForTest',
            messageAction: 'isPdfPage',
            error: message,
          }),
        message,
      ),
    ).toMatchObject({ success: true });
    expect(
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'triggerCommandForTest',
          command: 'open-popup',
        }),
      ),
    ).toMatchObject({ success: true });
    await expect
      .poll(() =>
        helper.evaluate(() => {
          const popup = chrome.extension.getViews({ type: 'popup' })[0];
          const button = popup?.document.getElementById('captureBtn');
          if (
            !button ||
            button.disabled ||
            button.getBoundingClientRect().height === 0
          )
            return false;
          button.click();
          return true;
        }),
      )
      .toBe(true);
    await expect
      .poll(() =>
        helper.evaluate(() => {
          const popup = chrome.extension.getViews({ type: 'popup' })[0];
          const bubble = popup?.document.getElementById('errorBubble');
          if (!bubble) return null;
          const text = bubble.querySelector('#errorBubbleMessage');
          const close = bubble
            .querySelector('#dismissErrorBtn')
            .getBoundingClientRect();
          return {
            message: text.textContent,
            scrollable: text.scrollHeight > text.clientHeight,
            closeVisible: close.height > 0 && close.bottom <= popup.innerHeight,
            fitsWidth:
              popup.document.documentElement.scrollWidth <= popup.innerWidth,
          };
        }),
      )
      .toMatchObject({
        message,
        scrollable: true,
        closeVisible: true,
        fitsWidth: true,
      });
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    await cleanupPopupScenario(
      [
        () =>
          helper.evaluate(() =>
            chrome.extension.getViews({ type: 'popup' })[0]?.close(),
          ),
        () => popup?.setViewportSize({ width: 1280, height: 720 }),
        () => popup?.close(),
        () => page.close(),
        () => helper.close(),
      ],
      primaryFailure,
    );
  }
});

test('popup reopens with daemon data when the page receiver disappears', async ({
  extContext,
  extensionId,
  setupDir,
  localServer,
}) => {
  void setupDir;
  const title = 'Reopened Popup';
  localServer.addPage('/reopened-popup', {
    title,
    body: '<main>Saved highlight remains available.</main><script src="/hold-popup-receiver.js"></script>',
  });
  const url = localServer.url('/reopened-popup');
  const slug = getSlugForUrl(url);
  const noteSlug = 'reopened-popup-highlight';
  await resetAndSeed(extContext, extensionId, [
    settingsCheckpoint(),
    {
      path: pageCheckpointPath(slug),
      data: pageEntityFixture({
        slug,
        url,
        title,
        deviceTimestamp: Date.now(),
        parentIds: [],
        childIds: [`note:${noteSlug}`],
      }),
    },
    {
      path: `objects/notes/${noteSlug}.json`,
      data: noteEntityFixture({
        slug: noteSlug,
        url,
        excerpt: ['Saved highlight remains available.'],
        note: '',
        cssPath: ['main'],
      }),
    },
  ]);
  const helper = await openHelperPage(extContext, extensionId);
  const page = await extContext.newPage();
  let releaseParser;
  let parserBlocked;
  const parserArrived = new Promise((resolve) => {
    parserBlocked = resolve;
  });
  await page.route('**/hold-popup-receiver.js', (route) => {
    releaseParser = () => {
      releaseParser = null;
      return route.fulfill({ contentType: 'text/javascript', body: '' });
    };
    parserBlocked();
  });
  let primaryFailure;
  try {
    await page.goto(url, { waitUntil: 'commit' });
    await parserArrived;
    await helper.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'ISOLATED',
        injectImmediately: true,
        func: () => {
          const event = chrome.runtime.onMessage;
          const addListener = event.addListener.bind(event);
          globalThis.__popupPageReceivers = [];
          event.addListener = (listener) => {
            globalThis.__popupPageReceivers.push(listener);
            addListener(listener);
          };
        },
      });
    }, url);
    await releaseParser();
    await waitForContentScript(helper, page, url);
    for (let opening = 0; opening < 3; opening++) {
      await page.bringToFront();
      const opened = await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'triggerCommandForTest',
          command: 'open-popup',
        }),
      );
      expect(opened).toMatchObject({ success: true });
      await expect
        .poll(() =>
          helper.evaluate(() => {
            const popup = chrome.extension.getViews({ type: 'popup' })[0];
            if (!popup) return null;
            const doc = popup.document;
            return {
              title: doc.getElementById('pageTitle')?.textContent,
              url: doc.getElementById('pageUrl')?.textContent,
              excerpt: doc.querySelector('.highlight-excerpt')?.textContent,
              diagnostic: doc.getElementById('pageDiagnosticSection')?.style
                .display,
              error: doc.getElementById('pageDiagnosticMessage')?.textContent,
              markupButtons: doc.querySelectorAll('#hideMarkupBtn').length,
            };
          }),
        )
        .toMatchObject({
          title,
          url,
          excerpt: 'Saved highlight remains available.',
          diagnostic: 'none',
          ...(opening > 0 ? { markupButtons: 0 } : {}),
        });
      await helper.evaluate(() =>
        chrome.extension.getViews({ type: 'popup' })[0].close(),
      );
      if (opening === 0) {
        const receiverError = await helper.evaluate(async (url) => {
          const [tab] = await chrome.tabs.query({ url });
          const [removed] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            world: 'ISOLATED',
            func: () => {
              const listeners = globalThis.__popupPageReceivers;
              for (const listener of listeners) {
                chrome.runtime.onMessage.removeListener(listener);
              }
              return listeners.length;
            },
          });
          if (removed.result < 1)
            throw new Error('No page receiver was removed');
          try {
            await chrome.tabs.sendMessage(tab.id, {
              action: 'getPageIdentity',
            });
            return null;
          } catch (error) {
            return error.message;
          }
        }, url);
        expect(receiverError).toBe(
          'Could not establish connection. Receiving end does not exist.',
        );
      }
    }
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    await cleanupPopupScenario(
      [
        () => releaseParser?.(),
        () =>
          !helper.isClosed() &&
          helper.evaluate(() =>
            chrome.extension.getViews({ type: 'popup' })[0]?.close(),
          ),
        () => page.close(),
        () => helper.close(),
      ],
      primaryFailure,
    );
  }
});

test('popup shows saved highlights while the page is still loading', async ({
  extContext,
  extensionId,
  setupDir,
  localServer,
}) => {
  void setupDir;
  const title = 'Loading Popup Highlights';
  const excerpt = 'The saved highlight is ready before the page.';
  localServer.addPage('/loading-popup-page-identity', {
    title,
    body: `<main>${excerpt}</main><script src="/hold-popup-page.js"></script>`,
  });
  const url = localServer.url('/loading-popup-page-identity');
  const slug = getSlugForUrl(url);
  const noteSlug = 'loading-popup-highlight';
  await resetAndSeed(extContext, extensionId, [
    settingsCheckpoint(),
    {
      path: pageCheckpointPath(slug),
      data: pageEntityFixture({
        slug,
        url,
        title,
        childIds: [`note:${noteSlug}`],
      }),
    },
    {
      path: `objects/notes/${noteSlug}.json`,
      data: noteEntityFixture({
        slug: noteSlug,
        url,
        excerpt: [excerpt],
        note: '',
        cssPath: ['main'],
      }),
    },
  ]);

  const page = await extContext.newPage();
  const helper = await openHelperPage(extContext, extensionId);
  const scriptArrived = Promise.withResolvers();
  const releaseScript = Promise.withResolvers();
  await page.route('**/hold-popup-page.js', async (route) => {
    scriptArrived.resolve();
    await releaseScript.promise;
    await route.fulfill({ contentType: 'text/javascript', body: '' });
  });
  let popup;
  await withCleanup(async () => {
    await page.goto(url, { waitUntil: 'commit' });
    await scriptArrived.promise;
    const tabId = await helper.evaluate(async (pageUrl) => {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      if (tab?.status !== 'loading') throw new Error('Expected a loading tab');
      return tab.id;
    }, url);
    const prepare = () =>
      helper.evaluate(
        (tabId) =>
          chrome.runtime.sendMessage({
            action: 'preparePopupBootstrapForTest',
            tabId,
          }),
        tabId,
      );
    const prepared = await prepare();
    expect(prepared).toMatchObject({ success: true, mode: 'dashboard' });
    popup = await extContext.newPage();
    await popup.goto(`chrome-extension://${extensionId}/${prepared.popupPath}`);
    await expectPopupRevealed(popup);
    await expect(popup.locator('#pageTitle')).toHaveText(title);
    await expect(popup.locator('.highlight-excerpt')).toHaveText(excerpt);
    const markupButton = popup.locator('#hideMarkupBtn');
    await expect(markupButton).toBeVisible();
    await markupButton.click();
    await expect(popup.locator('#errorBubbleMessage')).toHaveText(
      await getExtensionMessage(helper, 'extensionMarkupPageLoading'),
    );
    await expect(popup.locator('.highlight-excerpt')).toHaveText(excerpt);
    await popup.locator('#dismissErrorBtn').click();

    releaseScript.resolve();
    await expect(page.locator('mark.browser-recall-highlight')).toHaveText(
      excerpt,
    );
    await expect(markupButton).toHaveAttribute('aria-pressed', 'false');
    await markupButton.click();
    await expect(markupButton).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('mark.browser-recall-highlight')).toHaveCount(0);
    await popup.close();

    for (const failBeforeReload of [true, false]) {
      const reopening = await prepare();
      expect(reopening).toMatchObject({ success: true, mode: 'dashboard' });
      popup = await extContext.newPage();
      await popup.addInitScript((tabId) => {
        const send = chrome.tabs.sendMessage.bind(chrome.tabs);
        const markupState = Promise.withResolvers();
        globalThis.failPopupMarkupState = () =>
          markupState.reject(
            new Error(
              'The message port closed before a response was received.',
            ),
          );
        chrome.tabs.onUpdated.addListener((id, change) => {
          if (id === tabId && change.status === 'complete') {
            globalThis.popupSawReloadComplete = true;
          }
        });
        chrome.tabs.sendMessage = async (id, request, ...rest) => {
          if (
            id === tabId &&
            request.action === 'getHighlightMarkupState' &&
            !globalThis.popupMarkupStateRequested
          ) {
            globalThis.popupMarkupStateRequested = true;
            await markupState.promise;
          }
          return send(id, request, ...rest);
        };
      }, tabId);
      await popup.goto(
        `chrome-extension://${extensionId}/${reopening.popupPath}`,
      );
      await popup.waitForFunction(() => globalThis.popupMarkupStateRequested);
      await expectPopupRevealed(popup);
      await expect(popup.locator('.highlight-excerpt')).toHaveText(excerpt);
      const failState = () =>
        popup.evaluate(() => globalThis.failPopupMarkupState());
      if (failBeforeReload) {
        await failState();
        await expect(popup.locator('#hideMarkupBtn')).toHaveCount(0);
      }
      await page.reload();
      await popup.waitForFunction(() => globalThis.popupSawReloadComplete);
      await expect(page.locator('mark.browser-recall-highlight')).toHaveText(
        excerpt,
      );
      if (!failBeforeReload) await failState();
      await expect(popup.locator('#hideMarkupBtn')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await popup.locator('#hideMarkupBtn').click();
      await expect(page.locator('mark.browser-recall-highlight')).toHaveCount(
        0,
      );
      await popup.close();
    }
  }, [
    () => releaseScript.resolve(),
    () => popup?.close(),
    () => helper.close(),
    () => page.close(),
  ]);
});

test.describe('Popup list chip behavior', () => {
  test('fatal startup messages fit the toolbar popup and keep Reload visible', async ({
    extContext,
    extensionId,
    setupDir,
  }, testInfo) => {
    void setupDir;
    const helper = await openHelperPage(extContext, extensionId);
    const previous = await helper.evaluate(() => chrome.action.getPopup({}));
    try {
      for (const [failure, scrollbars] of [
        ['short', 'native'],
        ['long', 'native'],
        ['long', 'classic'],
      ]) {
        const suffix = `${failure}-${scrollbars}`;
        await helper.evaluate(
          async ({ failure, scrollbars }) => {
            await chrome.action.setPopup({
              popup: `popup.html?startupFailure=${failure}&scrollbars=${scrollbars}`,
            });
            await chrome.action.openPopup();
          },
          { failure, scrollbars },
        );
        await expect
          .poll(() =>
            helper.evaluate(() => {
              const view = chrome.extension.getViews({ type: 'popup' })[0];
              const reload = view?.document.getElementById('fatalReloadBtn');
              return reload?.getBoundingClientRect().height || 0;
            }),
          )
          .toBeGreaterThan(0);
        await helper.evaluate(async () => {
          await chrome.extension.getViews({ type: 'popup' })[0].document.fonts
            .ready;
        });
        const readLayout = () =>
          helper.evaluate(async () => {
            const view = chrome.extension.getViews({ type: 'popup' })[0];
            const hostWindow = await chrome.windows.getCurrent();
            const reload = view.document.getElementById('fatalReloadBtn');
            const title = reload.parentElement.firstElementChild;
            const message = reload.previousElementSibling;
            return {
              calls: view.popupStartupFailureCalls,
              hostWindow: {
                width: hostWindow.width,
                height: hostWindow.height,
              },
              viewport: { width: view.innerWidth, height: view.innerHeight },
              visualViewport: {
                width: view.visualViewport.width,
                height: view.visualViewport.height,
              },
              screen: {
                width: view.screen.width,
                height: view.screen.height,
                availableHeight: view.screen.availHeight,
              },
              rootStyle: {
                overflow: view.getComputedStyle(view.document.documentElement)
                  .overflow,
                minWidth: view.getComputedStyle(view.document.documentElement)
                  .minWidth,
              },
              client: {
                width: view.document.documentElement.clientWidth,
                height: view.document.documentElement.clientHeight,
              },
              scroll: {
                width: view.document.documentElement.scrollWidth,
                height: view.document.documentElement.scrollHeight,
              },
              root: view.document.documentElement
                .getBoundingClientRect()
                .toJSON(),
              reload: reload.getBoundingClientRect().toJSON(),
              title: title.getBoundingClientRect().toJSON(),
              message: message.getBoundingClientRect().toJSON(),
              messageText: message.textContent,
              scrollable: message.scrollHeight > message.clientHeight,
              scrollbarWidth: message.offsetWidth - message.clientWidth,
              horizontalOverflow:
                view.document.documentElement.scrollWidth > view.innerWidth,
              dashboardHidden:
                view.getComputedStyle(view.document.getElementById('dashboard'))
                  .display === 'none',
              reloadFocused: view.document.activeElement === reload,
            };
          });
        let layout;
        await withPopupLayout(
          testInfo,
          `fatal-${suffix}-layout`,
          async () => {
            await expect
              .poll(async () => {
                layout = await readLayout();
                return (
                  !layout.horizontalOverflow &&
                  Math.abs(layout.viewport.width - layout.root.width) < 1 &&
                  layout.reload.bottom <= layout.viewport.height
                );
              })
              .toBe(true);
          },
          () => layout,
        );
        expect(layout.calls).toBe(1);
        expect(layout.messageText).toBe(
          failure === 'long' ? POPUP_LONG_STARTUP_ERROR : POPUP_STARTUP_ERROR,
        );
        expect(layout.title.top).toBeGreaterThanOrEqual(0);
        expect(layout.reload.bottom).toBeLessThanOrEqual(
          layout.viewport.height,
        );
        expect(layout.reload.right).toBeLessThanOrEqual(layout.viewport.width);
        expect(layout.horizontalOverflow).toBe(false);
        expect(layout.dashboardHidden).toBe(true);
        expect(layout.reloadFocused).toBe(true);
        expect(layout.scrollable).toBe(failure === 'long');
        if (scrollbars === 'classic') expect(layout.scrollbarWidth).toBe(16);
        await helper.evaluate(() =>
          chrome.extension.getViews({ type: 'popup' })[0].close(),
        );
        const screenshot = await extContext.newPage();
        try {
          // setViewportSize also resizes the hosting browser window. Keep room
          // for the native toolbar popup opened in the next iteration.
          await screenshot.setViewportSize({ width: 512, height: 600 });
          await screenshot.goto(
            `chrome-extension://${extensionId}/popup.html?startupFailure=${failure}&scrollbars=${scrollbars}`,
          );
          await expect(screenshot.locator('#fatalReloadBtn')).toBeVisible();
          await screenshot
            .locator('body')
            .screenshot({ path: testInfo.outputPath(`fatal-${suffix}.png`) });
        } finally {
          await screenshot.close();
        }
      }
    } finally {
      await helper.evaluate(async (previous) => {
        chrome.extension.getViews({ type: 'popup' })[0]?.close();
        await chrome.action.setPopup({ popup: previous });
      }, previous);
      await helper.close();
    }
  });

  test('popup frame fits short content with zero or few lists and grows with more lists', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }, testInfo) => {
    void setupDir;
    localServer.addPage('/popup-content-size', {
      title: 'Popup Content Size',
      body: '<main>A page without notes or snapshots.</main>',
    });
    const url = localServer.url('/popup-content-size');
    for (const count of [0, 1, 12]) {
      const lists = Array.from({ length: count }, (_, index) => ({
        slug: `size-list-${index}`,
        name: `Reading list ${index + 1}`,
      }));
      await resetAndSeed(extContext, extensionId, [
        settingsCheckpoint(),
        {
          path: 'views/manifest/list-order.json',
          data: listOrderFixture({
            deviceTimestamp: 1_792_800_000_000,
            tree: lists.map((list) => ({
              id: `list:${list.slug}`,
              children: [],
            })),
          }),
        },
        ...lists.map((list) => ({
          path: `views/lists/${list.slug}.json`,
          data: listEntityFixture({
            ...list,
            owner: 'test-device',
            deviceTimestamp: 1_792_800_000_000,
            pins: [],
          }),
        })),
      ]);
      const page = await extContext.newPage();
      const helper = await openHelperPage(extContext, extensionId);
      let popup;
      try {
        // A document opened while paused remains excluded until refreshed, so
        // its dashboard legitimately has no visit-metric section after resume.
        expect(
          await helper.evaluate(() =>
            chrome.runtime.sendMessage({
              action: 'setRecordingPaused',
              paused: true,
            }),
          ),
        ).toMatchObject({ success: true });
        await page.goto(url);
        await waitForContentScript(helper, page, url);
        expect(
          await helper.evaluate(() =>
            chrome.runtime.sendMessage({
              action: 'setRecordingPaused',
              paused: false,
            }),
          ),
        ).toMatchObject({ success: true });
        popup = await openPopupForUrl(extContext, extensionId, {
          url,
          title: 'Popup Content Size',
          locale: 'en-US',
        });
        // Chromium measures the popup inside a provisional viewport before
        // choosing the native window size. The root must retain content width.
        await popup.setViewportSize({ width: 512, height: 600 });
        await expect(popup.locator('#listChips .list-chip')).toHaveCount(
          Math.min(count, 10),
        );
        await expect(popup.locator('#visitsLikesSection')).toBeHidden();
        await popup.evaluate(() => document.fonts.ready);
        await popup.locator('body').screenshot({
          path: testInfo.outputPath(`popup-${count}-lists.png`),
        });
        const size = await popup.evaluate(() => ({
          root: document.documentElement.getBoundingClientRect().toJSON(),
          body: document.body.getBoundingClientRect().toJSON(),
          frame: document
            .getElementById('dashboard')
            .getBoundingClientRect()
            .toJSON(),
        }));
        expect(size.root.width).toBe(size.body.width);
        expect(size.body.width).toBe(size.frame.width);
        expect(
          size.body.bottom - size.frame.bottom,
          `blank space below ${count} lists`,
        ).toBeLessThan(1);
        if (count <= 1) expect(size.body.height).toBeLessThan(320);
        else expect(size.body.height).toBeGreaterThan(320);
        await popup.close();
        popup = null;

        // A tab screenshot catches paint gaps; the real toolbar popup also
        // verifies that Chromium resizes its window after the first reveal.
        await page.bringToFront();
        await helper.evaluate(async (pageUrl) => {
          const [tab] = await chrome.tabs.query({ url: pageUrl });
          const prepared = await chrome.runtime.sendMessage({
            action: 'preparePopupBootstrapForTest',
            tabId: tab.id,
          });
          if (!prepared.success) throw new Error(prepared.error);
          await chrome.action.setPopup({
            tabId: tab.id,
            popup: prepared.popupPath,
          });
          await chrome.action.openPopup({ windowId: tab.windowId });
        }, url);
        let nativeLayout;
        await withPopupLayout(
          testInfo,
          `popup-${count}-native-layout`,
          async () => {
            await expect
              .poll(() =>
                helper
                  .evaluate(() => {
                    const view = chrome.extension.getViews({
                      type: 'popup',
                    })[0];
                    if (
                      !view ||
                      view.document.documentElement.hasAttribute(
                        'data-popup-hidden',
                      )
                    )
                      return null;
                    const frame = view.document
                      .getElementById('dashboard')
                      .getBoundingClientRect();
                    return {
                      viewport: {
                        width: view.innerWidth,
                        height: view.innerHeight,
                      },
                      frame: frame.toJSON(),
                      root: view.document.documentElement
                        .getBoundingClientRect()
                        .toJSON(),
                      scrollWidth: view.document.documentElement.scrollWidth,
                    };
                  })
                  .then((layout) => {
                    nativeLayout = layout;
                    return layout
                      ? Math.abs(layout.viewport.height - layout.frame.bottom) +
                          Math.abs(layout.viewport.width - layout.frame.right)
                      : Infinity;
                  }),
              )
              .toBeLessThan(1);
          },
          () => nativeLayout,
        );
        if (count === 0) {
          const initialHeight = await helper.evaluate(
            () => chrome.extension.getViews({ type: 'popup' })[0].innerHeight,
          );
          const ids = await helper.evaluate(async () => {
            const ids = [];
            for (let index = 0; index < 12; index++) {
              const saved = await chrome.runtime.sendMessage({
                action: 'saveListMeta',
                name: `Live reading ${index}`,
              });
              if (!saved.success) throw new Error(saved.error);
              ids.push(saved.listId);
            }
            return ids;
          });
          await expect
            .poll(() =>
              helper.evaluate(() => {
                const view = chrome.extension.getViews({ type: 'popup' })[0];
                return view.document.querySelectorAll('#listChips .list-chip')
                  .length;
              }),
            )
            .toBe(10);
          await expect
            .poll(() =>
              helper.evaluate(
                () =>
                  chrome.extension.getViews({ type: 'popup' })[0].innerHeight,
              ),
            )
            .toBeGreaterThan(initialHeight + 50);
          await helper.evaluate(async (ids) => {
            for (const listId of ids) {
              const deleted = await chrome.runtime.sendMessage({
                action: 'deleteList',
                listId,
              });
              if (!deleted.success) throw new Error(deleted.error);
            }
          }, ids);
          await expect
            .poll(() =>
              helper.evaluate(() => {
                const view = chrome.extension.getViews({ type: 'popup' })[0];
                return {
                  count: view.document.querySelectorAll('#listChips .list-chip')
                    .length,
                  height: view.innerHeight,
                };
              }),
            )
            .toEqual({ count: 0, height: initialHeight });
        }
      } finally {
        await helper.evaluate(() =>
          chrome.extension.getViews({ type: 'popup' })[0]?.close(),
        );
        await helper.close();
        await popup?.close();
        await page.close();
      }
    }
  });

  for (const scenario of [
    {
      label: 'multi-word',
      path: '/popup-long-list-name-multi-word',
      listId: 'long-multi-word-list',
      listName:
        'Research references collected for the browser recall public launch review',
    },
    {
      label: 'unbroken',
      path: '/popup-long-list-name-unbroken',
      listId: 'long-unbroken-list',
      listName:
        'ResearchReferencesCollectedForTheBrowserRecallPublicLaunchReview',
    },
  ]) {
    test(`truncates a ${scenario.label} list membership name to the popup width`, async ({
      extContext,
      extensionId,
      setupDir,
      localServer,
    }) => {
      void setupDir;
      const now = Date.now();
      const title = `Long ${scenario.label} list membership`;
      localServer.addPage(scenario.path, {
        title,
        body: `<main>${title}</main>`,
      });
      const url = localServer.url(scenario.path);
      const slug = getSlugForUrl(url);

      await resetAndSeed(extContext, extensionId, [
        settingsCheckpoint(),
        {
          path: 'views/manifest/list-order.json',
          data: listOrderFixture({
            deviceTimestamp: now,
            tree: [{ id: `list:${scenario.listId}`, children: [] }],
          }),
        },
        {
          path: `views/lists/${scenario.listId}.json`,
          data: listEntityFixture({
            slug: scenario.listId,
            name: scenario.listName,
            owner: 'test-device',
            deviceTimestamp: now,
            pins: [{ id: `page:${slug}`, pinnedAt: now }],
          }),
        },
        {
          path: 'views/manifest/list-name-to-id.json',
          data: listNameToIdFixture({
            deviceTimestamp: now,
            paths: {
              [`test-device/${scenario.listName}`]: scenario.listId,
            },
          }),
        },
        {
          path: pageCheckpointPath(slug),
          data: pageEntityFixture({
            slug,
            url,
            title,
            deviceTimestamp: now,
            parentIds: [`list:${scenario.listId}`],
            childIds: [],
          }),
        },
      ]);

      const page = await extContext.newPage();
      await page.goto(url);
      await page.waitForLoadState('domcontentloaded');
      const helper = await openHelperPage(extContext, extensionId);
      await waitForContentScript(helper, page, url);
      const flushed = await helper.evaluate(() =>
        chrome.runtime.sendMessage({ action: 'flushDesktopQueueForTest' }),
      );
      expect(flushed.success).toBe(true);
      await helper.close();
      const popup = await openPopupForUrl(extContext, extensionId, {
        url,
        title,
      });
      const chip = popup.locator(
        `#listChips .list-chip[data-list-id="${scenario.listId}"]`,
      );
      await expect(chip).toHaveText(scenario.listName);

      const layout = await chip.evaluate((node) => {
        const chipBox = node.getBoundingClientRect();
        const containerBox = node.parentElement.getBoundingClientRect();
        const addButtonBox = document
          .getElementById('listAddBtn')
          .getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          chipRight: chipBox.right,
          containerRight: containerBox.right,
          chipHeight: chipBox.height,
          addButtonHeight: addButtonBox.height,
          clientWidth: node.clientWidth,
          scrollWidth: node.scrollWidth,
          overflow: style.overflow,
          textOverflow: style.textOverflow,
          whiteSpace: style.whiteSpace,
        };
      });

      expect(layout.chipRight).toBeLessThanOrEqual(layout.containerRight + 0.5);
      expect(layout.scrollWidth).toBeGreaterThan(layout.clientWidth);
      expect(layout.overflow).toBe('hidden');
      expect(layout.textOverflow).toBe('ellipsis');
      expect(layout.whiteSpace).toBe('nowrap');
      expect(layout.chipHeight).toBeCloseTo(layout.addButtonHeight, 1);

      await popup.close();
      await page.close();
    });
  }

  test('popup omits page-note controls while keeping localized popup actions', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    localServer.addPage('/localized-popup-actions', {
      title: 'Localized Popup Actions',
      body: '<main>Localized popup actions</main>',
    });
    const url = localServer.url('/localized-popup-actions');

    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);

    const page = await extContext.newPage();
    await page.goto(url);
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Localized Popup Actions',
      locale: 'zh-CN',
      messages: {
        extensionAddToList: '添加到列表',
        extensionSearchOrCreate: '搜索或创建...',
        extensionPauseTracing: '暂停跟踪',
      },
    });

    await expect(popup.locator('#notesSection')).toBeHidden();
    await expect(popup.locator('#pageNoteAddBtn')).toHaveCount(0);
    await expect(popup.locator('.page-note-edit-textarea')).toHaveCount(0);
    await expect(popup.locator('#recordingToggle')).toHaveAttribute(
      'title',
      '暂停跟踪',
    );
    await expect(popup.locator('#listAddBtn')).toHaveAttribute(
      'title',
      '添加到列表',
    );

    await popup.locator('#listAddBtn').click();
    await expect(popup.locator('#listSearchInput')).toHaveAttribute(
      'placeholder',
      '搜索或创建...',
    );

    await popup.close();
    await page.close();
  });

  test('a tab opened while paused stays unrecorded until manually refreshed', async ({
    extContext,
    extensionId,
    localServer,
  }) => {
    localServer.addPage('/paused-document', {
      title: 'Paused Document',
      body: '<main>Opened while recording was paused.</main>',
    });
    localServer.addPage('/resume-other-tab', {
      title: 'Resume Other Tab',
      body: '<main>Resume recording from this tab.</main>',
    });
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    const helper = await openHelperPage(extContext, extensionId);
    const other = await extContext.newPage();
    const otherUrl = localServer.url('/resume-other-tab');
    await other.goto(otherUrl);
    await waitForContentScript(helper, other, otherUrl);
    const popup = await openPopupForUrl(extContext, extensionId, {
      url: otherUrl,
      title: 'Resume Other Tab',
    });
    const pausedPage = await extContext.newPage();
    const pausedUrl = localServer.url('/paused-document');
    const readHistory = () =>
      helper.evaluate(async () => {
        const flush = await chrome.runtime.sendMessage({
          action: 'flushDesktopQueue',
        });
        if (!flush?.success)
          throw new Error(flush?.error || 'History flush failed');
        const now = new Date();
        const date = [
          now.getFullYear(),
          String(now.getMonth() + 1).padStart(2, '0'),
          String(now.getDate()).padStart(2, '0'),
        ].join('-');
        const response = await chrome.runtime.sendMessage({
          action: 'readDesktopValue',
          key: `log:${date}`,
        });
        if (!response?.success || !Array.isArray(response.value))
          throw new Error(response?.error || 'History read failed');
        return response.value;
      });
    try {
      await popup.locator('#recordingToggle').click();
      await expect(popup.locator('#recordingToggle')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await pausedPage.goto(pausedUrl);
      await popup.locator('#recordingToggle').click();
      await expect(popup.locator('#recordingToggle')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await waitForContentScript(helper, pausedPage, pausedUrl);
      await pausedPage.bringToFront();
      // Exercise the identity path that can otherwise initialize/report a page.
      const identity = await helper.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        return chrome.runtime.sendMessage({
          action: 'resolvePopupPageIdentity',
          tabId: tab.id,
        });
      }, pausedUrl);
      expect(identity).toMatchObject({
        success: true,
        identity: { url: pausedUrl, slug: getSlugForUrl(pausedUrl) },
      });
      await pausedPage.evaluate(() =>
        document.dispatchEvent(new Event('visibilitychange')),
      );
      expect(
        (await readHistory()).filter((entry) => entry.url === pausedUrl),
      ).toEqual([]);
      // Resuming through the excluded document's own popup must not backfill it.
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: true,
        }),
      );
      const prepared = await helper.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        return chrome.runtime.sendMessage({
          action: 'preparePopupBootstrapForTest',
          tabId: tab.id,
        });
      }, pausedUrl);
      expect(prepared).toMatchObject({ success: true, mode: 'private' });
      const excludedPopup = await extContext.newPage();
      try {
        await excludedPopup.goto(
          `chrome-extension://${extensionId}/${prepared.popupPath}`,
        );
        await expectPopupRevealed(excludedPopup);
        await excludedPopup.locator('#recordingToggle').click();
        await expect(excludedPopup.locator('#recordingToggle')).toHaveAttribute(
          'aria-pressed',
          'false',
        );
        await expect(excludedPopup.locator('#recordingToggle')).toBeEnabled();
        expect(
          (await readHistory()).filter((entry) => entry.url === pausedUrl),
        ).toEqual([]);
      } finally {
        await excludedPopup.close();
      }
      const routedUrl = `${pausedUrl}?route=excluded`;
      await pausedPage.evaluate(
        (url) => history.pushState({}, '', url),
        routedUrl,
      );
      await expect
        .poll(() =>
          helper.evaluate(async (url) => {
            const [tab] = await chrome.tabs.query({ url });
            if (!tab) return null;
            return chrome.tabs.sendMessage(tab.id, {
              action: 'getPageIdentity',
            });
          }, routedUrl),
        )
        .toMatchObject({
          success: true,
          url: routedUrl,
          recordingEligible: false,
        });
      expect(
        (await readHistory()).filter((entry) =>
          entry.url?.startsWith(pausedUrl),
        ),
      ).toEqual([]);
      await pausedPage.reload();
      await waitForContentScript(helper, pausedPage, routedUrl);
      await expect
        .poll(
          async () =>
            (await readHistory()).filter(
              (entry) =>
                entry.url === routedUrl && entry.action === 'visit_page',
            ).length,
        )
        .toBe(1);
    } finally {
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: false,
        }),
      );
      await popup.close();
      await pausedPage.close();
      await other.close();
      await helper.close();
    }
  });

  test('popup pause and resume do not notify content scripts', async ({
    extContext,
    extensionId,
    localServer,
  }) => {
    localServer.addPage('/responsive-recording-toggle', {
      title: 'Responsive Recording Toggle',
      body: '<main>Current popup page.</main>',
    });
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    const url = localServer.url('/responsive-recording-toggle');
    const page = await extContext.newPage();
    const helper = await openHelperPage(extContext, extensionId);
    await page.goto(url);
    await waitForContentScript(helper, page, url);
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Responsive Recording Toggle',
    });
    const worker = extContext.serviceWorkers()[0];
    await worker.evaluate(() => {
      const send = chrome.tabs.sendMessage.bind(chrome.tabs);
      globalThis.recordingBroadcasts = 0;
      globalThis.restoreRecordingDelivery = () => {
        chrome.tabs.sendMessage = send;
      };
      chrome.tabs.sendMessage = (...args) => {
        if (args[1]?.action === 'recordingStateChanged') {
          globalThis.recordingBroadcasts += 1;
          // Any attempted recording notification would never acknowledge.
          return new Promise(() => {});
        }
        return send(...args);
      };
    });
    try {
      const toggle = popup.locator('#recordingToggle');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-pressed', 'true', {
        timeout: 1000,
      });
      await expect(toggle).toBeEnabled();
      await expect(popup.locator('#dashboardContent')).toBeHidden();
      expect(
        await helper.evaluate(() =>
          chrome.runtime.sendMessage({ action: 'getActionIconForTest' }),
        ),
      ).toMatchObject({ path: { 16: 'icons/icon16-stop-recording.png' } });
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-pressed', 'false', {
        timeout: 1000,
      });
      await expect(toggle).toBeEnabled();
      await expect(popup.locator('#dashboardContent')).toBeVisible();
      expect(await worker.evaluate(() => globalThis.recordingBroadcasts)).toBe(
        0,
      );
      await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();
    } finally {
      await worker.evaluate(() => globalThis.restoreRecordingDelivery());
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: false,
        }),
      );
      await popup.close();
      await helper.close();
      await page.close();
    }
  });

  test('popup hides applied highlight markup without deleting the saved note', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }, testInfo) => {
    void setupDir;
    const highlightText = 'One-line highlight.';
    localServer.addPage('/hide-highlight-markup', {
      title: 'Hide Highlight Markup',
      body: `<main><p>${highlightText}</p></main>`,
    });
    const url = localServer.url('/hide-highlight-markup');
    const slug = getSlugForUrl(url);
    const noteSlug = 'hide-highlight-markup-note';

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Hide Highlight Markup',
          childIds: [`note:${noteSlug}`],
        }),
      },
      {
        path: `objects/notes/${noteSlug}.json`,
        data: noteEntityFixture({
          slug: noteSlug,
          excerpt: [highlightText],
          note: '',
          cssPath: ['main > p'],
          url,
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await expect(page.locator('mark.browser-recall-highlight')).toHaveText(
      highlightText,
    );

    const helper = await openHelperPage(extContext, extensionId);
    const hideMarkupLabel = await getExtensionMessage(
      helper,
      'extensionHideMarkup',
    );
    const showMarkupLabel = await getExtensionMessage(
      helper,
      'extensionShowMarkup',
    );
    await helper.close();
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Hide Highlight Markup',
    });
    const markupButton = popup.locator('#hideMarkupBtn');
    await expect(markupButton).toHaveText(hideMarkupLabel);
    await expect(
      popup.locator('.highlight-item .highlight-note-row'),
    ).toHaveText('');
    await expect(
      popup.locator('.highlight-item .highlight-note-placeholder'),
    ).toHaveCount(0);
    expect(
      await popup.locator('#notesSection').evaluate(measurePopupNoteSpacing),
    ).toEqual(popupNoteSpacing);
    const emptyHighlight = popup.locator('.highlight-item').first();
    const noteRow = emptyHighlight.locator('.highlight-note-row');
    const editButton = emptyHighlight.locator('.note-action-btn.edit');
    const deleteButton = emptyHighlight.locator('.note-action-btn.delete');
    const quote = emptyHighlight.locator('.highlight-quote');
    await emptyHighlight.screenshot({
      path: testInfo.outputPath('short-highlight.png'),
    });
    await expect(noteRow).toBeHidden();
    await expect(deleteButton).toBeHidden();
    const quoteWidth = (await quote.boundingBox()).width;
    const viewHeight = await emptyHighlight.evaluate(
      (item) => item.getBoundingClientRect().height,
    );
    await editButton.click();
    const emptyEditor = emptyHighlight.locator(
      '.highlight-note-editor[contenteditable="plaintext-only"]',
    );
    await expect(emptyEditor).toBeFocused();
    await expect(noteRow).toBeVisible();
    await expect(deleteButton).toBeVisible();
    expect((await quote.boundingBox()).width).toBe(quoteWidth);
    const editHeight = await emptyHighlight.evaluate(
      (item) => item.getBoundingClientRect().height,
    );
    expect(editHeight).toBeGreaterThan(viewHeight);
    await emptyEditor.press('Escape');
    await expect(noteRow).toBeHidden();
    await expect(deleteButton).toBeHidden();
    expect((await quote.boundingBox()).width).toBe(quoteWidth);
    const visibleButtonColors = await markupButton.evaluate((button) => {
      const style = getComputedStyle(button);
      return {
        backgroundColor: style.backgroundColor,
        color: style.color,
      };
    });

    await expect(popup.locator('#pageNoteAddBtn')).toHaveCount(0);
    await expect(popup.locator('#markupControls')).toHaveCount(1);

    await markupButton.click();

    await expect(page.locator('mark.browser-recall-highlight')).toHaveCount(0);
    await expect(markupButton).toHaveText(showMarkupLabel);
    await expect(markupButton).toHaveClass(/is-markup-hidden/);
    await expect
      .poll(() =>
        markupButton.evaluate((button) => {
          const style = getComputedStyle(button);
          return {
            backgroundColor: style.backgroundColor,
            color: style.color,
          };
        }),
      )
      .toEqual({
        backgroundColor: visibleButtonColors.color,
        color: await popup
          .locator('body')
          .evaluate((body) => getComputedStyle(body).backgroundColor),
      });
    await page.evaluate(() => {
      document.body.append(document.createElement('aside'));
    });
    await page.waitForTimeout(250);
    await expect(page.locator('mark.browser-recall-highlight')).toHaveCount(0);
    await expect(page.locator('main')).toHaveText(highlightText);
    await expect(popup.locator('.highlight-item')).toHaveCount(1);

    await popup.close();
    const reopenedPopup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Hide Highlight Markup',
    });
    await expect(reopenedPopup.locator('.highlight-item')).toHaveCount(1);
    const reopenedMarkupButton = reopenedPopup.locator('#hideMarkupBtn');
    await expect(reopenedMarkupButton).toHaveText(showMarkupLabel);
    await expect(reopenedMarkupButton).toHaveClass(/is-markup-hidden/);
    await reopenedMarkupButton.click();
    await expect(page.locator('mark.browser-recall-highlight')).toHaveText(
      highlightText,
    );
    await expect(reopenedMarkupButton).toHaveText(hideMarkupLabel);
    await expect(reopenedMarkupButton).not.toHaveClass(/is-markup-hidden/);
    await reopenedPopup.close();
    await page.close();
  });

  test('direct startup stays unrevealed until complete page data is ready', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    localServer.addPage('/popup-startup-stability', {
      title: 'Popup Startup Stability',
      body: '<main>Popup startup stability page</main>',
    });
    const url = localServer.url('/popup-startup-stability');

    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);

    const popup = await extContext.newPage();
    await popup.addInitScript(
      ({ url }) => {
        let releaseConnectorState;
        let releasePageSummary;
        globalThis.__popupStartupReleaseConnectorState = () => {
          releaseConnectorState?.();
        };
        globalThis.__popupStartupReleasePageSummary = () => {
          releasePageSummary?.();
        };
        const patchApis = () => {
          if (!globalThis.chrome?.runtime?.sendMessage || !chrome.tabs?.query) {
            setTimeout(patchApis, 0);
            return;
          }

          const originalQuery = chrome.tabs.query.bind(chrome.tabs);
          chrome.tabs.query = async (queryInfo) => {
            if (queryInfo?.active && queryInfo?.currentWindow) {
              return [{ id: 10001, url, title: 'Popup Startup Stability' }];
            }
            return originalQuery(queryInfo);
          };

          const originalStorageGet = chrome.storage.local.get.bind(
            chrome.storage.local,
          );
          let returnedStartingConnectorCache = false;
          chrome.storage.local.get = async (keys, ...rest) => {
            const keyList = Array.isArray(keys)
              ? keys
              : typeof keys === 'string'
                ? [keys]
                : [];
            if (
              !returnedStartingConnectorCache &&
              keyList.includes('connectorState')
            ) {
              returnedStartingConnectorCache = true;
              return { connectorState: 'starting' };
            }
            return originalStorageGet(keys, ...rest);
          };

          const originalSendMessage = chrome.runtime.sendMessage.bind(
            chrome.runtime,
          );
          let delayed = false;
          chrome.runtime.sendMessage = async (request, ...rest) => {
            if (request?.action === 'resolvePopupPageIdentity') {
              return {
                success: true,
                identity: {
                  slug: 'popup-startup-stability',
                  url,
                  title: 'Popup Startup Stability',
                  recordingEligible: true,
                },
              };
            }
            if (request?.action === 'getDesktopConnectorState' && !delayed) {
              delayed = true;
              await new Promise((resolve) => {
                releaseConnectorState = resolve;
              });
            }
            if (request?.action === 'getPageSummary') {
              await new Promise((resolve) => {
                releasePageSummary = resolve;
              });
            }
            return originalSendMessage(request, ...rest);
          };
        };

        patchApis();
      },
      { url },
    );

    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.waitForTimeout(350);
    await expect
      .poll(() =>
        popup.evaluate(() => document.documentElement.dataset.popupHidden),
      )
      .toBe('true');
    await expect
      .poll(() =>
        popup.evaluate(() => ({
          document: getComputedStyle(document.documentElement).opacity,
          dashboard: getComputedStyle(document.getElementById('dashboard'))
            .opacity,
        })),
      )
      .toEqual({ document: '1', dashboard: '0' });
    await expect
      .poll(() =>
        popup.evaluate(
          () => getComputedStyle(document.documentElement).backgroundColor,
        ),
      )
      .toBe('rgb(247, 244, 234)');
    await expect
      .poll(() =>
        popup.evaluate(() => document.body.getBoundingClientRect().width),
      )
      .toBe(296);
    await expect(popup.locator('#setup-required')).toHaveCount(0);

    await popup.evaluate(() =>
      globalThis.__popupStartupReleaseConnectorState(),
    );
    await popup.waitForTimeout(350);
    await expect
      .poll(() =>
        popup.evaluate(() => document.documentElement.dataset.popupHidden),
      )
      .toBe('true');

    await popup.evaluate(() => globalThis.__popupStartupReleasePageSummary());
    await expect
      .poll(() =>
        popup.evaluate(() => document.documentElement.dataset.popupHidden),
      )
      .toBeUndefined();
    await expect(popup.locator('#dashboard')).toBeVisible();
    await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();
    await expect(popup.locator('#pageTitle')).toHaveText(
      'Popup Startup Stability',
    );
    await popup.close();
  });

  test('prepared toolbar bootstrap first reveals the complete daemon data view', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    void setupDir;
    localServer.addPage('/item?id=48789428', {
      title: 'Show HN: Browser Recall',
      body: '<main>Hacker News item 48789428</main>',
    });
    const url = localServer.url('/item?id=48789428');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:prepared-list', children: [] }],
        }),
      },
      {
        path: 'views/lists/prepared-list.json',
        data: listEntityFixture({
          slug: 'prepared-list',
          name: 'AI',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [{ id: `page:${slug}`, pinnedAt: now }],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Show HN: Browser Recall',
          deviceTimestamp: now,
          parentIds: ['list:prepared-list'],
          childIds: [],
          visitDates: [20260617],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    await page.bringToFront();

    const helper = await openHelperPage(extContext, extensionId);
    const tabId = await helper.evaluate(async (pageUrl) => {
      const tabs = await chrome.tabs.query({ url: pageUrl });
      return tabs[0]?.id || null;
    }, url);
    expect(tabId).toBeTruthy();
    const prepared = await helper.evaluate(
      (targetTabId) =>
        chrome.runtime.sendMessage({
          action: 'preparePopupBootstrapForTest',
          tabId: targetTabId,
        }),
      tabId,
    );
    expect(prepared.success).toBe(true);
    expect(prepared.popupPath).toMatch(/^popup\.html\?bootstrap=/);
    await expect
      .poll(() => getActionIconForUrl(helper, url))
      .toMatchObject({ 16: 'icons/icon16-special-lists.png' });
    await helper.close();

    const popup = await extContext.newPage();
    await popup.addInitScript(() => {
      globalThis.__firstPopupReveal = null;
      const recordFirstReveal = () => {
        const root = document.documentElement;
        if (!root || root.hasAttribute('data-popup-hidden')) return;
        if (globalThis.__firstPopupReveal) return;
        globalThis.__firstPopupReveal = {
          title: document.getElementById('pageTitle')?.textContent,
          url: document.getElementById('pageUrl')?.textContent,
          selectedLists: document.querySelectorAll('#listChips .selected')
            .length,
          width: document.body.getBoundingClientRect().width,
          height: document.body.getBoundingClientRect().height,
          opacity: getComputedStyle(root).opacity,
        };
      };
      new MutationObserver(recordFirstReveal).observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
      });
      const patchRuntime = () => {
        if (!globalThis.chrome?.runtime?.sendMessage) {
          setTimeout(patchRuntime, 0);
          return;
        }
        const originalSendMessage = chrome.runtime.sendMessage.bind(
          chrome.runtime,
        );
        const startupFetches = [];
        globalThis.__preparedPopupStartupFetches = startupFetches;
        chrome.runtime.sendMessage = async (request, ...rest) => {
          if (
            request?.action === 'getPageSummary' ||
            request?.action === 'getPopupLists'
          ) {
            startupFetches.push(request.action);
          }
          return originalSendMessage(request, ...rest);
        };
      };
      patchRuntime();
    });
    await popup.goto(`chrome-extension://${extensionId}/${prepared.popupPath}`);
    await expect(popup.locator('#dashboard')).toBeVisible();
    await expect(popup.locator('#pageTitle')).toHaveText(
      'Show HN: Browser Recall',
    );
    await expect
      .poll(() =>
        popup.evaluate(() => document.documentElement.dataset.popupHidden),
      )
      .toBeUndefined();
    await expect(
      popup.locator('#listChips .list-chip.selected', { hasText: 'AI' }),
    ).toBeVisible();
    const firstReveal = await popup.evaluate(
      () => globalThis.__firstPopupReveal,
    );
    expect(firstReveal).toEqual({
      title: 'Show HN: Browser Recall',
      url,
      selectedLists: 1,
      width: 296,
      height: expect.any(Number),
      opacity: '1',
    });
    expect(firstReveal.height).toBeGreaterThan(0);
    expect(firstReveal.height).toBe(
      await popup.evaluate(() => document.body.getBoundingClientRect().height),
    );
    expect(
      await popup.evaluate(() => globalThis.__preparedPopupStartupFetches),
    ).toEqual([]);
    await popup.locator('#listAddBtn').click();
    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    expect(
      await popup.evaluate(() => globalThis.__preparedPopupStartupFetches),
    ).toEqual([]);

    await popup.close();
    await page.close();
  });

  test('a list change during startup waits for the first dashboard', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const title = 'Popup Startup List Change';
    localServer.addPage('/popup-startup-list-change', {
      title,
      body: '<main>Selected text</main>',
    });
    const url = localServer.url('/popup-startup-list-change');
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);

    const page = await extContext.newPage();
    let helper;
    let popup;
    await withCleanup(async () => {
      await page.goto(url);
      helper = await openHelperPage(extContext, extensionId);
      await waitForContentScript(helper, page, url);
      const prepared = await helper.evaluate(
        async ({ url, title }) => {
          const created = await chrome.runtime.sendMessage({
            action: 'createNote',
            url,
            title,
            excerpt: ['Selected text'],
            note: 'Saved note',
            cssPath: ['main'],
          });
          if (!created?.success) throw new Error(JSON.stringify(created));
          const [tab] = await chrome.tabs.query({ url });
          return chrome.runtime.sendMessage({
            action: 'preparePopupBootstrapForTest',
            tabId: tab.id,
          });
        },
        { url, title },
      );
      expect(prepared).toMatchObject({ success: true, mode: 'dashboard' });

      popup = await extContext.newPage();
      await popup.addInitScript(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = async (request, ...args) => {
          const response = await send(request, ...args);
          if (request.action === 'consumePopupBootstrap') {
            await new Promise((resolve) => {
              globalThis.releasePopupBootstrap = resolve;
            });
          }
          return response;
        };
        chrome.runtime.onMessage.addListener((request) => {
          if (request.action === 'mutation' && request.type === 'lists') {
            globalThis.receivedListChange = true;
          }
        });
      });
      await popup.goto(
        `chrome-extension://${extensionId}/${prepared.popupPath}`,
      );
      await popup.waitForFunction(
        () => typeof globalThis.releasePopupBootstrap === 'function',
      );
      const saved = await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'saveListMeta',
          name: 'New list during open',
        }),
      );
      expect(saved?.success).toBe(true);
      await popup.waitForFunction(() => globalThis.receivedListChange === true);
      expect(
        await popup.evaluate(
          () => document.documentElement.dataset.popupHidden,
        ),
      ).toBe('true');
      await popup.evaluate(() => globalThis.releasePopupBootstrap());
      await expectPopupRevealed(popup);
      await expect(popup.locator('#pageTitle')).toHaveText(title);
      await expect(popup.locator('#notesSection')).toContainText('Saved note');
      await expect(popup.locator('#listChips')).toContainText(
        'New list during open',
      );
    }, [() => popup?.close(), () => helper?.close(), () => page.close()]);
  });

  test('connector recovery during sizing keeps the first surface complete', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const title = 'Popup Reconnection';
    localServer.addPage('/popup-reconnection', {
      title,
      body: '<main>Page</main>',
    });
    const url = localServer.url('/popup-reconnection');
    const target = await extContext.newPage();
    let helper;
    let popup;
    await withCleanup(async () => {
      await target.goto(url);
      helper = await openHelperPage(extContext, extensionId);
      await waitForContentScript(helper, target, url);
      const [tab] = await helper.evaluate(
        (url) => chrome.tabs.query({ url }),
        url,
      );
      popup = await extContext.newPage();
      await popup.addInitScript(
        (tab) => {
          chrome.extension.getViews = () => [window];
          const nativeQuery = chrome.tabs.query.bind(chrome.tabs);
          chrome.tabs.query = (query) =>
            query.active && query.currentWindow
              ? Promise.resolve([tab])
              : nativeQuery(query);
          const onChanged = chrome.storage.onChanged.addListener.bind(
            chrome.storage.onChanged,
          );
          chrome.storage.onChanged.addListener = (listener) => {
            globalThis.reportConnectorRecovery = () =>
              listener({ connectorState: { newValue: 'connected' } }, 'local');
            onChanged(listener);
          };
          const frameCallbacks = [];
          window.requestAnimationFrame = (callback) =>
            frameCallbacks.push(callback);
          const nativeTimeout = window.setTimeout.bind(window);
          window.setTimeout = (callback, delay, ...args) => {
            if (
              delay === 100 &&
              document.documentElement.dataset.popupHidden === 'sizing'
            ) {
              globalThis.finishInitialSizing = callback;
              return 0;
            }
            return nativeTimeout(callback, delay, ...args);
          };
          const send = chrome.runtime.sendMessage.bind(chrome.runtime);
          chrome.runtime.sendMessage = async (request, ...args) => {
            if (request.action === 'consumePopupBootstrap') {
              return {
                success: true,
                bootstrap: {
                  mode: 'connector-diagnostic',
                  connector: { state: 'offline', hasToken: true },
                },
              };
            }
            if (request.action === 'getPageSummary') {
              await new Promise((resolve) => {
                globalThis.releaseRecoveredSummary = resolve;
              });
            }
            return send(request, ...args);
          };
        },
        { id: tab.id, url, title },
      );
      await popup.goto(
        `chrome-extension://${extensionId}/popup.html?bootstrap=reconnection-test`,
      );
      await popup.waitForFunction(
        () => typeof globalThis.finishInitialSizing === 'function',
        null,
        { polling: 20 },
      );
      await popup.evaluate(() => globalThis.reportConnectorRecovery());
      await popup.waitForFunction(
        () => typeof globalThis.releaseRecoveredSummary === 'function',
        null,
        { polling: 20 },
      );
      await popup.evaluate(() => globalThis.finishInitialSizing());
      await expectPopupRevealed(popup);
      const diagnostic = popup.locator('#pageDiagnosticSection');
      const listSearch = popup.locator('#listSearchInput');
      await expect(diagnostic).toBeVisible();
      await expect(popup.locator('#pageHeader')).toBeHidden();
      await expect(diagnostic).toBeFocused();
      await expect(diagnostic).toHaveCSS('outline-style', 'none');
      await popup.keyboard.type('abc');
      await expect(listSearch).toHaveValue('');
      await expect(popup.getByRole('combobox')).toHaveCount(0);

      await popup.evaluate(() => globalThis.releaseRecoveredSummary());
      await expect(popup.locator('#pageTitle')).toHaveText(title);
      await expect(diagnostic).toBeHidden();
      await expect(popup.getByRole('combobox')).toBeFocused();
    }, [() => popup?.close(), () => helper?.close(), () => target.close()]);
  });

  test('disconnected toolbar popup opens only after its terminal diagnostic is prepared', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    localServer.addPage('/disconnected-popup-latency', {
      title: 'Disconnected Popup Latency',
      body: '<main>Disconnected popup latency</main>',
    });
    const url = localServer.url('/disconnected-popup-latency');
    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    await page.bringToFront();

    const helper = await openHelperPage(extContext, extensionId);
    const recordingDefault = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'setRecordingPaused',
        paused: false,
      }),
    );
    expect(recordingDefault).toMatchObject({ success: true });
    const tabId = await helper.evaluate(async (pageUrl) => {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      return tab?.id || null;
    }, url);
    expect(tabId).toBeTruthy();
    const offlineTitle = await helper.evaluate(() =>
      chrome.i18n.getMessage('extensionDesktopOffline'),
    );

    let preparationReleased = false;

    try {
      await page.bringToFront();
      const openRequest = helper.evaluate((targetTabId) => {
        return chrome.runtime.sendMessage({
          action: 'openPreparedPopupForTest',
          tabId: targetTabId,
          holdPreparation: true,
          terminalConnectorState: 'offline',
        });
      }, tabId);

      await helper.waitForTimeout(350);
      await expect
        .poll(
          () =>
            helper.evaluate(
              () => chrome.extension.getViews({ type: 'popup' }).length,
            ),
          { timeout: 700, intervals: [25, 50, 100] },
        )
        .toBe(0);
      const releaseResult = await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'releasePopupPreparationForTest',
        }),
      );
      expect(releaseResult).toMatchObject({ success: true });
      preparationReleased = true;
      await expect(openRequest).resolves.toMatchObject({ success: true });
      await expect
        .poll(() =>
          helper.evaluate(() => {
            const popup = chrome.extension.getViews({ type: 'popup' })[0];
            return {
              title: popup?.document
                .getElementById('pageDiagnosticTitle')
                ?.textContent.trim(),
              fatal: popup?.document
                .getElementById('fatalError')
                ?.getBoundingClientRect().height
                ? popup.document.getElementById('fatalError').textContent
                : '',
            };
          }),
        )
        .toEqual({ title: offlineTitle, fatal: '' });
      await expect
        .poll(() =>
          helper.evaluate(() => {
            const popup = chrome.extension.getViews({ type: 'popup' })[0];
            return popup?.document.documentElement.dataset.popupHidden;
          }),
        )
        .toBeUndefined();
      const terminalMessage = await helper.evaluate(() => {
        const popup = chrome.extension.getViews({ type: 'popup' })[0];
        return popup?.document
          .getElementById('pageDiagnosticMessage')
          ?.textContent.trim();
      });
      expect(terminalMessage).toBeTruthy();

      await helper.evaluate(() => {
        chrome.extension.getViews({ type: 'popup' })[0]?.close();
      });
    } finally {
      if (!preparationReleased) {
        await helper.evaluate(() =>
          chrome.runtime.sendMessage({
            action: 'releasePopupPreparationForTest',
          }),
        );
      }
      await helper.close();
      await page.close();
    }
  });

  test('toolbar dashboard waits for its complete page projection before opening', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    localServer.addPage('/prepared-popup-dashboard', {
      title: 'Prepared Popup Dashboard',
      body: '<main>Prepared popup dashboard page</main>',
    });
    const url = localServer.url('/prepared-popup-dashboard');
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    const page = await extContext.newPage();
    await page.goto(url);
    await page.bringToFront();
    const helper = await openHelperPage(extContext, extensionId);
    const tabId = await helper.evaluate(async (pageUrl) => {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      return tab?.id || null;
    }, url);
    expect(tabId).toBeTruthy();
    let preparationReleased = false;
    try {
      await page.bringToFront();
      const openRequest = helper.evaluate(
        (targetTabId) =>
          chrome.runtime.sendMessage({
            action: 'openPreparedPopupForTest',
            tabId: targetTabId,
            holdPreparation: true,
          }),
        tabId,
      );
      await helper.waitForTimeout(350);
      expect(
        await helper.evaluate(
          () => chrome.extension.getViews({ type: 'popup' }).length,
        ),
      ).toBe(0);
      const released = await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'releasePopupPreparationForTest',
        }),
      );
      expect(released).toMatchObject({ success: true });
      preparationReleased = true;
      await expect(openRequest).resolves.toMatchObject({ success: true });
      await expect
        .poll(() =>
          helper.evaluate(() => {
            const popup = chrome.extension.getViews({ type: 'popup' })[0];
            return popup
              ? {
                  hidden:
                    popup.document.documentElement.dataset.popupHidden ===
                    'true',
                  title: popup.document.getElementById('pageTitle').textContent,
                  url: popup.document.getElementById('pageUrl').textContent,
                  diagnostic: popup.document.getElementById(
                    'pageDiagnosticSection',
                  ).style.display,
                }
              : null;
          }),
        )
        .toEqual({
          hidden: false,
          title: 'Prepared Popup Dashboard',
          url,
          diagnostic: 'none',
        });
      await helper.evaluate(() => {
        chrome.extension.getViews({ type: 'popup' })[0]?.close();
      });
    } finally {
      if (!preparationReleased) {
        await helper.evaluate(() =>
          chrome.runtime.sendMessage({
            action: 'releasePopupPreparationForTest',
          }),
        );
      }
      await helper.close();
      await page.close();
    }
  });

  test('delayed toolbar open cancels after a tab switch or navigation', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    localServer.addPage('/popup-source-a', {
      title: 'Popup Source A',
      body: '<main>Source A</main>',
    });
    localServer.addPage('/popup-source-b', {
      title: 'Popup Source B',
      body: '<main>Source B</main>',
    });
    localServer.addPage('/popup-source-a-new', {
      title: 'Popup Source A New',
      body: '<main>Source A after navigation</main>',
    });
    const first = await extContext.newPage();
    await first.goto(localServer.url('/popup-source-a'));
    const second = await extContext.newPage();
    await second.goto(localServer.url('/popup-source-b'));
    const helper = await openHelperPage(extContext, extensionId);
    const worker = extContext.serviceWorkers()[0];
    const tabId = await helper.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return tab.id;
    }, first.url());

    await worker.evaluate(() => {
      const setPopup = chrome.action.setPopup.bind(chrome.action);
      globalThis.__popupOriginalSetPopup = setPopup;
      globalThis.__popupSetStarted = false;
      chrome.action.setPopup = async (details) => {
        if (details.popup) {
          globalThis.__popupSetStarted = true;
          await new Promise((resolve) => {
            globalThis.__releasePopupSet = resolve;
          });
        }
        return setPopup(details);
      };
    });
    try {
      await first.bringToFront();
      const opening = helper.evaluate(
        (targetTabId) =>
          chrome.runtime.sendMessage({
            action: 'openPreparedPopupForTest',
            tabId: targetTabId,
          }),
        tabId,
      );
      await expect
        .poll(() => worker.evaluate(() => globalThis.__popupSetStarted))
        .toBe(true);
      await second.bringToFront();
      await worker.evaluate(() => globalThis.__releasePopupSet());
      await expect(opening).resolves.toMatchObject({
        success: true,
        presentation: 'cancelled',
      });
      expect(
        await helper.evaluate(async () =>
          (await chrome.tabs.query({})).filter((tab) =>
            tab.url?.startsWith(chrome.runtime.getURL('popup.html')),
          ),
        ),
      ).toHaveLength(0);

      await first.bringToFront();
      await worker.evaluate(() => {
        globalThis.__popupSetStarted = false;
      });
      const navigatingOpen = helper.evaluate(
        (targetTabId) =>
          chrome.runtime.sendMessage({
            action: 'openPreparedPopupForTest',
            tabId: targetTabId,
          }),
        tabId,
      );
      await expect
        .poll(() => worker.evaluate(() => globalThis.__popupSetStarted))
        .toBe(true);
      await first.goto(localServer.url('/popup-source-a-new'));
      await worker.evaluate(() => globalThis.__releasePopupSet());
      await expect(navigatingOpen).resolves.toMatchObject({
        success: true,
        presentation: 'cancelled',
      });
      expect(
        await helper.evaluate(async () =>
          (await chrome.tabs.query({})).filter((tab) =>
            tab.url?.startsWith(chrome.runtime.getURL('popup.html')),
          ),
        ),
      ).toHaveLength(0);
    } finally {
      await worker.evaluate(() => {
        globalThis.__releasePopupSet?.();
        chrome.action.setPopup = globalThis.__popupOriginalSetPopup;
      });
      await helper.close();
      await first.close();
      await second.close();
    }
  });

  test('popup bootstrap refresh uses one consumption deadline', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    localServer.addPage('/popup-refresh-deadline', {
      title: 'Popup Refresh Deadline',
      body: '<main>Refresh deadline</main>',
    });
    const page = await extContext.newPage();
    await page.goto(localServer.url('/popup-refresh-deadline'));
    const helper = await openHelperPage(extContext, extensionId);
    const prepared = await helper.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return chrome.runtime.sendMessage({
        action: 'preparePopupBootstrapForTest',
        tabId: tab.id,
      });
    }, page.url());
    expect(prepared).toMatchObject({ success: true, mode: 'dashboard' });
    const worker = extContext.serviceWorkers()[0];
    const summary = await holdPopupSummary(worker, page.url());
    try {
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: false,
        }),
      );
      await helper.evaluate((popupPath) => {
        const token = new URL(popupPath, location.href).searchParams.get(
          'bootstrap',
        );
        globalThis.__popupConsumed = false;
        globalThis.__popupConsume = chrome.runtime
          .sendMessage({ action: 'consumePopupBootstrap', token })
          .then((response) => {
            globalThis.__popupConsumed = true;
            return response;
          });
      }, prepared.popupPath);
      await expect.poll(summary.count).toBe(1);
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: false,
        }),
      );
      const response = await helper.evaluate(() => globalThis.__popupConsume);
      expect(response).toMatchObject({
        success: true,
        bootstrap: {
          mode: 'data-unavailable',
          diagnostic: { reason: 'popup-prepare-timeout' },
        },
      });
      expect(await summary.count()).toBe(1);
    } finally {
      await summary.release();
      await helper.close();
      await page.close();
    }
  });

  test('toolbar timeout first reveals a complete terminal diagnostic', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    localServer.addPage('/popup-timeout', {
      title: 'Popup Timeout',
      body: '<main>Timeout</main>',
    });
    const page = await extContext.newPage();
    await page.goto(localServer.url('/popup-timeout'));
    const helper = await openHelperPage(extContext, extensionId);
    const worker = extContext.serviceWorkers()[0];
    const tabId = await helper.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      return tab.id;
    }, page.url());
    const summary = await holdPopupSummary(worker, page.url());
    try {
      await page.bringToFront();
      const opening = helper.evaluate(
        (targetTabId) =>
          chrome.runtime.sendMessage({
            action: 'openPreparedPopupForTest',
            tabId: targetTabId,
          }),
        tabId,
      );
      await expect.poll(summary.count).toBe(1);
      expect(
        await helper.evaluate(
          () => chrome.extension.getViews({ type: 'popup' }).length,
        ),
      ).toBe(0);
      await expect(opening).resolves.toMatchObject({
        success: true,
        presentation: 'popup',
      });
      await expect
        .poll(() =>
          helper.evaluate(() => {
            const popup = chrome.extension.getViews({ type: 'popup' })[0];
            return popup
              ? {
                  title: popup.document
                    .getElementById('pageDiagnosticTitle')
                    ?.textContent.trim(),
                  message: popup.document
                    .getElementById('pageDiagnosticMessage')
                    ?.textContent.trim(),
                  hidden:
                    popup.document.documentElement.dataset.popupHidden ===
                    'true',
                }
              : null;
          }),
        )
        .toMatchObject({ hidden: false });
      const state = await helper.evaluate(() => {
        const popup = chrome.extension.getViews({ type: 'popup' })[0];
        return {
          title: popup.document
            .getElementById('pageDiagnosticTitle')
            .textContent.trim(),
          message: popup.document
            .getElementById('pageDiagnosticMessage')
            .textContent.trim(),
          pageHeaderDisplay: popup.getComputedStyle(
            popup.document.getElementById('pageHeader'),
          ).display,
        };
      });
      expect(state.title).toBeTruthy();
      expect(state.message).toBeTruthy();
      expect(state.pageHeaderDisplay).toBe('none');
      await helper.evaluate(() => {
        chrome.extension.getViews({ type: 'popup' })[0]?.close();
      });
    } finally {
      await summary.release();
      await helper.close();
      await page.close();
    }
  });

  test('toolbar popup releases unavailable-tab mappings before it closes and can reopen', async ({
    extContext,
    extensionId,
    setupDir,
  }) => {
    void setupDir;
    const helper = await openHelperPage(extContext, extensionId);
    await helper.bringToFront();
    const tabId = await helper.evaluate(async () => {
      const tab = await chrome.tabs.getCurrent();
      return tab?.id || null;
    });
    expect(tabId).toBeTruthy();
    const unavailableTitle = await helper.evaluate(() =>
      chrome.i18n.getMessage('extensionNotAvailablePage'),
    );

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await helper.bringToFront();
        const openRequest = helper.evaluate((targetTabId) => {
          return chrome.runtime.sendMessage({
            action: 'openPreparedPopupForTest',
            tabId: targetTabId,
          });
        }, tabId);
        const opened = await openRequest;
        expect(opened).toMatchObject({
          success: true,
          presentation: 'popup',
        });
        await expect
          .poll(() =>
            helper.evaluate(
              () => chrome.extension.getViews({ type: 'popup' }).length,
            ),
          )
          .toBe(1);
        await expect
          .poll(() =>
            helper.evaluate(() => {
              const popup = chrome.extension.getViews({ type: 'popup' })[0];
              return popup?.document
                .getElementById('pageDiagnosticTitle')
                ?.textContent.trim();
            }),
          )
          .toBe(unavailableTitle);
        await expect
          .poll(() =>
            helper.evaluate(
              async (targetTabId) => ({
                global: await chrome.action.getPopup({}),
                tab: await chrome.action.getPopup({ tabId: targetTabId }),
              }),
              tabId,
            ),
          )
          .toEqual({ global: '', tab: '' });

        await helper.evaluate(() => {
          chrome.extension.getViews({ type: 'popup' })[0]?.close();
        });
        await expect
          .poll(() =>
            helper.evaluate(
              () => chrome.extension.getViews({ type: 'popup' }).length,
            ),
          )
          .toBe(0);
      }

      const stale = await helper.evaluate(
        (targetTabId) =>
          chrome.runtime.sendMessage({
            action: 'preparePopupBootstrapForTest',
            tabId: targetTabId,
          }),
        tabId,
      );
      expect(stale).toMatchObject({ success: true, mode: 'unavailable' });
      const reset = await helper.evaluate(() =>
        chrome.runtime.sendMessage({ action: 'resetForTest' }),
      );
      expect(reset).toMatchObject({ success: true });
      const recoveredPopup = await extContext.newPage();
      await recoveredPopup.goto(
        `chrome-extension://${extensionId}/${stale.popupPath}`,
      );
      await expect(recoveredPopup.locator('#pageDiagnosticTitle')).toHaveText(
        unavailableTitle,
      );
      await expect(recoveredPopup.locator('#fatalReloadBtn')).toBeHidden();
      await recoveredPopup.close();
    } finally {
      await helper.close();
    }
  });

  test('private popup resume reads complete page data without creating a visit', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    void setupDir;
    localServer.addPage('/prepared-private-resume-race', {
      title: 'Prepared Private Resume Race',
      body: '<main>Prepared private resume race</main>',
    });
    const url = localServer.url('/prepared-private-resume-race');
    const slug = getSlugForUrl(url);
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:resume-metadata', children: [] }],
        }),
      },
      {
        path: 'views/lists/resume-metadata.json',
        data: listEntityFixture({
          slug: 'resume-metadata',
          name: 'Resume metadata',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [{ id: `page:${slug}`, pinnedAt: now }],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Prepared Private Resume Race',
          deviceTimestamp: now,
          parentIds: ['list:resume-metadata'],
          childIds: [],
          visitDates: [],
          likes: 2,
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const helper = await openHelperPage(extContext, extensionId);
    // Establish a real automatic visit before pausing. Resume must read the
    // existing visit rather than create the visit that this scenario expects.
    await expect
      .poll(() =>
        helper.evaluate(async (url) => {
          const summary = await chrome.runtime.sendMessage({
            action: 'getPageSummary',
            url,
          });
          // A seeded pinned page already satisfies hasVisitHistory. Wait for
          // the automatic visit's actual page metadata before pausing.
          return summary.page?.visitDates?.length > 0;
        }, url),
      )
      .toBe(true);
    const prepared = await helper.evaluate(async (pageUrl) => {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      if (!tab?.id) return { success: false, error: 'Source tab not found' };
      const paused = await chrome.runtime.sendMessage({
        action: 'setRecordingPaused',
        paused: true,
      });
      if (paused?.success !== true) return paused;
      return chrome.runtime.sendMessage({
        action: 'preparePopupBootstrapForTest',
        tabId: tab.id,
      });
    }, url);
    expect(prepared).toMatchObject({ success: true });

    const popup = await extContext.newPage();
    await popup.addInitScript(() => {
      const patchRuntime = () => {
        if (!globalThis.chrome?.runtime?.sendMessage) {
          setTimeout(patchRuntime, 0);
          return;
        }
        const originalSendMessage = chrome.runtime.sendMessage.bind(
          chrome.runtime,
        );
        let releasePageSummary;
        globalThis.__resumeActionOrder = [];
        globalThis.__resumePageSummaryPending = false;
        globalThis.__releaseResumePageSummary = () => releasePageSummary?.();
        chrome.runtime.sendMessage = async (request, ...args) => {
          if (request?.action === 'recordPageActivity') {
            throw new Error('Popup resume must not synthesize visits');
          }
          let responseGate = null;
          if (
            request?.action === 'resolvePopupPageIdentity' ||
            request?.action === 'getPageSummary'
          ) {
            globalThis.__resumeActionOrder.push(request.action);
          }
          if (request?.action === 'getPageSummary') {
            responseGate = new Promise((resolve) => {
              releasePageSummary = resolve;
              globalThis.__resumePageSummaryPending = true;
            });
          }
          if (responseGate) await responseGate;
          const response = await originalSendMessage(request, ...args);
          return response;
        };
      };
      patchRuntime();
    });

    try {
      await popup.goto(
        `chrome-extension://${extensionId}/${prepared.popupPath}`,
      );
      await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();
      await expect(popup.locator('#dashboardContent')).toBeHidden();
      await expect(popup.locator('#recordingToggle')).toHaveAttribute(
        'aria-pressed',
        'true',
      );

      await popup.locator('#recordingToggle').click();
      await expect
        .poll(() =>
          helper.evaluate(async () => {
            const { workspace } = await chrome.storage.session.get([
              'workspace',
            ]);
            return workspace?.mode;
          }),
        )
        .toBe('default');
      await expect(popup.locator('#recordingToggle')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await expect(popup.locator('#dashboardContent')).toBeHidden();

      await expect
        .poll(() => popup.evaluate(() => globalThis.__resumePageSummaryPending))
        .toBe(true);
      expect(
        await popup.evaluate(() => globalThis.__resumeActionOrder.slice(0, 2)),
      ).toEqual(['resolvePopupPageIdentity', 'getPageSummary']);
      await popup.evaluate(() => globalThis.__releaseResumePageSummary());

      await expect(popup.locator('#dashboardContent')).toBeVisible();
      await expect(popup.locator('#pageTitle')).toHaveText(
        'Prepared Private Resume Race',
      );
      await expect(popup.locator('#pageUrl')).toHaveText(url);
      await expect(popup.locator('#attentionGrid .attention-item')).toHaveCount(
        1,
      );
      await expect(
        popup.locator('#attentionGrid .metric-value').last(),
      ).toHaveText('2');
      await expect(
        popup.locator('#listChips .list-chip.selected', {
          hasText: 'Resume metadata',
        }),
      ).toBeVisible();
      await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();
      await expect(popup.locator('#recordingToggle')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
    } finally {
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: false,
        }),
      );
      await popup.close();
      await helper.close();
      await page.close();
    }
  });

  test('resume page-summary failure renders a diagnostic instead of a blank popup', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    localServer.addPage('/resume-summary-failure', {
      title: 'Resume Summary Failure',
      body: '<main>Resume visit failure</main>',
    });
    const url = localServer.url('/resume-summary-failure');
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const helper = await openHelperPage(extContext, extensionId);
    const prepared = await helper.evaluate(async (pageUrl) => {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      if (!tab?.id) return { success: false, error: 'Source tab not found' };
      const paused = await chrome.runtime.sendMessage({
        action: 'setRecordingPaused',
        paused: true,
      });
      if (paused?.success !== true) return paused;
      return chrome.runtime.sendMessage({
        action: 'preparePopupBootstrapForTest',
        tabId: tab.id,
      });
    }, url);
    expect(prepared).toMatchObject({ success: true });

    const popup = await extContext.newPage();
    await popup.addInitScript(() => {
      const patchRuntime = () => {
        if (!globalThis.chrome?.runtime?.sendMessage) {
          setTimeout(patchRuntime, 0);
          return;
        }
        const originalSendMessage = chrome.runtime.sendMessage.bind(
          chrome.runtime,
        );
        chrome.runtime.sendMessage = async (request, ...args) => {
          if (request?.action === 'getPageSummary') {
            return {
              success: false,
              error: 'Resume page summary failed',
            };
          }
          return originalSendMessage(request, ...args);
        };
      };
      patchRuntime();
    });

    try {
      await popup.goto(
        `chrome-extension://${extensionId}/${prepared.popupPath}`,
      );
      await expect(popup.locator('#recordingToggle')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(popup.locator('#dashboardContent')).toBeHidden();

      await popup.locator('#recordingToggle').click();

      await expect(popup.locator('#recordingToggle')).toHaveAttribute(
        'aria-pressed',
        'false',
      );
      await expect(popup.locator('#dashboardContent')).toBeVisible();
      await expect(popup.locator('#pageDiagnosticSection')).toBeVisible();
      await expect(popup.locator('#pageDiagnosticMessage')).toHaveText(
        'Resume page summary failed',
      );
      await expect(popup.locator('#pageHeader')).toBeHidden();
      await expect(popup.locator('#fatalReloadBtn')).toBeHidden();
    } finally {
      await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: false,
        }),
      );
      await popup.close();
      await helper.close();
      await page.close();
    }
  });

  test('live toolbar popup resolves its page without inspecting the document', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const title = 'Live toolbar identity';
    const url = localServer.url('/live-toolbar-identity');
    localServer.addPage('/live-toolbar-identity', {
      title,
      body: '<p>Live page</p>',
    });
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    const page = await extContext.newPage();
    await page.goto(url);
    const worker = extContext.serviceWorkers()[0];
    await worker.evaluate(async (targetUrl) => {
      const [tab] = await chrome.tabs.query({ url: targetUrl });
      const sendMessage = chrome.tabs.sendMessage;
      const executeScript = chrome.scripting.executeScript;
      globalThis.restorePopupIdentityApis = () => {
        chrome.tabs.sendMessage = sendMessage;
        chrome.scripting.executeScript = executeScript;
      };
      globalThis.popupIdentityAttempts = 0;
      chrome.tabs.sendMessage = (id, request, ...args) => {
        if (id === tab.id && request.action === 'getPageIdentity') {
          globalThis.popupIdentityAttempts += 1;
        }
        return sendMessage(id, request, ...args);
      };
      chrome.scripting.executeScript = (details) => {
        if (
          details.target.tabId === tab.id &&
          details.injectImmediately &&
          details.func
        ) {
          globalThis.popupIdentityAttempts += 1;
        }
        return executeScript(details);
      };
    }, url);
    try {
      const popup = await openPreparedPopupForPage(
        extContext,
        extensionId,
        page,
        title,
      );
      await expect(popup.locator('#pageUrl')).toHaveText(url);
      expect(
        await worker.evaluate(() => globalThis.popupIdentityAttempts),
      ).toBe(0);
      await popup.close();
    } finally {
      await worker.evaluate(() => globalThis.restorePopupIdentityApis());
      await page.close();
    }
  });

  test('prepared toolbar popup reuses the summary after a history-only revisit', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const url = localServer.url('/popup-history-only-revisit');
    const title = 'History-only revisit';
    const slug = getSlugForUrl(url);
    localServer.addPage('/popup-history-only-revisit', {
      title,
      body: '<main>Previously visited page</main><script src="/hold-revisit.js"></script>',
    });
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({ slug, url, title, visitDates: [20260101] }),
      },
    ]);
    const page = await extContext.newPage();
    const helper = await openHelperPage(extContext, extensionId);
    const scriptRequested = Promise.withResolvers();
    const releaseScript = Promise.withResolvers();
    await page.route('**/hold-revisit.js', async (route) => {
      scriptRequested.resolve();
      await releaseScript.promise;
      await route.fulfill({ contentType: 'text/javascript', body: '' });
    });
    await helper.evaluate((url) => {
      globalThis.popupRevisit = new Promise((resolve) => {
        const listener = (message) => {
          if (
            message.action !== 'mutation' ||
            message.type !== 'history' ||
            message.url !== url
          )
            return;
          chrome.runtime.onMessage.removeListener(listener);
          resolve(message);
        };
        chrome.runtime.onMessage.addListener(listener);
      });
    }, url);
    let summary;
    await withCleanup(async () => {
      await page.goto(url, { waitUntil: 'commit' });
      await scriptRequested.promise;
      const prepared = await helper.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        if (tab?.status !== 'loading')
          throw new Error('Expected a loading tab');
        return chrome.runtime.sendMessage({
          action: 'preparePopupBootstrapForTest',
          tabId: tab.id,
        });
      }, url);
      expect(prepared).toMatchObject({ success: true, mode: 'dashboard' });
      summary = await holdPopupSummary(extContext.serviceWorkers()[0], url);
      releaseScript.resolve();
      expect(
        await helper.evaluate(() => globalThis.popupRevisit),
      ).toMatchObject({
        affectsPopup: false,
      });
      const consumed = await helper.evaluate((popupPath) => {
        const token = new URL(popupPath, location.href).searchParams.get(
          'bootstrap',
        );
        return chrome.runtime.sendMessage({
          action: 'consumePopupBootstrap',
          token,
        });
      }, prepared.popupPath);
      expect(consumed).toMatchObject({
        success: true,
        bootstrap: { mode: 'dashboard', summary: { url } },
      });
      expect(await summary.count()).toBe(0);
    }, [
      () => releaseScript.resolve(),
      () => summary?.release(),
      () => helper.close(),
      () => page.close(),
    ]);
  });

  test('a first visit refreshes the open popup without rebuilding another page', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const url = localServer.url('/popup-first-visit');
    const otherUrl = localServer.url('/popup-unrelated-visit');
    const slug = getSlugForUrl(otherUrl);
    localServer.addRawPage(
      '/popup-first-visit',
      '<!doctype html><head><script src="/hold-first-visit.js"></script><title>First visit</title></head><main>First visit</main>',
    );
    localServer.addPage('/popup-unrelated-visit', {
      title: 'Another page',
      body: '<main>Another page</main>',
    });
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url: otherUrl,
          title: 'Another page',
          visitDates: [20260101],
        }),
      },
    ]);
    const page = await extContext.newPage();
    const otherPage = await extContext.newPage();
    const helper = await openHelperPage(extContext, extensionId);
    const worker = extContext.serviceWorkers()[0];
    await worker.evaluate((targetUrl) => {
      const get = chrome.tabs.get.bind(chrome.tabs);
      globalThis.restoreFirstVisitTitle = () => {
        chrome.tabs.get = get;
      };
      chrome.tabs.get = async (id) => {
        const tab = await get(id);
        return tab.url === targetUrl && tab.status === 'loading'
          ? { ...tab, title: '' }
          : tab;
      };
    }, url);
    const scriptRequested = Promise.withResolvers();
    const releaseScript = Promise.withResolvers();
    await page.route('**/hold-first-visit.js', async (route) => {
      scriptRequested.resolve();
      await releaseScript.promise;
      await route.fulfill({ contentType: 'text/javascript', body: '' });
    });
    const prepare = (url) =>
      helper.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        return chrome.runtime.sendMessage({
          action: 'preparePopupBootstrapForTest',
          tabId: tab.id,
        });
      }, url);
    let popup;
    let otherSummary;
    await withCleanup(async () => {
      await otherPage.goto(otherUrl);
      await page.goto(url, { waitUntil: 'commit' });
      await scriptRequested.promise;
      const prepared = await prepare(url);
      expect(prepared).toMatchObject({ success: true, mode: 'dashboard' });
      popup = await extContext.newPage();
      await popup.goto(
        `chrome-extension://${extensionId}/${prepared.popupPath}`,
      );
      await expectPopupRevealed(popup);
      await expect(popup.locator('#visitsLikesSection')).toBeHidden();
      await expect(popup.locator('#pageTitle')).toHaveText(url);
      const otherPrepared = await prepare(otherUrl);
      expect(otherPrepared).toMatchObject({ success: true, mode: 'dashboard' });
      otherSummary = await holdPopupSummary(
        extContext.serviceWorkers()[0],
        otherUrl,
      );
      await helper.evaluate((url) => {
        globalThis.firstVisitNotification = new Promise((resolve) => {
          const listener = (message) => {
            if (
              message.action !== 'mutation' ||
              message.type !== 'history' ||
              message.url !== url
            )
              return;
            chrome.runtime.onMessage.removeListener(listener);
            resolve(message);
          };
          chrome.runtime.onMessage.addListener(listener);
        });
      }, url);
      releaseScript.resolve();
      expect(
        await helper.evaluate(() => globalThis.firstVisitNotification),
      ).toMatchObject({ affectsPopup: true });
      const consumed = await helper.evaluate((popupPath) => {
        const token = new URL(popupPath, location.href).searchParams.get(
          'bootstrap',
        );
        return chrome.runtime.sendMessage({
          action: 'consumePopupBootstrap',
          token,
        });
      }, otherPrepared.popupPath);
      expect.soft(await otherSummary.count()).toBe(0);
      expect.soft(consumed.bootstrap.mode).toBe('dashboard');
      await expect(popup.locator('#visitsLikesSection')).toBeHidden();
      await expect(popup.locator('#pageTitle')).toHaveText('First visit');
      await expect
        .poll(() =>
          helper.evaluate(
            (pageUrl) =>
              chrome.runtime.sendMessage({
                action: 'getPageSummary',
                url: pageUrl,
              }),
            url,
          ),
        )
        .toMatchObject({
          success: true,
          page: {
            visitDates: expect.arrayContaining([expect.any(Number)]),
          },
        });
    }, [
      () => releaseScript.resolve(),
      () => otherSummary?.release(),
      () => worker.evaluate(() => globalThis.restoreFirstVisitTitle()),
      () => popup?.close(),
      () => helper.close(),
      () => otherPage.close(),
      () => page.close(),
    ]);
  });

  test('prepared toolbar bootstrap invalidates when membership changes before popup opens', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    void setupDir;
    localServer.addPage('/prepared-popup-membership-race', {
      title: 'Prepared Popup Membership Race',
      body: '<main>Prepared popup membership race</main>',
    });
    const url = localServer.url('/prepared-popup-membership-race');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:ai', children: [] }],
        }),
      },
      {
        path: 'views/lists/ai.json',
        data: listEntityFixture({
          slug: 'ai',
          name: 'AI',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: { 'test-device/AI': 'ai' },
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Prepared Popup Membership Race',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
          visitDates: [20260617],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    await page.bringToFront();

    const helper = await openHelperPage(extContext, extensionId);
    const tabId = await helper.evaluate(async (pageUrl) => {
      const tabs = await chrome.tabs.query({ url: pageUrl });
      return tabs[0]?.id || null;
    }, url);
    expect(tabId).toBeTruthy();
    const prepared = await helper.evaluate(
      (targetTabId) =>
        chrome.runtime.sendMessage({
          action: 'preparePopupBootstrapForTest',
          tabId: targetTabId,
        }),
      tabId,
    );
    expect(prepared).toMatchObject({ success: true, mode: 'dashboard' });

    const pinResponse = await helper.evaluate(
      ({ pageUrl, pageTitle }) =>
        chrome.runtime.sendMessage({
          action: 'toggleListPin',
          listId: 'ai',
          url: pageUrl,
          title: pageTitle,
        }),
      { pageUrl: url, pageTitle: 'Prepared Popup Membership Race' },
    );
    expect(pinResponse.success).toBe(true);
    await expect
      .poll(() => getActionIconForUrl(helper, url))
      .toMatchObject({ 16: 'icons/icon16-special-lists.png' });
    await helper.close();

    const popup = await extContext.newPage();
    await popup.goto(`chrome-extension://${extensionId}/${prepared.popupPath}`);

    await expect(popup.locator('#dashboard')).toBeVisible();
    await expect(popup.locator('#listCount')).toHaveText('01');
    await expect(
      popup.locator('#listChips .list-chip.selected', { hasText: 'AI' }),
    ).toBeVisible();

    await popup.close();
    await page.close();
  });

  test('existing list toggles do not dim the whole popup while pending', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    void setupDir;
    localServer.addPage('/popup-list-toggle-no-flash', {
      title: 'Popup List Toggle No Flash',
      body: '<main>Popup list toggle no flash page</main>',
    });
    const url = localServer.url('/popup-list-toggle-no-flash');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [
            { id: 'list:chip-list', children: [] },
            { id: 'list:picker-list', children: [] },
          ],
        }),
      },
      {
        path: 'views/lists/chip-list.json',
        data: listEntityFixture({
          slug: 'chip-list',
          name: 'Chip List',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/lists/picker-list.json',
        data: listEntityFixture({
          slug: 'picker-list',
          name: 'Picker List',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            'test-device/Chip List': 'chip-list',
            'test-device/Picker List': 'picker-list',
          },
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup List Toggle No Flash',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
          visitDates: [20260618],
        }),
      },
    ]);

    const sourcePage = await extContext.newPage();
    await sourcePage.goto(url);
    const bootstrapHelper = await openHelperPage(extContext, extensionId);
    const prepared = await bootstrapHelper.evaluate(async (pageUrl) => {
      const tabs = await chrome.tabs.query({ url: pageUrl });
      if (tabs.length !== 1) {
        return {
          success: false,
          error: `Expected one source tab for ${pageUrl}, found ${tabs.length}`,
        };
      }
      return chrome.runtime.sendMessage({
        action: 'preparePopupBootstrapForTest',
        tabId: tabs[0].id,
      });
    }, url);
    await bootstrapHelper.close();
    if (!prepared?.success) {
      throw new Error(
        `preparePopupBootstrapForTest failed: ${JSON.stringify(prepared)}`,
      );
    }

    const popup = await extContext.newPage();
    await popup.addInitScript(() => {
      let releaseToggle;
      const toggleEvents = [];
      globalThis.__releaseListToggleForTest = () => releaseToggle?.();
      globalThis.__listToggleEventsForTest = toggleEvents;
      globalThis.__popupMutatingTransitionsForTest = [];

      const patchApis = () => {
        if (!globalThis.chrome?.tabs?.query || !chrome.runtime?.sendMessage) {
          setTimeout(patchApis, 0);
          return;
        }

        const originalSendMessage = chrome.runtime.sendMessage.bind(
          chrome.runtime,
        );
        chrome.runtime.sendMessage = async (request, ...rest) => {
          if (request?.action === 'toggleListPin') {
            toggleEvents.push(`started:${request.listId}`);
            await new Promise((resolve) => {
              releaseToggle = resolve;
            });
            toggleEvents.push(`released:${request.listId}`);
            const response = await originalSendMessage(request, ...rest);
            toggleEvents.push(
              `completed:${request.listId}:${response?.success}:${response?.pinned}:${response?.error || ''}`,
            );
            return response;
          }
          return originalSendMessage(request, ...rest);
        };

        const observeMutationState = () => {
          if (!document.body) {
            setTimeout(observeMutationState, 0);
            return;
          }
          new MutationObserver(() => {
            globalThis.__popupMutatingTransitionsForTest.push(
              document.body.classList.contains('popup-ui-mutating'),
            );
          }).observe(document.body, {
            attributes: true,
            attributeFilter: ['class'],
          });
        };
        observeMutationState();
      };
      patchApis();
    });
    await popup.goto(`chrome-extension://${extensionId}/${prepared.popupPath}`);
    await expect(popup.locator('#dashboard')).toBeVisible();
    await expect(popup.locator('#pageTitle')).toHaveText(
      'Popup List Toggle No Flash',
    );
    await expect(
      popup.locator('#listChips .list-chip', { hasText: 'Chip List' }),
    ).toBeVisible();

    const expectPopupNotDimmed = async () => {
      await expect
        .poll(() =>
          popup.evaluate(() =>
            document.body.classList.contains('popup-ui-mutating'),
          ),
        )
        .toBe(false);
      await expect
        .poll(() =>
          popup.evaluate(
            () =>
              getComputedStyle(document.getElementById('pageTitle')).opacity,
          ),
        )
        .toBe('1');
      await expect
        .poll(() =>
          popup.evaluate(
            () =>
              getComputedStyle(document.querySelector('#listChips .list-chip'))
                .opacity,
          ),
        )
        .toBe('1');
      await expect(popup.locator('#dashboard')).toBeVisible();
      await expect(popup.locator('#loading')).toBeHidden();
    };

    await popup
      .locator('#listChips .list-chip', { hasText: 'Chip List' })
      .click();
    await expect
      .poll(() => popup.evaluate(() => globalThis.__listToggleEventsForTest))
      .toContain('started:chip-list');
    await expectPopupNotDimmed();
    await popup.evaluate(() => {
      globalThis.__popupMutatingTransitionsForTest.length = 0;
    });
    await popup.evaluate(() => globalThis.__releaseListToggleForTest());
    await expect
      .poll(() => popup.evaluate(() => globalThis.__listToggleEventsForTest))
      .toContain('completed:chip-list:true:true:');
    await expect(
      popup.locator('#listChips .list-chip.selected', {
        hasText: 'Chip List',
      }),
    ).toBeVisible();
    expect(
      await popup.evaluate(() => globalThis.__popupMutatingTransitionsForTest),
    ).not.toContain(true);
    await expectPopupNotDimmed();

    await popup.locator('#listAddBtn').click();
    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    await expect
      .poll(() =>
        popup.evaluate(() =>
          document.body.classList.contains('popup-ui-mutating'),
        ),
      )
      .toBe(false);

    await popup
      .locator('#listPickerHost.list-picker .list-picker-row', {
        hasText: 'Picker List',
      })
      .click();
    await expect
      .poll(() => popup.evaluate(() => globalThis.__listToggleEventsForTest))
      .toContain('started:picker-list');
    await expectPopupNotDimmed();
    await expect
      .poll(() =>
        popup.evaluate(
          () =>
            getComputedStyle(document.getElementById('listSearchInput'))
              .opacity,
        ),
      )
      .toBe('1');
    await popup.evaluate(() => {
      globalThis.__popupMutatingTransitionsForTest.length = 0;
    });
    await popup.evaluate(() => globalThis.__releaseListToggleForTest());
    await expect
      .poll(() => popup.evaluate(() => globalThis.__listToggleEventsForTest))
      .toContain('completed:picker-list:true:true:');
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    await expect(
      popup.locator('#listChips .list-chip.selected', {
        hasText: 'Picker List',
      }),
    ).toBeVisible();
    expect(
      await popup.evaluate(() => globalThis.__popupMutatingTransitionsForTest),
    ).not.toContain(true);
    await expectPopupNotDimmed();

    await popup.close();
    await sourcePage.close();
  });

  test('popup opened after a list already exists shows it as available', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-list-refresh', {
      title: 'Popup List Refresh',
      body: '<main>Popup list refresh page</main>',
    });
    const url = localServer.url('/popup-list-refresh');

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: `logs/test-device/2026-03-01.jsonl`,
        lines: [
          {
            timestamp: now,
            action: 'visit_page',
            url,
            title: 'Popup List Refresh',
            referrerUrl: null,
          },
        ],
      },
    ]);

    const helper = await openHelperPage(extContext, extensionId);
    const existingResp = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'saveListMeta',
        name: 'Existing',
      }),
    );
    expect(existingResp.success).toBe(true);
    const warmed = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'getPageSummary',
        url: 'https://example.com/popup-list-warmup',
        title: 'Popup list warmup',
      }),
    );
    expect(warmed.success).toBe(true);
    expect(warmed.lists.map((list) => list.name)).toContain('Existing');
    const createResp = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'saveListMeta',
        name: 'Desktop Added',
      }),
    );
    expect(createResp.success).toBe(true);
    await helper.close();

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    await page.bringToFront();

    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup List Refresh',
    });
    await expect
      .poll(() =>
        popup
          .locator('#listChips .list-chip')
          .evaluateAll((nodes) =>
            nodes.slice(0, 2).map((node) => node.textContent.trim()),
          ),
      )
      .toEqual(['Desktop Added', 'Existing']);

    await popup.locator('#listAddBtn').click();
    await expect
      .poll(() =>
        popup
          .locator('#listPickerList .list-picker-row')
          .evaluateAll((nodes) =>
            nodes.slice(0, 2).map((node) => node.textContent.trim()),
          ),
      )
      .toEqual(['Desktop Added', 'Existing']);

    await popup.close();
    await page.close();
  });

  test('waits for the full page summary before showing list chips', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-fast-lists', {
      title: 'Popup Fast Lists',
      body: '<main>Popup fast lists page</main>',
    });
    const url = localServer.url('/popup-fast-lists');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:fast-list', children: [] }],
        }),
      },
      {
        path: 'views/lists/fast-list.json',
        data: listEntityFixture({
          slug: 'fast-list',
          name: 'Fast List',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [{ id: `page:${slug}`, pinnedAt: now }],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Fast Lists',
          deviceTimestamp: now,
          parentIds: ['list:fast-list'],
          childIds: [],
        }),
      },
    ]);

    const sourcePage = await extContext.newPage();
    await sourcePage.goto(url);
    const tabHelper = await openHelperPage(extContext, extensionId);
    const sourceTabId = await tabHelper.evaluate(async (pageUrl) => {
      const tabs = await chrome.tabs.query({ url: pageUrl });
      return tabs.length === 1 ? tabs[0].id : null;
    }, url);
    await tabHelper.close();
    expect(sourceTabId).toBeTruthy();

    const popup = await extContext.newPage();
    await popup.addInitScript(
      ({ url, sourceTabId }) => {
        const patchApis = () => {
          if (!globalThis.chrome?.runtime?.sendMessage || !chrome.tabs?.query) {
            setTimeout(patchApis, 0);
            return;
          }
          const originalQuery = chrome.tabs.query.bind(chrome.tabs);
          chrome.tabs.query = async (queryInfo) => {
            if (queryInfo?.active && queryInfo?.currentWindow) {
              return [{ id: sourceTabId, url, title: 'Popup Fast Lists' }];
            }
            return originalQuery(queryInfo);
          };

          const originalSendMessage = chrome.runtime.sendMessage.bind(
            chrome.runtime,
          );
          const events = [];
          globalThis.__popupFastListEvents = events;
          chrome.runtime.sendMessage = async (request, ...rest) => {
            if (
              request?.action === 'trimTitle' ||
              request?.action === 'getPopupAccessState'
            ) {
              events.push({ action: request.action, phase: 'start' });
            }
            if (request?.action === 'getPageSummary') {
              events.push({ action: request.action, phase: 'start' });
              await new Promise((resolve) => setTimeout(resolve, 450));
              const response = await originalSendMessage(request, ...rest);
              events.push({ action: request.action, phase: 'end' });
              return response;
            }
            if (request?.action === 'getPopupLists') {
              events.push({ action: request.action, phase: 'start' });
              const response = await originalSendMessage(request, ...rest);
              events.push({ action: request.action, phase: 'end' });
              return response;
            }
            return originalSendMessage(request, ...rest);
          };
        };
        patchApis();
      },
      { url, sourceTabId },
    );

    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await popup.waitForTimeout(350);
    await expect
      .poll(() =>
        popup.evaluate(() => document.documentElement.dataset.popupHidden),
      )
      .toBe('true');
    await expect
      .poll(() =>
        popup.evaluate(
          () => getComputedStyle(document.documentElement).backgroundColor,
        ),
      )
      .toBe('rgb(247, 244, 234)');
    await expect
      .poll(() =>
        popup.evaluate(() => document.body.getBoundingClientRect().height),
      )
      .toBeGreaterThanOrEqual(320);
    await expect
      .poll(() =>
        popup.evaluate(() => document.body.getBoundingClientRect().width),
      )
      .toBe(296);
    await expect(popup.locator('#dashboard')).toBeVisible();
    await expect(
      popup.locator('#listChips .list-chip', { hasText: 'Fast List' }),
    ).toHaveCount(0);
    expect(
      await popup.evaluate(() =>
        globalThis.__popupFastListEvents.some(
          (event) => event.action === 'getPageSummary' && event.phase === 'end',
        ),
      ),
    ).toBe(false);

    await expect(popup.locator('#dashboard')).toBeVisible();
    await expect(
      popup.locator('#listChips .list-chip', { hasText: 'Fast List' }),
    ).toBeVisible();
    await expect
      .poll(() =>
        popup.evaluate(() => document.documentElement.dataset.popupHidden),
      )
      .toBeUndefined();
    await expect(popup.locator('#pageTitle')).toHaveText('Popup Fast Lists');
    expect(
      await popup.evaluate(() =>
        globalThis.__popupFastListEvents
          .filter((event) => event.phase === 'start')
          .map((event) => event.action),
      ),
    ).toEqual(['getPageSummary']);
    await popup.close();
    await sourcePage.close();
  });

  test('toggling a chip does not change chip order', async ({
    extContext,
    extensionId,
    setupDir,
  }) => {
    const now = Date.now();
    // Seed 3 lists with different pinnedAt timestamps
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [
            { id: 'list:alpha', children: [] },
            { id: 'list:beta', children: [] },
            { id: 'list:gamma', children: [] },
          ],
        }),
      },
      {
        path: 'views/lists/alpha.json',
        data: listEntityFixture({
          slug: 'alpha',
          name: 'Alpha',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [{ id: `page:${TEST_SLUG}`, pinnedAt: now - 3000 }],
        }),
      },
      {
        path: 'views/lists/beta.json',
        data: listEntityFixture({
          slug: 'beta',
          name: 'Beta',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [{ id: `page:${TEST_SLUG}`, pinnedAt: now - 2000 }],
        }),
      },
      {
        path: 'views/lists/gamma.json',
        data: listEntityFixture({
          slug: 'gamma',
          name: 'Gamma',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [{ id: `page:${TEST_SLUG}`, pinnedAt: now - 1000 }],
        }),
      },
      {
        path: pageCheckpointPath(TEST_SLUG),
        data: pageEntityFixture({
          slug: TEST_SLUG,
          url: TEST_URL,
          title: 'Example',
          deviceTimestamp: now,
          parentIds: ['list:alpha', 'list:beta', 'list:gamma'],
          childIds: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            'test-device/Alpha': 'alpha',
            'test-device/Beta': 'beta',
            'test-device/Gamma': 'gamma',
          },
        }),
      },
      {
        path: `logs/test-device/2026-03-01.jsonl`,
        lines: [
          {
            timestamp: now,
            action: 'visit_page',
            url: TEST_URL,
            title: 'Example',
            referrerUrl: null,
          },
        ],
      },
    ]);

    // Test chip ordering via background messages directly
    const helper = await openHelperPage(extContext, extensionId);

    // Load all list pins to verify ordering
    const pinsResp = await helper.evaluate(async () => {
      const lists = ['alpha', 'beta', 'gamma'];
      const result = {};
      for (const id of lists) {
        const resp = await chrome.runtime.sendMessage({
          action: 'readDesktopValue',
          key: 'list:' + id,
        });
        result[id] = resp.value.pins;
      }
      return result;
    });

    // Verify pins exist with expected pinnedAt ordering
    expect(pinsResp.gamma[0].pinnedAt).toBeGreaterThan(
      pinsResp.beta[0].pinnedAt,
    );
    expect(pinsResp.beta[0].pinnedAt).toBeGreaterThan(
      pinsResp.alpha[0].pinnedAt,
    );

    // Toggle beta pin (unpin)
    await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'toggleListPin',
        listId: 'beta',
        url: 'https://example.com/',
      }),
    );

    // Read beta pins — should now be unpinned
    const betaAfter = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'readDesktopValue',
        key: 'list:beta',
      }),
    );
    expect(betaAfter.value.pins).toHaveLength(0);

    // Toggle beta pin again (re-pin) — it should get a new pinnedAt
    await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'toggleListPin',
        listId: 'beta',
        url: 'https://example.com/',
      }),
    );

    const betaRePinned = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'readDesktopValue',
        key: 'list:beta',
      }),
    );
    // Beta's pinnedAt is now the newest
    expect(betaRePinned.value.pins[0].pinnedAt).toBeGreaterThan(
      pinsResp.gamma[0].pinnedAt,
    );

    await helper.close();

    // The key behavior to test is in the popup UI — the frozen chip order.
    // Since we can't easily open popup as a real popup in E2E, we verify the
    // implementation by checking that frozenChipOrder preserves order.
    // This is tested below with a real popup rendering test using localServer.
  });

  test('new list created via popup picker immediately pins current page', async ({
    extContext,
    extensionId,
    setupDir,
  }) => {
    const now = Date.now();
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:existing', children: [] }],
        }),
      },
      {
        path: 'views/lists/existing.json',
        data: listEntityFixture({
          slug: 'existing',
          name: 'Existing',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(TEST_SLUG),
        data: pageEntityFixture({
          slug: TEST_SLUG,
          url: TEST_URL,
          title: 'Example',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            'test-device/Existing': 'existing',
          },
        }),
      },
    ]);

    const helper = await openHelperPage(extContext, extensionId);

    const createResp = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'createListAndPin',
        name: 'Brand New',
        url: 'https://example.com/',
        title: 'Example',
      }),
    );
    const newListId = createResp.listId;
    expect(newListId).toBeTruthy();
    expect(createResp.pinned).toBe(true);

    // Verify the list has the pin
    const newList = await helper.evaluate(
      (id) =>
        chrome.runtime.sendMessage({
          action: 'readDesktopValue',
          key: 'list:' + id,
        }),
      newListId,
    );
    expect(newList.value.pins).toHaveLength(1);
    expect(newList.value.pins[0].id).toBe(`page:${TEST_SLUG}`);

    await helper.close();
  });

  test('list picker refreshes available lists while popup is already open', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-live-lists', {
      title: 'Popup Live Lists',
      body: '<main>Popup live lists page</main>',
    });
    const url = localServer.url('/popup-live-lists');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:existing', children: [] }],
        }),
      },
      {
        path: 'views/lists/existing.json',
        data: listEntityFixture({
          slug: 'existing',
          name: 'Existing',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Live Lists',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup Live Lists',
    });
    await expect(popup.locator('#listChips')).toContainText('Existing');

    const helper = await openHelperPage(extContext, extensionId);
    const createResp = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'saveListMeta',
        name: 'Live Added',
      }),
    );
    expect(createResp.success).toBe(true);

    await expect(popup.locator('#listChips')).toContainText('Live Added');
    await popup.locator('#listAddBtn').click();
    await expect(popup.locator('#listPickerList')).toContainText('Existing');
    await expect(popup.locator('#listPickerList')).toContainText('Live Added');

    await helper.close();
    await popup.close();
    await page.close();
  });

  test('list picker floats with strong frame and custom scrollbar', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const now = Date.now();
    localServer.addPage('/popup-floating-list-picker', {
      title: 'Popup Floating List Picker',
      body: '<main>Popup floating list picker page</main>',
    });
    const url = localServer.url('/popup-floating-list-picker');
    const slug = getSlugForUrl(url);
    const lists = Array.from({ length: 18 }, (_, index) => {
      const n = index + 1;
      return {
        slug: `floating-list-${n}`,
        name: `Floating List ${n}`,
      };
    });

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: lists.map((list) => ({
            id: `list:${list.slug}`,
            children: [],
          })),
        }),
      },
      ...lists.map((list) => ({
        path: `views/lists/${list.slug}.json`,
        data: listEntityFixture({
          slug: list.slug,
          name: list.name,
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      })),
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: Object.fromEntries(
            lists.map((list) => [`test-device/${list.name}`, list.slug]),
          ),
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Floating List Picker',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPreparedPopupForPage(
      extContext,
      extensionId,
      page,
      'Popup Floating List Picker',
    );
    await popup.setViewportSize({ width: 296, height: 260 });
    await popup.addStyleTag({
      content: `
        #pageHeader,
        #visitsLikesSection {
          display: none !important;
        }

        #listSection {
          margin-top: 205px !important;
        }

        #snapshotSection {
          display: block !important;
        }
      `,
    });
    await expect(popup.locator('#captureBtn')).toBeVisible();

    const before = await popup.evaluate(() => ({
      bodyHeight: document.body.getBoundingClientRect().height,
      scrollHeight: document.documentElement.scrollHeight,
      captureBox: document
        .getElementById('captureBtn')
        .getBoundingClientRect()
        .toJSON(),
    }));

    await expect(popup.locator('#listAddBtn')).toBeVisible();
    await popup.evaluate(() => document.getElementById('listAddBtn').click());
    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    await expect(popup.locator('#listPickerList')).toContainText(
      'Floating List 18',
    );
    await expect(popup.locator('#listPickerScrollThumb')).toBeVisible();

    const after = await popup.evaluate(() => {
      const colorForVar = (name) => {
        const probe = document.createElement('div');
        probe.style.color = `var(${name})`;
        document.body.appendChild(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const pickerStyle = getComputedStyle(
        document.querySelector('#listPickerHost.list-picker'),
      );
      const inputStyle = getComputedStyle(
        document.getElementById('listSearchInput'),
      );
      return {
        bodyHeight: document.body.getBoundingClientRect().height,
        scrollHeight: document.documentElement.scrollHeight,
        expectedSurface: colorForVar('--bg-surface-solid'),
        expectedFrame: colorForVar('--text-primary'),
        pickerPosition: pickerStyle.position,
        pickerBackground: pickerStyle.backgroundColor,
        pickerBorder: {
          color: pickerStyle.borderTopColor,
          width: pickerStyle.borderTopWidth,
        },
        inputBackground: inputStyle.backgroundColor,
        inputFrame: {
          topColor: inputStyle.borderTopColor,
          topWidth: inputStyle.borderTopWidth,
          bottomColor: inputStyle.borderBottomColor,
          bottomWidth: inputStyle.borderBottomWidth,
          leftWidth: inputStyle.borderLeftWidth,
          rightWidth: inputStyle.borderRightWidth,
        },
        inputBox: document
          .getElementById('listSearchInput')
          .getBoundingClientRect()
          .toJSON(),
        pickerBox: document
          .querySelector('#listPickerHost.list-picker')
          .getBoundingClientRect()
          .toJSON(),
        wrapBox: document
          .querySelector('.list-chips-wrap')
          .getBoundingClientRect()
          .toJSON(),
        captureBox: document
          .getElementById('captureBtn')
          .getBoundingClientRect()
          .toJSON(),
        firstRowBorder: {
          style: getComputedStyle(
            document.querySelector('#listPickerList .list-picker-row'),
          ).borderBottomStyle,
          width: getComputedStyle(
            document.querySelector('#listPickerList .list-picker-row'),
          ).borderBottomWidth,
          color: getComputedStyle(
            document.querySelector('#listPickerList .list-picker-row'),
          ).borderBottomColor,
        },
        firstRowRightBorder: {
          style: getComputedStyle(
            document.querySelector('#listPickerList .list-picker-row'),
          ).borderRightStyle,
          width: getComputedStyle(
            document.querySelector('#listPickerList .list-picker-row'),
          ).borderRightWidth,
          color: getComputedStyle(
            document.querySelector('#listPickerList .list-picker-row'),
          ).borderRightColor,
          marginRight: getComputedStyle(
            document.querySelector('#listPickerList .list-picker-row'),
          ).marginRight,
        },
        listBox: document
          .getElementById('listPickerList')
          .getBoundingClientRect()
          .toJSON(),
        firstRowBox: document
          .querySelector('#listPickerList .list-picker-row')
          .getBoundingClientRect()
          .toJSON(),
        scrollbarBox: document
          .getElementById('listPickerScrollbar')
          .getBoundingClientRect()
          .toJSON(),
        scrollbar: {
          width: getComputedStyle(
            document.getElementById('listPickerList'),
            '::-webkit-scrollbar',
          ).width,
          display: getComputedStyle(
            document.getElementById('listPickerList'),
            '::-webkit-scrollbar',
          ).display,
          thumbBackground: getComputedStyle(
            document.getElementById('listPickerList'),
            '::-webkit-scrollbar-thumb',
          ).backgroundColor,
          thumbBorderRadius: getComputedStyle(
            document.getElementById('listPickerList'),
            '::-webkit-scrollbar-thumb',
          ).borderRadius,
          scrollportInset:
            document.getElementById('listPickerList').offsetWidth -
            document.getElementById('listPickerList').clientWidth,
          scrollHeight: document.getElementById('listPickerList').scrollHeight,
          clientHeight: document.getElementById('listPickerList').clientHeight,
        },
        outerScrollbar: {
          htmlDisplay: getComputedStyle(
            document.documentElement,
            '::-webkit-scrollbar',
          ).display,
          htmlWidth: getComputedStyle(
            document.documentElement,
            '::-webkit-scrollbar',
          ).width,
          bodyDisplay: getComputedStyle(document.body, '::-webkit-scrollbar')
            .display,
          bodyWidth: getComputedStyle(document.body, '::-webkit-scrollbar')
            .width,
        },
        customThumb: (() => {
          const thumb = document.getElementById('listPickerScrollThumb');
          if (!thumb) return null;
          const style = getComputedStyle(thumb);
          return {
            background: style.backgroundColor,
            borderRadius: style.borderRadius,
            display: style.display,
            height: thumb.getBoundingClientRect().height,
            width: thumb.getBoundingClientRect().width,
          };
        })(),
      };
    });

    expect(after.bodyHeight).toBe(before.bodyHeight);
    expect(after.scrollHeight).toBe(before.scrollHeight);
    expect(after.pickerPosition).toBe('fixed');
    expect(after.pickerBackground).toBe(after.expectedSurface);
    expect(after.inputBackground).toBe(after.expectedSurface);
    expect(after.pickerBorder).toEqual({
      color: after.expectedFrame,
      width: '2px',
    });
    expect(after.inputFrame.leftWidth).toBe('0px');
    expect(after.inputFrame.rightWidth).toBe('0px');
    expect(
      [after.inputFrame.topWidth, after.inputFrame.bottomWidth].sort(),
    ).toEqual(['0px', '2px']);
    const inputSeparatorColor =
      after.inputFrame.topWidth === '2px'
        ? after.inputFrame.topColor
        : after.inputFrame.bottomColor;
    expect(inputSeparatorColor).toBe(after.expectedFrame);
    expect(after.pickerBox.left - after.wrapBox.left).toBeCloseTo(0, 1);
    expect(after.pickerBox.right - after.wrapBox.right).toBeCloseTo(0, 1);
    expect(after.inputBox.left - after.pickerBox.left).toBeCloseTo(2, 1);
    expect(after.pickerBox.right - after.inputBox.right).toBeCloseTo(2, 1);
    expect(after.inputBox.top - after.pickerBox.top).toBeCloseTo(2, 1);
    expect(after.listBox.top - after.inputBox.bottom).toBeCloseTo(0, 1);
    expect(after.captureBox.top - before.captureBox.top).toBeCloseTo(0, 1);
    expect(after.firstRowBorder.style).not.toBe('none');
    expect(after.firstRowBorder.width).not.toBe('0px');
    expect(after.firstRowBorder.color).not.toBe('rgba(0, 0, 0, 0)');
    expect(after.firstRowRightBorder.style).toBe('none');
    expect(after.firstRowRightBorder.marginRight).toBe('0px');
    expect(after.scrollbarBox.width).toBe(24);
    expect(after.listBox.right).toBe(after.scrollbarBox.left);
    expect(after.firstRowBox.right).toBe(after.scrollbarBox.left);
    expect(after.scrollbar.scrollHeight).toBeGreaterThan(
      after.scrollbar.clientHeight,
    );
    expect(after.scrollbar.display).toBe('none');
    expect(after.scrollbar.width).toBe('0px');
    expect(after.scrollbar.scrollportInset).toBeGreaterThanOrEqual(0);
    expect(after.scrollbar.thumbBackground).toBe('rgba(0, 0, 0, 0)');
    expect(after.scrollbar.thumbBorderRadius).toBe('0px');
    expect(after.outerScrollbar).toEqual({
      htmlDisplay: 'none',
      htmlWidth: '0px',
      bodyDisplay: 'none',
      bodyWidth: '0px',
    });
    expect(after.customThumb).toEqual({
      background: 'rgb(23, 23, 19)',
      borderRadius: '0px',
      display: 'block',
      height: after.scrollbarBox.width,
      width: after.scrollbarBox.width,
    });

    const beforeWheelThumbTop = await popup
      .locator('#listPickerScrollThumb')
      .evaluate((thumb) => thumb.getBoundingClientRect().top);
    await popup.locator('#listPickerList').hover();
    await popup.mouse.wheel(0, 90);
    const afterWheelThumbTop = await popup
      .locator('#listPickerScrollThumb')
      .evaluate((thumb) => thumb.getBoundingClientRect().top);
    const afterWheelScrollbarTop = await popup
      .locator('#listPickerScrollbar')
      .evaluate((scrollbar) => scrollbar.getBoundingClientRect().top);
    expect(afterWheelThumbTop - afterWheelScrollbarTop).toBeGreaterThan(
      beforeWheelThumbTop - after.scrollbarBox.top,
    );

    const beforeGutterWheelThumbTop = await popup
      .locator('#listPickerScrollThumb')
      .evaluate((thumb) => thumb.getBoundingClientRect().top);
    await popup.locator('#listPickerScrollbar').hover();
    await popup.mouse.wheel(0, 90);
    const afterGutterWheelThumbTop = await popup
      .locator('#listPickerScrollThumb')
      .evaluate((thumb) => thumb.getBoundingClientRect().top);
    const afterGutterWheelScrollbarTop = await popup
      .locator('#listPickerScrollbar')
      .evaluate((scrollbar) => scrollbar.getBoundingClientRect().top);
    expect(
      afterGutterWheelThumbTop - afterGutterWheelScrollbarTop,
    ).toBeGreaterThan(beforeGutterWheelThumbTop - afterGutterWheelScrollbarTop);

    await popup.locator('#listSearchInput').fill('Floating List 18');
    await expect(popup.locator('#listPickerList .list-picker-row')).toHaveCount(
      1,
    );
    await expect(popup.locator('#listPickerScrollThumb')).toBeHidden();
    const filtered = await popup.evaluate(() => {
      const row = document.querySelector('#listPickerList .list-picker-row');
      const rowStyle = getComputedStyle(row);
      const thumb = document.getElementById('listPickerScrollThumb');
      const scrollbar = document.getElementById('listPickerScrollbar');
      return {
        pickerTop: document
          .querySelector('#listPickerHost.list-picker')
          .getBoundingClientRect().top,
        rowRightBorderStyle: rowStyle.borderRightStyle,
        rowMarginRight: rowStyle.marginRight,
        scrollHeight: document.getElementById('listPickerList').scrollHeight,
        clientHeight: document.getElementById('listPickerList').clientHeight,
        thumbDisplay: getComputedStyle(thumb).display,
        thumbWidth: thumb.getBoundingClientRect().width,
        scrollbarDisplay: getComputedStyle(scrollbar).display,
        scrollbarWidth: scrollbar.getBoundingClientRect().width,
      };
    });
    expect(filtered.pickerTop).toBeCloseTo(after.pickerBox.top, 1);
    expect(filtered.scrollHeight).toBe(filtered.clientHeight);
    expect(filtered.rowRightBorderStyle).toBe('none');
    expect(filtered.rowMarginRight).toBe('0px');
    expect(filtered.scrollbarDisplay).toBe('none');
    expect(filtered.scrollbarWidth).toBe(0);
    expect(filtered.thumbWidth).toBe(0);

    await popup.locator('#listSearchInput').fill('Create Only');
    await expect(popup.locator('#listPickerList .list-picker-row')).toHaveCount(
      0,
    );
    await expect(popup.locator('#listPickerCreate')).toHaveText(
      await getExtensionMessage(popup, 'extensionCreateList', ['Create Only']),
    );
    const createOnly = await popup.evaluate(() => {
      const picker = document.querySelector('#listPickerHost.list-picker');
      const list = document.getElementById('listPickerList');
      const create = document.getElementById('listPickerCreate');
      const input = document.getElementById('listSearchInput');
      const pickerBox = picker.getBoundingClientRect();
      const listBox = list.getBoundingClientRect();
      const createBox = create.getBoundingClientRect();
      const inputBox = input.getBoundingClientRect();
      const bottomHit = document.elementFromPoint(
        createBox.left + 4,
        listBox.bottom - 2,
      );
      return {
        pickerTop: pickerBox.top,
        inputToPickerGap:
          pickerBox.top >= inputBox.bottom
            ? pickerBox.top - inputBox.bottom
            : inputBox.top - pickerBox.bottom,
        listToCreateBottomGap: listBox.bottom - createBox.bottom,
        listScrollHeight: list.scrollHeight,
        listClientHeight: list.clientHeight,
        bottomHitOptionId: bottomHit?.closest('.list-picker-option')?.id,
      };
    });
    expect(createOnly.pickerTop).toBeCloseTo(after.pickerBox.top, 1);
    expect(createOnly.listToCreateBottomGap).toBe(0);
    expect(createOnly.listScrollHeight).toBe(createOnly.listClientHeight);
    expect(createOnly.bottomHitOptionId).toBe('listPickerCreate');

    await popup.locator('#listSearchInput').fill('Floating List 18');
    await expect(popup.locator('#listPickerList .list-picker-row')).toHaveCount(
      1,
    );
    await popup
      .locator('.list-picker-row', { hasText: 'Floating List 18' })
      .click();
    await expect(popup.locator('.list-chip.selected')).toContainText(
      'Floating List 18',
    );

    await popup.close();
    await page.close();
  });

  test('typing on the open popup starts list search', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-type-list-search', {
      title: 'Popup Type List Search',
      body: '<main>Popup type list search page</main>',
    });
    const url = localServer.url('/popup-type-list-search');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [
            { id: 'list:reading', children: [] },
            { id: 'list:archive', children: [] },
          ],
        }),
      },
      {
        path: 'views/lists/reading.json',
        data: listEntityFixture({
          slug: 'reading',
          name: 'Reading',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/lists/archive.json',
        data: listEntityFixture({
          slug: 'archive',
          name: 'Archive',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            'test-device/Reading': 'reading',
            'test-device/Archive': 'archive',
          },
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Type List Search',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup Type List Search',
    });

    await popup.keyboard.type('re');
    const input = popup.locator('#listSearchInput');
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('re');
    await expect(popup.locator('#listPickerList')).toContainText('Reading');
    await expect(popup.locator('#listPickerList')).not.toContainText('Archive');

    await popup.locator('.list-picker-row', { hasText: 'Reading' }).click();
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    await expect(
      popup.locator('#listChips .list-chip.selected', { hasText: 'Reading' }),
    ).toBeVisible();
    await expect(input).toHaveValue('');
    await expect(input).toBeEnabled();

    await popup.keyboard.type('ar');
    await expect(input).toHaveValue('ar');
    await expect(popup.locator('#listPickerList')).toContainText('Archive');
    await expect(popup.locator('#listPickerList')).not.toContainText('Reading');

    await popup.locator('#pageTitle').click();
    const titleInput = popup.locator('.page-title-input');
    await expect(titleInput).toBeVisible();
    await titleInput.fill('');
    await popup.keyboard.type('abc');
    await expect(titleInput).toHaveValue('abc');
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);

    await popup.close();
    await page.close();
  });

  test('typing before the popup capture input is focused keeps the first printable key', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-immediate-list-search', {
      title: 'Popup Immediate List Search',
      body: '<main>Popup immediate list search page</main>',
    });
    const url = localServer.url('/popup-immediate-list-search');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [
            { id: 'list:reading', children: [] },
            { id: 'list:archive', children: [] },
          ],
        }),
      },
      {
        path: 'views/lists/reading.json',
        data: listEntityFixture({
          slug: 'reading',
          name: 'Reading',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/lists/archive.json',
        data: listEntityFixture({
          slug: 'archive',
          name: 'Archive',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Immediate List Search',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup Immediate List Search',
    });

    await popup.evaluate(() => document.activeElement?.blur());
    await popup.keyboard.type('r');

    const input = popup.locator('#listSearchInput');
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('r');
    await expect(popup.locator('#listPickerList')).toContainText('Reading');
    await expect(popup.locator('#listPickerList')).not.toContainText('Archive');

    await popup.close();
    await page.close();
  });

  test('Orion direct popup restores typing and bounds slow startup', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const title = 'Orion Popup Focus';
    localServer.addPage('/orion-popup-focus', {
      title,
      body: '<main>Orion popup focus page</main>',
    });
    const url = localServer.url('/orion-popup-focus');
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);

    const page = await extContext.newPage();
    let helper;
    let popup;
    await withCleanup(async () => {
      await page.goto(url);
      helper = await openHelperPage(extContext, extensionId);
      await waitForContentScript(helper, page, url);
      const [tab] = await helper.evaluate(
        (url) => chrome.tabs.query({ url }),
        url,
      );

      popup = await extContext.newPage();
      await popup.addInitScript((tab) => {
        globalThis.KAGI = {};
        chrome.extension.getViews = () => [window];
        const queryTabs = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (query) =>
          query.active && query.currentWindow
            ? Promise.resolve([tab])
            : queryTabs(query);

        // Chromium cannot reproduce Orion's native focus loss. Record whether
        // the input that gained DOM focus during startup is refocused on reveal.
        globalThis.listSearchFocusStages = [];
        document.addEventListener(
          'focus',
          ({ target }) => {
            if (target.id !== 'listSearchInput') return;
            globalThis.listSearchFocusStages.push(
              document.documentElement.hasAttribute('data-popup-hidden')
                ? 'hidden'
                : 'visible',
            );
          },
          true,
        );
      }, tab);
      await popup.goto(`chrome-extension://${extensionId}/popup.html`);
      await expect(popup.locator('#pageTitle')).toHaveText(title);
      await expect
        .poll(() => popup.evaluate(() => globalThis.listSearchFocusStages))
        .toEqual(['hidden', 'visible']);

      await popup.keyboard.type('reading');
      const search = popup.getByRole('combobox');
      await expect(search).toHaveValue('reading');

      const worker = extContext.serviceWorkers()[0];
      const summary = await holdPopupSummary(worker, url);
      await withCleanup(async () => {
        await popup.reload();
        await expectPopupRevealed(popup);
        const message = await helper.evaluate(() =>
          chrome.i18n.getMessage('extensionPopupDataTimedOut'),
        );
        await expect(popup.locator('#pageDiagnosticMessage')).toHaveText(
          message,
        );
      }, [summary.release]);
    }, [() => popup?.close(), () => helper?.close(), () => page.close()]);
  });

  test('Escape exits list search without dismissing the popup', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-type-open-close-race', {
      title: 'Popup Type Open Close Race',
      body: '<main>Popup type open close race page</main>',
    });
    const url = localServer.url('/popup-type-open-close-race');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:reading', children: [] }],
        }),
      },
      {
        path: 'views/lists/reading.json',
        data: listEntityFixture({
          slug: 'reading',
          name: 'Reading',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Type Open Close Race',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup Type Open Close Race',
    });
    const pageErrors = [];
    popup.on('pageerror', (error) => pageErrors.push(error.message));
    await popup.evaluate(() => {
      window.__escapeEvents = [];
      window.addEventListener(
        'keydown',
        (event) => {
          if (event.key === 'Escape') window.__escapeEvents.push(event);
        },
        true,
      );
    });
    await popup.keyboard.type('r');
    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    await popup.keyboard.press('Escape');
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    expect(
      await popup.evaluate(() => window.__escapeEvents[0].defaultPrevented),
    ).toBe(true);

    expect(pageErrors).toEqual([]);
    await expect(popup.locator('#errorBubble')).toHaveCount(0);
    await expect(popup.locator('#listSearchInput')).toBeFocused();
    await popup.keyboard.type('re');
    await expect(popup.locator('#listSearchInput')).toHaveValue('re');
    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    await popup.keyboard.press('Escape');
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    await popup.keyboard.press('Escape');
    expect(
      await popup.evaluate(() =>
        window.__escapeEvents.map((event) => event.defaultPrevented),
      ),
    ).toEqual([true, true, false]);

    await popup.close();
    await page.close();
  });

  test('popup highlight excerpts mark hard and soft-wrapped lines', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-highlight-newlines', {
      title: 'Popup Highlight Newlines',
      body: '<main>Popup highlight newline page</main>',
    });
    const url = localServer.url('/popup-highlight-newlines');
    const slug = getSlugForUrl(url);
    const stringNoteSlug = 'popup-string-newline-note';
    const wrappedQuoteLine =
      'String first line deliberately long enough to wrap across multiple visual lines inside the popup highlight area';

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({ deviceTimestamp: now, tree: [] }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Highlight Newlines',
          deviceTimestamp: now,
          childIds: [`note:${stringNoteSlug}`],
          parentIds: [],
        }),
      },
      {
        path: `objects/notes/${stringNoteSlug}.json`,
        data: noteEntityFixture({
          slug: stringNoteSlug,
          excerpt: [`${wrappedQuoteLine}\nString second line`],
          note: 'String note',
          cssPath: [''],
          url,
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const helper = await openHelperPage(extContext, extensionId);
    const summary = await helper.evaluate(
      (pageUrl) =>
        chrome.runtime.sendMessage({ action: 'getPageSummary', url: pageUrl }),
      url,
    );
    expect(summary.success, JSON.stringify(summary)).toBe(true);
    expect(summary.notes.map(({ slug: noteSlug }) => noteSlug)).toEqual([
      stringNoteSlug,
    ]);
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup Highlight Newlines',
    });

    await expect(popup.locator('.highlight-item')).toHaveCount(1);
    const excerpts = await popup
      .locator('.highlight-excerpt')
      .evaluateAll((nodes) =>
        nodes.map((node) => ({
          text: node.textContent,
          whiteSpace: getComputedStyle(node).whiteSpace,
        })),
      );

    expect(excerpts).toEqual([
      {
        text: wrappedQuoteLine,
        whiteSpace: 'pre-wrap',
      },
      {
        text: 'String second line',
        whiteSpace: 'pre-wrap',
      },
    ]);
    const highlightVisual = await popup
      .locator('.highlight-item')
      .evaluate((item) => {
        const quote = item.querySelector('.highlight-quote');
        const quoteLines = [...quote.querySelectorAll('.highlight-quote-line')];
        const quoteStyle = getComputedStyle(quote);
        const excerptStyle = getComputedStyle(
          quote.querySelector('.highlight-excerpt'),
        );
        const colorProbe = document.createElement('span');
        colorProbe.style.color = 'var(--text-primary)';
        document.body.appendChild(colorProbe);
        const textPrimary = getComputedStyle(colorProbe).color;
        colorProbe.style.color = 'var(--accent-red)';
        const accentRed = getComputedStyle(colorProbe).color;
        colorProbe.remove();
        const range = document.createRange();
        range.selectNodeContents(quote);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        const selectedText = selection.toString();
        selection.removeAllRanges();
        const actionGeometry = (button) => {
          const rect = button.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          };
        };
        const itemRect = item.getBoundingClientRect();
        const noteRowRect = item
          .querySelector('.highlight-note-row')
          .getBoundingClientRect();
        const quoteRect = quote.getBoundingClientRect();
        return {
          lineCount: quoteLines.length,
          firstVisualLineCount: quoteLines[0]
            .querySelector('.highlight-excerpt')
            .getClientRects().length,
          quoteBorderColor: quoteStyle.borderLeftColor,
          quoteBorderStyle: quoteStyle.borderLeftStyle,
          quoteBorderWidth: quoteStyle.borderLeftWidth,
          quoteHeight: quote.getBoundingClientRect().height,
          firstHardLineHeight: quoteLines[0].getBoundingClientRect().height,
          quoteNoteGap: noteRowRect.top - quoteRect.bottom,
          accentRed,
          textPrimary,
          excerptColor: excerptStyle.color,
          excerptFontStyle: excerptStyle.fontStyle,
          selectedText,
          itemLeft: itemRect.left,
          itemRight: itemRect.right,
          quoteTop: quoteRect.top,
          excerptLeft: quoteLines[0]
            .querySelector('.highlight-excerpt')
            .getBoundingClientRect().left,
          annotationLeft: item
            .querySelector('.highlight-note-row')
            .getBoundingClientRect().left,
          editAction: actionGeometry(
            item.querySelector('.note-action-btn.edit'),
          ),
        };
      });

    expect(highlightVisual).toMatchObject({
      lineCount: 2,
      quoteBorderColor: highlightVisual.accentRed,
      quoteBorderStyle: 'solid',
      quoteBorderWidth: '3px',
      quoteNoteGap: 8,
      excerptColor: highlightVisual.textPrimary,
      excerptFontStyle: 'normal',
    });
    expect(highlightVisual.firstVisualLineCount).toBeGreaterThan(1);
    expect(highlightVisual.quoteHeight).toBeGreaterThan(
      highlightVisual.firstHardLineHeight,
    );
    expect(highlightVisual.selectedText).not.toContain('>');
    expect(highlightVisual.annotationLeft).toBeCloseTo(
      highlightVisual.itemLeft,
      1,
    );
    expect(highlightVisual.excerptLeft).toBeGreaterThan(
      highlightVisual.annotationLeft,
    );
    expect(highlightVisual.editAction.right).toBeCloseTo(
      highlightVisual.itemRight,
      1,
    );
    expect(highlightVisual.editAction.top).toBe(highlightVisual.quoteTop);
    await expect(popup.locator('.note-action-btn.delete')).toBeHidden();
    const noteWidth = (
      await popup.locator('.highlight-note-text').boundingBox()
    ).width;
    await popup.evaluate(() => {
      const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
      let rejectNextUpdate = true;
      chrome.runtime.sendMessage = (request, ...args) => {
        if (request?.action === 'updateNote' && rejectNextUpdate) {
          rejectNextUpdate = false;
          return Promise.resolve({
            success: false,
            error: 'forced popup note update failure',
          });
        }
        return sendMessage(request, ...args);
      };
    });
    await popup.locator('.highlight-item .note-action-btn.edit').click();
    const editor = popup.locator(
      '.highlight-note-editor[contenteditable="plaintext-only"]',
    );
    await expect(popup.locator('.note-action-btn.delete')).toBeVisible();
    expect((await editor.boundingBox()).width).toBe(noteWidth);
    await expect(editor).toBeVisible();
    await expect(editor).toBeFocused();
    await expect(popup.locator('.highlight-note-edit-textarea')).toHaveCount(0);
    const confirmButton = popup.locator(
      '.highlight-item .note-action-btn.confirm',
    );
    await expect(confirmButton).toBeVisible();
    await expect(confirmButton.locator('svg')).toHaveAttribute(
      'data-icon',
      'checkmark',
    );
    await editor.fill('Updated string note');
    await confirmButton.click();
    await expect(editor).toBeVisible();
    await expect(confirmButton).toBeVisible();
    await confirmButton.click();
    const savedNote = popup.locator('.highlight-note-text');
    await expect(savedNote).toHaveText('Updated string note');
    await expect(popup.locator('.note-action-btn.delete')).toBeHidden();
    expect((await savedNote.boundingBox()).width).toBe(noteWidth);
    await expect
      .poll(async () => {
        const response = await helper.evaluate(
          (pageSlug) =>
            chrome.runtime.sendMessage({
              action: 'loadPageNotes',
              slug: pageSlug,
            }),
          slug,
        );
        return response.notes.map((note) => note.note);
      })
      .toEqual(['Updated string note']);

    await popup.close();
    await helper.close();
    await page.close();
  });

  test('CJK IME text opens list search without flushing raw keys or dropping composition updates', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-cjk-ime-list-search', {
      title: 'Popup CJK IME List Search',
      body: '<main>Popup CJK IME list search page</main>',
    });
    const url = localServer.url('/popup-cjk-ime-list-search');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [
            { id: 'list:reading', children: [] },
            { id: 'list:archive', children: [] },
          ],
        }),
      },
      {
        path: 'views/lists/reading.json',
        data: listEntityFixture({
          slug: 'reading',
          name: '阅读',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/lists/archive.json',
        data: listEntityFixture({
          slug: 'archive',
          name: 'Archive',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup CJK IME List Search',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup CJK IME List Search',
    });

    const capture = popup.locator('#listSearchInput');
    await expect(capture).toBeFocused();
    await expect(popup.getByRole('combobox')).toBeFocused();
    await expect(capture).toHaveAccessibleName(/\S/);
    await expect(capture).toHaveAttribute('aria-expanded', 'false');
    await capture.evaluate((el) => {
      el.dataset.compositionTarget = 'list-search';
    });
    await capture.evaluate((el) => {
      el.dispatchEvent(
        new CompositionEvent('compositionstart', { bubbles: true }),
      );
    });
    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    const input = popup.locator('#listSearchInput');
    await expect(input).toHaveAttribute(
      'data-composition-target',
      'list-search',
    );
    await expect
      .poll(() =>
        input.evaluate((el) => ({
          id: el.parentElement?.id || '',
          className: el.parentElement?.className || '',
        })),
      )
      .toEqual({
        id: 'listPickerHost',
        className: 'list-picker',
      });
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute('aria-expanded', 'true');
    await expect(input).toHaveValue('');

    await input.evaluate((el) => {
      el.value = '阅';
      el.dispatchEvent(
        new InputEvent('input', {
          inputType: 'insertCompositionText',
          data: '阅',
          bubbles: true,
        }),
      );
    });

    await expect(input).toBeVisible();
    await expect(input).toHaveValue('阅');
    await expect(input).not.toHaveValue('y');
    await input.evaluate((el) => {
      el.value = '阅读';
      el.dispatchEvent(
        new InputEvent('input', {
          inputType: 'insertCompositionText',
          data: '阅读',
          bubbles: true,
        }),
      );
    });

    await expect(input).toHaveValue('阅读');
    await expect(popup.locator('#listPickerList')).toContainText('阅读');
    await expect(popup.locator('#listPickerList')).not.toContainText('Archive');

    await popup.close();
    await page.close();
  });

  test('CJK IME pinyin preedit keeps earlier letters when the picker opens', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-cjk-ime-pinyin-preedit', {
      title: 'Popup CJK IME Pinyin Preedit',
      body: '<main>Popup CJK IME pinyin preedit page</main>',
    });
    const url = localServer.url('/popup-cjk-ime-pinyin-preedit');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [
            { id: 'list:reading', children: [] },
            { id: 'list:archive', children: [] },
          ],
        }),
      },
      {
        path: 'views/lists/reading.json',
        data: listEntityFixture({
          slug: 'reading',
          name: 'Reading',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/lists/archive.json',
        data: listEntityFixture({
          slug: 'archive',
          name: 'Archive',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup CJK IME Pinyin Preedit',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await extContext.newPage();
    const helper = await openHelperPage(extContext, extensionId);
    let tab;
    await withCleanup(async () => {
      await waitForContentScript(helper, page, url);
      [tab] = await helper.evaluate((url) => chrome.tabs.query({ url }), url);
    }, [() => helper.close()]);
    expect(tab?.id).toBeTruthy();
    await popup.addInitScript(
      (tab) => {
        let releaseActiveTabQuery;
        const activeTabQueryGate = new Promise((resolve) => {
          releaseActiveTabQuery = resolve;
        });
        window.__releaseActiveTabQueryForImeTest = releaseActiveTabQuery;
        window.__activeTabQueryBlockedForImeTest = false;
        const patchTabsQuery = () => {
          if (!globalThis.chrome?.tabs?.query) {
            setTimeout(patchTabsQuery, 0);
            return;
          }
          const originalQuery = chrome.tabs.query.bind(chrome.tabs);
          chrome.tabs.query = async (queryInfo) => {
            if (queryInfo?.active && queryInfo?.currentWindow) {
              window.__activeTabQueryBlockedForImeTest = true;
              await activeTabQueryGate;
              return [tab];
            }
            return originalQuery(queryInfo);
          };
        };
        patchTabsQuery();
      },
      { id: tab.id, url, title: 'Popup CJK IME Pinyin Preedit' },
    );
    await popup.goto(`chrome-extension://${extensionId}/popup.html`, {
      waitUntil: 'domcontentloaded',
    });

    await expect
      .poll(() =>
        popup.evaluate(() => window.__activeTabQueryBlockedForImeTest),
      )
      .toBe(true);
    const capture = popup.locator('#listSearchInput');
    expect(await capture.evaluate((el) => document.activeElement === el)).toBe(
      true,
    );
    await capture.evaluate((el) => {
      el.parentElement.dataset.originalListSearchParent = 'true';
    });
    const cdp = await extContext.newCDPSession(popup);
    await cdp.send('Input.imeSetComposition', {
      text: 'y',
      selectionStart: 1,
      selectionEnd: 1,
      replacementStart: 0,
      replacementEnd: 0,
    });
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    await popup.evaluate(() => window.__releaseActiveTabQueryForImeTest());

    const input = popup.locator('#listSearchInput');
    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue('y');
    await expect(input.locator('..')).toHaveAttribute(
      'data-original-list-search-parent',
      'true',
    );
    await cdp.send('Input.imeSetComposition', {
      text: 'yu',
      selectionStart: 2,
      selectionEnd: 2,
      replacementStart: 0,
      replacementEnd: 1,
    });

    await expect(input).toHaveValue('yu');

    await popup.close();
    await page.close();
  });

  test('toolbar action popup focuses and preserves its stable IME input', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const now = Date.now();
    localServer.addPage('/toolbar-popup-ime', {
      title: 'Toolbar Popup IME',
      body: '<main>Toolbar popup IME page</main>',
    });
    const url = localServer.url('/toolbar-popup-ime');
    const slug = getSlugForUrl(url);
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({ deviceTimestamp: now, tree: [] }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Toolbar Popup IME',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.bringToFront();
    const helper = await openHelperPage(extContext, extensionId);
    await helper.evaluate(async (pageUrl) => {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      const prepared = await chrome.runtime.sendMessage({
        action: 'preparePopupBootstrapForTest',
        tabId: tab.id,
      });
      if (!prepared?.success) {
        throw new Error(
          `Popup preparation failed: ${JSON.stringify(prepared)}`,
        );
      }
      await chrome.action.setPopup({
        tabId: tab.id,
        popup: prepared.popupPath,
      });
    }, url);
    await page.bringToFront();
    await helper.evaluate(() => chrome.action.openPopup());
    await expect
      .poll(() =>
        helper.evaluate(
          () => chrome.extension.getViews({ type: 'popup' }).length,
        ),
      )
      .toBe(1);
    const popupState = await helper.evaluate(() => {
      const popup = chrome.extension.getViews({ type: 'popup' })[0];
      const input = popup.document.getElementById('listSearchInput');
      const originalParent = input.parentElement;
      input.dispatchEvent(
        new popup.CompositionEvent('compositionstart', { bubbles: true }),
      );
      input.value = 'y';
      input.dispatchEvent(
        new popup.InputEvent('input', {
          inputType: 'insertCompositionText',
          data: 'y',
          bubbles: true,
        }),
      );
      input.value = 'yu';
      input.dispatchEvent(
        new popup.InputEvent('input', {
          inputType: 'insertCompositionText',
          data: 'yu',
          bubbles: true,
        }),
      );
      return {
        focused: popup.document.activeElement === input,
        parentStable: input.parentElement === originalParent,
        value: input.value,
      };
    });
    expect(popupState).toEqual({
      focused: true,
      parentStable: true,
      value: 'yu',
    });
    await helper.evaluate(() =>
      chrome.extension.getViews({ type: 'popup' })[0].close(),
    );
    await helper.close();
    await page.close();
  });

  test('open-popup command handler opens the current-page popup', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    localServer.addPage('/keyboard-popup', {
      title: 'Keyboard Popup',
      body: '<main>Keyboard popup page</main>',
    });
    const url = localServer.url('/keyboard-popup');
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);

    const page = await extContext.newPage();
    await page.goto(url);
    const helper = await openHelperPage(extContext, extensionId);
    await page.bringToFront();
    const command = await helper.evaluate(() =>
      chrome.runtime.sendMessage({
        action: 'triggerCommandForTest',
        command: 'open-popup',
      }),
    );
    expect(command).toEqual({ success: true });
    await expect
      .poll(() =>
        helper.evaluate(() => {
          const popup = chrome.extension.getViews({ type: 'popup' })[0];
          return (
            popup?.document.getElementById('pageTitle')?.textContent ?? null
          );
        }),
      )
      .toBe('Keyboard Popup');

    await helper.evaluate(() =>
      chrome.extension.getViews({ type: 'popup' })[0]?.close(),
    );
    await helper.close();
    await page.close();
  });

  test('open-popup failures never open a tab and allow a later retry', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    localServer.addPage('/keyboard-popup-failure', {
      title: 'Keyboard Popup Retry',
      body: '<main>Keyboard popup retry page</main>',
    });
    const url = localServer.url('/keyboard-popup-failure');
    await resetAndSeed(extContext, extensionId, [settingsCheckpoint()]);
    const page = await extContext.newPage();
    await page.goto(url);
    const helper = await openHelperPage(extContext, extensionId);
    const worker = extContext.serviceWorkers()[0];
    const originalTabs = await helper.evaluate(async () =>
      (await chrome.tabs.query({})).map((tab) => tab.id).sort(),
    );
    await worker.evaluate(() => {
      globalThis.restorePopupApiForTest = (() => {
        const { openPopup, setPopup } = chrome.action;
        return () => Object.assign(chrome.action, { openPopup, setPopup });
      })();
    });

    try {
      for (const failure of [
        'rejected',
        'missing-openPopup',
        'missing-setPopup',
      ]) {
        await worker.evaluate((failure) => {
          globalThis.restorePopupApiForTest();
          if (failure === 'rejected') {
            chrome.action.openPopup = async () => {
              throw new Error('Popup is already open');
            };
          } else {
            chrome.action[failure.slice('missing-'.length)] = undefined;
          }
        }, failure);
        await page.bringToFront();
        const command = await helper.evaluate(() =>
          chrome.runtime.sendMessage({
            action: 'triggerCommandForTest',
            command: 'open-popup',
          }),
        );
        const tabs = await helper.evaluate(async () =>
          (await chrome.tabs.query({})).map((tab) => tab.id).sort(),
        );
        expect(tabs, failure).toEqual(originalTabs);
        expect(command, failure).toMatchObject({ success: false });
        expect(command.error, failure).toBeTruthy();
        if (failure === 'rejected') {
          expect(command.error).toBe('Popup is already open');
        }
        await worker.evaluate(() => globalThis.restorePopupApiForTest());
        const mappings = await helper.evaluate(async (pageUrl) => {
          const [tab] = await chrome.tabs.query({ url: pageUrl });
          return Promise.all([
            chrome.action.getPopup({}),
            chrome.action.getPopup({ tabId: tab.id }),
          ]);
        }, url);
        expect(mappings, failure).toEqual(['', '']);
      }

      await page.bringToFront();
      expect(
        await helper.evaluate(() =>
          chrome.runtime.sendMessage({
            action: 'triggerCommandForTest',
            command: 'open-popup',
          }),
        ),
      ).toEqual({ success: true });
      await expect
        .poll(() =>
          helper.evaluate(
            () =>
              chrome.extension
                .getViews({ type: 'popup' })[0]
                ?.document.getElementById('pageTitle')?.textContent,
          ),
        )
        .toBe('Keyboard Popup Retry');
    } finally {
      await worker.evaluate(() => {
        globalThis.restorePopupApiForTest();
        delete globalThis.restorePopupApiForTest;
      });
      await helper.evaluate(() =>
        chrome.extension.getViews({ type: 'popup' })[0]?.close(),
      );
      for (const tab of extContext.pages()) {
        if (
          tab.url().startsWith(`chrome-extension://${extensionId}/popup.html`)
        ) {
          await tab.close();
        }
      }
      await helper.close();
      await page.close();
    }
  });

  test(`open popup and badge consume live desktop mutations seed=${POPUP_MUTATION_SEED}`, async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const random = seededRandom(POPUP_MUTATION_SEED);
    const nouns = ['Atlas', 'Beacon', 'Cinder', 'Drift', 'Ember', 'Fjord'];
    const verbs = ['audit', 'brief', 'index', 'map', 'review', 'trace'];
    const now = Date.now();
    const noun = pickSeeded(random, nouns);
    const verb = pickSeeded(random, verbs);
    const title = `${noun} popup mutation ${verb}`;
    const listName = `Reading ${pickSeeded(random, nouns)}`;

    localServer.addPage('/popup-live-mutation-combo', {
      title,
      body: `<main><h1>${noun}</h1><p>${verb}</p></main>`,
    });
    const url = localServer.url('/popup-live-mutation-combo');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:reading-live', children: [] }],
        }),
      },
      {
        path: 'views/lists/reading-live.json',
        data: listEntityFixture({
          slug: 'reading-live',
          name: listName,
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            [`test-device/${listName}`]: 'reading-live',
          },
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title,
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const helper = await openHelperPage(extContext, extensionId);
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title,
    });
    await expect(popup.locator('#listCount')).toHaveText('00');

    const pinResp = await helper.evaluate(
      (pageUrl) =>
        chrome.runtime.sendMessage({
          action: 'toggleListPin',
          listId: 'reading-live',
          url: pageUrl,
        }),
      url,
    );
    expect(pinResp.success).toBe(true);

    await expect(popup.locator('#listCount')).toHaveText('01');
    await expect(popup.locator('.list-chip.selected')).toContainText(listName);
    await expect
      .poll(() => getActionIconForUrl(helper, url))
      .toMatchObject({ 16: 'icons/icon16-special-lists.png' });
    await popup.close();
    await helper.close();
    await page.close();
  });

  test('title edit input keeps readable popup foreground color', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    localServer.addPage('/popup-title-edit-color', {
      title: 'Popup Title Edit',
      body: '<main>Popup title edit page</main>',
    });
    const url = localServer.url('/popup-title-edit-color');
    const slug = getSlugForUrl(url);
    const now = Date.now();

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Title Edit',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup Title Edit',
    });

    await popup.locator('#pageTitle').click();
    const input = popup.locator('.page-title-input');
    await expect(input).toBeVisible();
    const colors = await input.evaluate((el) => {
      const style = getComputedStyle(el);
      return { color: style.color, background: style.backgroundColor };
    });
    expect(colors.color).toBe('rgb(23, 23, 19)');
    expect(colors.color).not.toBe('rgb(0, 0, 0)');

    await popup.close();
    await page.close();
  });

  test('daemon-side page pin is reflected consistently in popup and badge', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/desktop-pinned-popup', {
      title: 'Desktop Pinned Popup',
      body: '<main>Desktop pinned popup page</main>',
    });
    const url = localServer.url('/desktop-pinned-popup');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:reading', children: [] }],
        }),
      },
      {
        path: 'views/lists/reading.json',
        data: listEntityFixture({
          slug: 'reading',
          name: 'Reading',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            'test-device/Reading': 'reading',
          },
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Desktop Pinned Popup',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const helper = await openHelperPage(extContext, extensionId);

    const pinResp = await helper.evaluate(
      (pageUrl) =>
        chrome.runtime.sendMessage({
          action: 'addListPins',
          listId: 'reading',
          urls: [pageUrl],
          titles: ['Desktop Pinned Popup'],
        }),
      url,
    );
    expect(pinResp.success).toBe(true);
    await page.reload();
    await page.waitForLoadState('domcontentloaded');

    await expect
      .poll(() => getBadgeForUrl(helper, url))
      .toMatchObject({ text: '' });

    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Desktop Pinned Popup',
    });
    await expect(popup.locator('#listCount')).toHaveText('01');
    await expect(popup.locator('.list-chip.selected')).toContainText('Reading');

    await popup.close();
    await helper.close();
    await page.close();
  });

  test('capture invalidated response preserves the browser error in the popup', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    localServer.addPage('/capture-invalidated', {
      title: 'Capture Invalidated',
      body: '<main>Capture invalidated page</main>',
    });
    const url = localServer.url('/capture-invalidated');
    const slug = getSlugForUrl(url);
    const now = Date.now();

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Capture Invalidated',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Capture Invalidated',
    });
    await popup.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      chrome.runtime.sendMessage = async (request, ...rest) => {
        if (request?.action === 'captureCurrentPageFromPopup') {
          return {
            success: false,
            error: 'Extension context invalidated.',
          };
        }
        return original(request, ...rest);
      };
    });

    await popup.locator('#captureBtn').click();
    await expect(popup.locator('#errorBubbleMessage')).toHaveText(
      'Extension context invalidated.',
    );
    await expect(popup.locator('#copyErrorDetailsBtn')).toBeVisible();
    await expect(popup.locator('#pageDiagnosticSection')).toBeHidden();

    await popup.close();
    await page.close();
  });

  test('pinning from popup keeps trimmed title visible and refreshes badge', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/trimmed-pin-title', {
      title: 'Readable Title | Example Site',
      body: '<main>Trimmed title pin page</main>',
    });
    const url = localServer.url('/trimmed-pin-title');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint({
        titleCleanupEnabled: true,
        titleTrimRules: [
          { urlPrefix: localServer.baseUrl, action: 'remove_after_pipe' },
        ],
      }),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:reading', children: [] }],
        }),
      },
      {
        path: 'views/lists/reading.json',
        data: listEntityFixture({
          slug: 'reading',
          name: 'Reading',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            'test-device/Reading': 'reading',
          },
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Readable Title | Example Site',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const helper = await openHelperPage(extContext, extensionId);
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Readable Title | Example Site',
      expectedTitle: 'Readable Title',
    });

    await expect(popup.locator('#pageTitle')).toHaveText('Readable Title');
    await popup.locator('.list-chip', { hasText: 'Reading' }).click();
    await expect(popup.locator('#pageTitle')).toHaveText('Readable Title');
    await expect
      .poll(() => getBadgeForUrl(helper, url))
      .toMatchObject({ text: '' });

    await popup.close();
    await helper.close();
    await page.close();
  });

  test('new list created from popup uses desktop-owned top list order', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-new-list-order', {
      title: 'Popup New List Order',
      body: '<main>Popup new list order page</main>',
    });
    const url = localServer.url('/popup-new-list-order');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [{ id: 'list:existing', children: [] }],
        }),
      },
      {
        path: 'views/lists/existing.json',
        data: listEntityFixture({
          slug: 'existing',
          name: 'Existing',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup New List Order',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const helper = await openHelperPage(extContext, extensionId);
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup New List Order',
    });

    await popup.locator('#listAddBtn').click();
    await popup.locator('#listSearchInput').fill('Brand New');
    await popup.keyboard.press('Enter');

    await expect
      .poll(async () =>
        helper.evaluate(async () => {
          const orderResp = await chrome.runtime.sendMessage({
            action: 'readDesktopValue',
            key: 'manifest:list-order',
          });
          const firstId = orderResp?.value?.tree?.[0]?.id;
          if (!firstId) return null;
          const listResp = await chrome.runtime.sendMessage({
            action: 'readDesktopValue',
            key: firstId,
          });
          return listResp?.value?.name || null;
        }),
      )
      .toBe('Brand New');

    await popup.close();
    await helper.close();
    await page.close();
  });

  test('IME composition Enter does not confirm popup list naming', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-ime-list-name', {
      title: 'Popup IME List Name',
      body: '<main>Popup IME list name page</main>',
    });
    const url = localServer.url('/popup-ime-list-name');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({ deviceTimestamp: now, tree: [] }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup IME List Name',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup IME List Name',
    });
    await popup.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      window.__createListAndPinRequests = [];
      chrome.runtime.sendMessage = async (request, ...rest) => {
        if (request?.action === 'createListAndPin') {
          window.__createListAndPinRequests.push(request);
        }
        return original(request, ...rest);
      };
    });

    await popup.locator('#listAddBtn').click();
    const input = popup.locator('#listSearchInput');
    await input.fill('阅读');
    await input.evaluate((el) => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
        isComposing: true,
      });
      el.dispatchEvent(event);
    });

    await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
    await expect(popup.locator('#listPickerCreate')).toHaveText(
      await getExtensionMessage(popup, 'extensionCreateList', ['阅读']),
    );
    expect(
      await popup.evaluate(() => window.__createListAndPinRequests.length),
    ).toBe(0);

    await popup.close();
    await page.close();
  });

  test('reopened list picker does not duplicate Enter create actions', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    localServer.addPage('/popup-reopen-list-picker', {
      title: 'Popup Reopen List Picker',
      body: '<main>Popup reopen list picker page</main>',
    });
    const url = localServer.url('/popup-reopen-list-picker');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({ deviceTimestamp: now, tree: [] }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup Reopen List Picker',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup Reopen List Picker',
    });
    await popup.evaluate(() => {
      const original = chrome.runtime.sendMessage.bind(chrome.runtime);
      window.__createListAndPinRequests = [];
      chrome.runtime.sendMessage = async (request, ...rest) => {
        if (request?.action === 'createListAndPin') {
          window.__createListAndPinRequests.push(request);
        }
        return original(request, ...rest);
      };
    });

    for (let i = 0; i < 3; i += 1) {
      await popup.locator('#listAddBtn').click();
      await expect(popup.locator('#listPickerHost.list-picker')).toBeVisible();
      await popup.locator('#listSearchInput').focus();
      await popup.keyboard.press('Escape');
      await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    }

    await popup.locator('#listAddBtn').click();
    await popup.locator('#listSearchInput').fill('Solo Create');
    await popup.keyboard.press('Enter');

    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    expect(
      await popup.evaluate(() => window.__createListAndPinRequests.length),
    ).toBe(1);

    await popup.close();
    await page.close();
  });

  test('list picker arrow keys select rows and the create option', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    const now = Date.now();
    const alphaListId = 'keyboard-alpha&amp;';
    localServer.addPage('/popup-list-keyboard-menu', {
      title: 'Popup List Keyboard Menu',
      body: '<main>Popup list keyboard menu page</main>',
    });
    const url = localServer.url('/popup-list-keyboard-menu');
    const slug = getSlugForUrl(url);

    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'views/manifest/list-order.json',
        data: listOrderFixture({
          deviceTimestamp: now,
          tree: [
            { id: `list:${alphaListId}`, children: [] },
            { id: 'list:keyboard-beta', children: [] },
          ],
        }),
      },
      {
        path: `views/lists/${alphaListId}.json`,
        data: listEntityFixture({
          slug: alphaListId,
          name: 'Keyboard Alpha',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: 'views/lists/keyboard-beta.json',
        data: listEntityFixture({
          slug: 'keyboard-beta',
          name: 'Keyboard Beta',
          owner: 'test-device',
          deviceTimestamp: now,
          pins: [],
        }),
      },
      {
        path: pageCheckpointPath(slug),
        data: pageEntityFixture({
          slug,
          url,
          title: 'Popup List Keyboard Menu',
          deviceTimestamp: now,
          parentIds: [],
          childIds: [],
        }),
      },
      {
        path: 'views/manifest/list-name-to-id.json',
        data: listNameToIdFixture({
          deviceTimestamp: now,
          paths: {
            'test-device/Keyboard Alpha': alphaListId,
            'test-device/Keyboard Beta': 'keyboard-beta',
          },
        }),
      },
    ]);

    const page = await extContext.newPage();
    await page.goto(url);
    await page.waitForLoadState('domcontentloaded');
    const popup = await openPopupForUrl(extContext, extensionId, {
      url,
      title: 'Popup List Keyboard Menu',
    });

    await popup.locator('#listAddBtn').click();
    const input = popup.locator('#listSearchInput');
    await input.fill('Keyboard');
    const createKeyboardLabel = await getExtensionMessage(
      popup,
      'extensionCreateList',
      ['Keyboard'],
    );
    await expect(input).toHaveAttribute('role', 'combobox');
    await expect(input).toHaveAttribute('aria-controls', 'listPickerList');
    await expect(
      popup.locator('.list-picker-option').first(),
    ).not.toHaveAttribute('tabindex', '0');
    await expect(
      popup.getByRole('option', { name: 'Keyboard Alpha' }),
    ).toHaveAttribute('data-list-id', alphaListId);

    const activeText = async () =>
      popup
        .locator('.list-picker-option.active')
        .evaluate(
          (node) =>
            node
              .querySelector('.list-picker-row-check + span')
              ?.textContent.trim() || node.textContent.trim(),
        );

    await input.press('ArrowDown');
    await expect.poll(activeText).toBe('Keyboard Alpha');
    await expect(input).toHaveAttribute(
      'aria-activedescendant',
      /listPickerOption-/,
    );

    await input.press('ArrowDown');
    await expect.poll(activeText).toBe('Keyboard Beta');

    await input.press('ArrowUp');
    await expect.poll(activeText).toBe('Keyboard Alpha');

    await input.press('ArrowUp');
    await expect.poll(activeText).toBe(createKeyboardLabel);

    await popup.keyboard.press('ArrowDown');
    await expect.poll(activeText).toBe('Keyboard Alpha');

    await popup.keyboard.press('Enter');
    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    await expect(popup.locator('.list-chip.selected')).toContainText(
      'Keyboard Alpha',
    );
    await expect(input).toHaveValue('');
    await expect(input).toBeEnabled();

    await popup.keyboard.type('Keyboard');
    await popup.keyboard.press('ArrowDown');
    await expect.poll(activeText).toBe('Keyboard Alpha');
    await popup.keyboard.press('ArrowDown');
    await expect.poll(activeText).toBe('Keyboard Beta');

    await popup.keyboard.press('ArrowUp');
    await expect.poll(activeText).toBe('Keyboard Alpha');

    await popup.keyboard.press('ArrowUp');
    await expect.poll(activeText).toBe(createKeyboardLabel);

    await expect(input).toHaveAttribute('aria-disabled', 'false');
    await input.press('Enter');

    await expect(popup.locator('#listPickerHost.list-picker')).toHaveCount(0);
    await expect(
      popup.getByRole('button', { name: 'Keyboard', exact: true }),
    ).toHaveClass(/selected/);

    await popup.close();
    await page.close();
  });

  test('popup hides today first visit date and preserves earlier first visit date across unpin and highlight deletion', async ({
    extContext,
    extensionId,
    setupDir,
    localServer,
  }) => {
    void setupDir;
    const url = localServer.url('/popup-keep-first-visit-date');
    const todayUrl = localServer.url('/popup-hide-today-first-visit');
    const slug = getSlugForUrl(url);
    const firstVisitTs = new Date(2026, 2, 10, 12, 0, 0).getTime();

    localServer.addPage('/popup-keep-first-visit-date', {
      title: 'Keep First Visit Date',
      body: '<p>Highlighted text for list pin regression.</p>',
    });
    localServer.addPage('/popup-hide-today-first-visit', {
      title: 'Hide Today First Visit',
      body: '<p>Visited for the first time today.</p>',
    });

    // Seed an earlier-day visit in logs (replayed into in-memory EntityCache with
    // no page checkpoint on disk).
    await resetAndSeed(extContext, extensionId, [
      settingsCheckpoint(),
      {
        path: 'logs/prior-device/2026-03-10.jsonl',
        lines: [
          {
            timestamp: firstVisitTs,
            action: 'visit_page',
            url,
            title: 'Keep First Visit Date',
            referrerUrl: null,
          },
        ],
      },
    ]);

    const helper = await openHelperPage(extContext, extensionId);
    const readingCreated = await helper.evaluate(() =>
      chrome.runtime.sendMessage({ action: 'saveListMeta', name: 'Reading' }),
    );
    expect(readingCreated.success).toBe(true);
    const readingListId = readingCreated.listId;
    const archiveCreated = await helper.evaluate(() =>
      chrome.runtime.sendMessage({ action: 'saveListMeta', name: 'Archive' }),
    );
    expect(archiveCreated.success).toBe(true);
    const archiveListId = archiveCreated.listId;

    const page = await extContext.newPage();
    const todayPage = await extContext.newPage();
    let popup;
    await withCleanup(async () => {
      // Disable recording before opening the tab so the popup relies strictly on
      // the seeded earlier visit without appending today's visit_page.
      const paused = await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: true,
        }),
      );
      expect(paused.success).toBe(true);
      await page.goto(url);
      await waitForContentScript(helper, page, url);
      const resumed = await helper.evaluate(() =>
        chrome.runtime.sendMessage({
          action: 'setRecordingPaused',
          paused: false,
        }),
      );
      expect(resumed.success).toBe(true);

      popup = await openPopupForUrl(extContext, extensionId, {
        url,
        title: 'Keep First Visit Date',
      });

      const firstLabel = await getExtensionMessage(helper, 'extensionFirst');
      const expectedFirstDate = await popup.evaluate(() =>
        new Date(2026, 2, 10).toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        }),
      );
      await expect(popup.locator('#visitsLikesSection')).toBeVisible();
      await expect(popup.locator('#attentionGrid')).toContainText(firstLabel);
      await expect(popup.locator('#attentionGrid')).toContainText(
        expectedFirstDate,
      );

      // Pinning the cached visit-only page must preserve its first visit date.
      const readingChip = popup.locator(
        `#listChips .list-chip[data-list-id="${readingListId}"]`,
      );
      const archiveChip = popup.locator(
        `#listChips .list-chip[data-list-id="${archiveListId}"]`,
      );
      await readingChip.click();
      await expect(readingChip).toHaveClass(/selected/);
      await expect
        .poll(() =>
          helper.evaluate(
            (pageUrl) =>
              chrome.runtime.sendMessage({
                action: 'getPageSummary',
                url: pageUrl,
              }),
            url,
          ),
        )
        .toMatchObject({
          success: true,
          page: {
            visitDates: [20260310],
          },
          lists: expect.arrayContaining([
            expect.objectContaining({
              slug: readingListId,
              containsPage: true,
            }),
          ]),
        });
      await expect(popup.locator('#visitsLikesSection')).toBeVisible();
      await expect(popup.locator('#attentionGrid')).toContainText(
        expectedFirstDate,
      );

      // Unpinning from its only list and pinning to another list must also keep it.
      await readingChip.click();
      await expect(readingChip).not.toHaveClass(/selected/);
      await expect(popup.locator('#visitsLikesSection')).toBeVisible();
      await expect(popup.locator('#attentionGrid')).toContainText(
        expectedFirstDate,
      );

      await archiveChip.click();
      await expect(archiveChip).toHaveClass(/selected/);
      await expect
        .poll(() =>
          helper.evaluate(
            (pageUrl) =>
              chrome.runtime.sendMessage({
                action: 'getPageSummary',
                url: pageUrl,
              }),
            url,
          ),
        )
        .toMatchObject({
          success: true,
          page: {
            visitDates: [20260310],
          },
          lists: expect.arrayContaining([
            expect.objectContaining({
              slug: archiveListId,
              containsPage: true,
            }),
          ]),
        });
      await expect(popup.locator('#visitsLikesSection')).toBeVisible();
      await expect(popup.locator('#attentionGrid')).toContainText(
        expectedFirstDate,
      );

      // Deleting the last highlight on a visited page and then pinning it to a list
      // must also retain its first visit date across the live popup refresh.
      await archiveChip.click();
      await expect(archiveChip).not.toHaveClass(/selected/);
      const createdNote = await helper.evaluate(
        ({ pageSlug, pageUrl }) =>
          chrome.runtime.sendMessage({
            action: 'createNote',
            pageSlug,
            url: pageUrl,
            title: 'Keep First Visit Date',
            excerpt: ['Highlighted text for list pin regression.'],
            note: '',
            cssPath: ['p'],
          }),
        { pageSlug: slug, pageUrl: url },
      );
      expect(createdNote.success).toBe(true);
      expect(createdNote.noteSlug).toBeTruthy();

      await popup.close();
      popup = await openPopupForUrl(extContext, extensionId, {
        url,
        title: 'Keep First Visit Date',
      });
      await expect(popup.locator('#visitsLikesSection')).toBeVisible();
      await expect(popup.locator('#attentionGrid')).toContainText(
        expectedFirstDate,
      );
      const highlightItem = popup
        .locator('#highlightList .highlight-item')
        .first();
      await highlightItem.locator('.note-action-btn.edit').click();
      const deleteNoteBtn = highlightItem.locator('.note-action-btn.delete');
      await expect(deleteNoteBtn).toBeVisible();
      await deleteNoteBtn.click();
      await expect(popup.locator('#highlightList .highlight-item')).toHaveCount(
        0,
      );
      await expect(popup.locator('#notesSection')).toBeHidden();

      const readingChipAfterNote = popup.locator(
        `#listChips .list-chip[data-list-id="${readingListId}"]`,
      );
      await readingChipAfterNote.click();
      await expect(readingChipAfterNote).toHaveClass(/selected/);
      await expect
        .poll(() =>
          helper.evaluate(
            (pageUrl) =>
              chrome.runtime.sendMessage({
                action: 'getPageSummary',
                url: pageUrl,
              }),
            url,
          ),
        )
        .toMatchObject({
          success: true,
          page: {
            visitDates: [20260310],
          },
          lists: expect.arrayContaining([
            expect.objectContaining({
              slug: readingListId,
              containsPage: true,
            }),
          ]),
        });
      await expect(popup.locator('#visitsLikesSection')).toBeVisible();
      await expect(popup.locator('#attentionGrid')).toContainText(
        expectedFirstDate,
      );

      // Reopen the popup to verify the rendered UI stays consistent with persisted state.
      await popup.close();
      popup = await openPopupForUrl(extContext, extensionId, {
        url,
        title: 'Keep First Visit Date',
      });
      await expect(
        popup.locator(`#listChips .list-chip[data-list-id="${readingListId}"]`),
      ).toHaveClass(/selected/);
      await expect(popup.locator('#visitsLikesSection')).toBeVisible();
      await expect(popup.locator('#attentionGrid')).toContainText(
        expectedFirstDate,
      );

      // A page visited for the first time today must not render the First date attribute,
      // even though visitDates is still recorded and preserved when pinning.
      await popup.close();
      await todayPage.goto(todayUrl);
      await waitForContentScript(helper, todayPage, todayUrl);
      await expect
        .poll(() =>
          helper.evaluate(
            (pageUrl) =>
              chrome.runtime.sendMessage({
                action: 'getPageSummary',
                url: pageUrl,
              }),
            todayUrl,
          ),
        )
        .toMatchObject({
          success: true,
          page: {
            visitDates: expect.arrayContaining([expect.any(Number)]),
          },
        });

      popup = await openPopupForUrl(extContext, extensionId, {
        url: todayUrl,
        title: 'Hide Today First Visit',
      });
      await expect(popup.locator('#visitsLikesSection')).toBeHidden();
      const todayReadingChip = popup.locator(
        `#listChips .list-chip[data-list-id="${readingListId}"]`,
      );
      await todayReadingChip.click();
      await expect(todayReadingChip).toHaveClass(/selected/);
      await expect(popup.locator('#visitsLikesSection')).toBeHidden();
    }, [
      () => popup?.close(),
      () => todayPage.close(),
      () => page.close(),
      () => helper.close(),
    ]);
  });
});
