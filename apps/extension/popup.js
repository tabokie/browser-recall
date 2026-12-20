import { createListChip, layoutListChips } from './popup-list-elements.js';
import { createSnapshotRow } from './popup-snapshot-elements.js';
// Popup — current-page dashboard
import { generateSlugFromUrl, isUnavailablePageUrl } from './utils.js';
import { logDebug, logError } from './logger.js';
import { createPopupNoteSession } from './popup-note-session.js';
import { affectsPopupPage } from './popup-mutations.js';
import { applyTheme } from './theme.js';
import { pageKey } from './entity-types.js';
import { isOrionBrowser } from './browser-identity.js';
import { formatDesktopConnectorState } from './connector-diagnostics.js';
import {
  hasConnectorStateStorageChange,
  requestConnectorState,
} from './connector/state.js';
import {
  errorBubbleOptions,
  renderErrorBubble,
} from './extension-ui-tokens.js';
import {
  initializeExtensionI18n,
  localizeDocument,
  tr,
} from '../../packages/core/i18n.js';

const extensionSurface = globalThis.browserRecallExtensionSurface;
if (
  !extensionSurface?.createHighlightEntry ||
  !extensionSurface?.openHighlightNoteEditor
) {
  throw new Error(
    'Browser Recall highlight entry helper was not loaded before popup.js',
  );
}
extensionSurface.installHighlightEntryStyles(document);

const currentPage = {
  slug: '',
  notes: [],
  entry: null,
  summary: null,
  url: '',
  title: '',
  tab: null,
  generation: 0,
  loadInFlight: null,
  pageSummaryState: 'idle',
};
let frozenChipOrder = null; // Array of list slugs — frozen on first render to keep order stable
const recordingUiState = {
  hydrated: false,
  paused: false,
};
const popupShellState = {
  surface: 'diagnostic',
};
let connectorDiagnosticActive = true;
let connectorDiagnosticGeneration = 0;
const popupUiMutationState = {
  active: false,
  silentActive: false,
  queued: 0,
  action: null,
};
const boundListSearchCaptureInputs = new WeakSet();
let popupUiMutationQueue = Promise.resolve();
let popupUiMutationActiveIdleResolvers = [];
let listChipsClickBound = false;
let livePopupRefreshQueued = false;
let pendingLivePopupMutations = [];
let refreshMarkupControls = null;

function resetCurrentPageIdentity({ slug, url, title, tab }) {
  Object.assign(
    currentPage,
    { slug, url, title, tab },
    {
      entry: null,
      summary: null,
      notes: [],
    },
  );
}

function nextCurrentPageGeneration() {
  return ++currentPage.generation;
}

// ─── Error UI ────────────────────────────────────────────────────────

function showFatalError(message) {
  closeListPicker();
  document.getElementById('fatalErrorTitle').textContent = tr(
    'extensionStorageUnavailable',
    'Storage Unavailable',
  );
  document.getElementById('fatalErrorMessage').textContent = message;
  const reload = document.getElementById('fatalReloadBtn');
  reload.textContent = tr('extensionReloadExtension', 'Reload Extension');
  reload.onclick = () => chrome.runtime.reload();
  setPopupSurface('fatal');
  reload.focus({ preventScroll: true });
}

function revealPopup() {
  const root = document.documentElement;
  if (root.dataset.popupHidden !== 'true') return;
  root.dataset.popupHidden = 'sizing';
  const reveal = () => {
    root.removeAttribute('data-popup-hidden');
    schedulePendingLivePopupRefresh();
    if (isOrionBrowser())
      window.requestAnimationFrame(restoreOrionListSearchFocus);
  };
  const startupImage = document.getElementById('popupStartupImage');
  if (startupImage && !startupImage.complete) {
    reveal();
    // Flush the final layout before allowing Chrome's popup to appear.
    document.body.getBoundingClientRect();
    startupImage.removeAttribute('src');
    return;
  }
  const nativePopup = chrome.extension
    ?.getViews?.({ type: 'popup' })
    ?.includes(window);
  if (!nativePopup) {
    reveal();
    return;
  }

  // Browser action popups size to their document, up to 600 px. Screen space
  // can impose a smaller limit, so also reveal if the browser caps the viewport.
  const deadline = setTimeout(reveal, 100);
  let fittedSize = null;
  const waitForViewport = () => {
    if (!root.hasAttribute('data-popup-hidden')) return;
    const { width, height } = document.body.getBoundingClientRect();
    const fitted =
      Math.abs(window.innerWidth - width) < 1 &&
      Math.abs(window.innerHeight - Math.min(height, 600)) < 1 &&
      window.outerHeight >= window.innerHeight;
    // Matching measurements can arrive before Chrome presents the resized
    // window. Give the compositor a frame to catch up before showing content.
    const size = fitted ? `${width}x${height}` : null;
    if (size && size === fittedSize) {
      clearTimeout(deadline);
      reveal();
    } else {
      fittedSize = size;
      window.requestAnimationFrame(waitForViewport);
    }
  };
  window.requestAnimationFrame(waitForViewport);
}

function renderPopupShell(options = {}) {
  const { reveal = true } = options;
  const loading = document.getElementById('loading');
  const dashboard = document.getElementById('dashboard');
  const content = document.getElementById('dashboardContent');
  const fatal = document.getElementById('fatalError');
  const listPickerHost = document.getElementById('listPickerHost');
  const listPickerHadFocus = listPickerHost?.contains(document.activeElement);
  const surface = popupShellState.surface;
  const contentVisible = surface === 'dashboard' || surface === 'diagnostic';

  if (loading) loading.style.display = 'none';
  if (dashboard)
    dashboard.style.display = surface === 'fatal' ? 'none' : 'flex';
  if (fatal) fatal.style.display = surface === 'fatal' ? 'flex' : 'none';
  if (content) content.style.display = contentVisible ? 'block' : 'none';
  if (listPickerHost) listPickerHost.hidden = surface !== 'dashboard';
  if (
    surface === 'diagnostic' &&
    (listPickerHadFocus || document.activeElement === document.body)
  ) {
    document
      .getElementById('pageDiagnosticSection')
      ?.focus({ preventScroll: true });
  }
  applyRecordingBarState();
  if (reveal) revealPopup();
}

function setPopupSurface(surface, options = {}) {
  popupShellState.surface = surface;
  renderPopupShell(options);
}

function isPopupUiMutating() {
  return (
    popupUiMutationState.active ||
    popupUiMutationState.silentActive ||
    popupUiMutationState.queued > 0
  );
}

function hasActivePopupUiMutation() {
  return popupUiMutationState.active || popupUiMutationState.silentActive;
}

function setPopupElementDisabled(element, disabled) {
  if (!element) return;
  if ('disabled' in element) {
    element.disabled = disabled;
  }
  element.setAttribute('aria-disabled', disabled ? 'true' : 'false');
}

function setPopupRoleElementDisabled(element, disabled) {
  if (!element) return;
  element.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  if (disabled) {
    if (
      !Object.prototype.hasOwnProperty.call(element.dataset, 'prevTabindex')
    ) {
      element.dataset.prevTabindex = element.getAttribute('tabindex') ?? '';
    }
    element.tabIndex = -1;
    return;
  }
  if (Object.prototype.hasOwnProperty.call(element.dataset, 'prevTabindex')) {
    const previous = element.dataset.prevTabindex;
    if (previous === '') element.removeAttribute('tabindex');
    else element.setAttribute('tabindex', previous);
    delete element.dataset.prevTabindex;
  }
}

function setPopupInteractionDisabled(disabled) {
  const doc = globalThis.document;
  if (!doc) return;

  doc
    .querySelectorAll(
      [
        '#captureBtn',
        '#captureOnceBtn',
        '.section-action',
        '.capture-once-btn',
        '.delete-btn',
        '.note-action-btn',
        '.markup-toggle-btn',
        '.page-title-input',
        '#listSearchInput',
      ].join(','),
    )
    .forEach((element) => {
      if (element.id === 'recordingToggle') return;
      setPopupElementDisabled(element, disabled);
    });

  doc
    .querySelectorAll(
      '.list-chip, .list-add-btn, .list-picker-option, .page-title',
    )
    .forEach((element) => setPopupRoleElementDisabled(element, disabled));
}

function updatePopupUiMutationState() {
  const pending = isPopupUiMutating();
  setPopupInteractionDisabled(pending);
  applyRecordingBarState();
  if (!pending) focusListSearchCapture();
}

function finishPopupUiMutation(stateKey) {
  popupUiMutationState[stateKey] = false;
  popupUiMutationState.action = null;
  updatePopupUiMutationState();
  const resolvers = popupUiMutationActiveIdleResolvers;
  popupUiMutationActiveIdleResolvers = [];
  resolvers.forEach((resolve) => resolve());
}

async function runPopupUiMutationNow(action, task) {
  if (popupUiMutationState.active) return false;
  popupUiMutationState.active = true;
  popupUiMutationState.action = action;
  updatePopupUiMutationState();
  try {
    await task();
    return true;
  } finally {
    finishPopupUiMutation('active');
  }
}

function runPopupUiMutation(action, task) {
  if (isPopupUiMutating()) return Promise.resolve(false);
  return runPopupUiMutationNow(action, task);
}

async function runSilentPopupUiMutation(action, task) {
  if (isPopupUiMutating()) return false;
  popupUiMutationState.silentActive = true;
  popupUiMutationState.action = action;
  updatePopupUiMutationState();
  try {
    await task();
    return true;
  } finally {
    finishPopupUiMutation('silentActive');
  }
}

function waitForActivePopupUiMutation() {
  if (!hasActivePopupUiMutation()) return Promise.resolve();
  return new Promise((resolve) => {
    popupUiMutationActiveIdleResolvers.push(resolve);
  });
}

function enqueuePopupUiMutation(action, task) {
  popupUiMutationState.queued++;
  updatePopupUiMutationState();
  const runWhenIdle = async () => {
    while (hasActivePopupUiMutation()) {
      await waitForActivePopupUiMutation();
    }
    return runPopupUiMutationNow(action, async () => {
      await task();
    });
  };
  const queued = popupUiMutationQueue.then(runWhenIdle, runWhenIdle);
  // Keep a fulfilled serialization tail; callers receive `queued` and observe
  // the rejection from their own mutation.
  popupUiMutationQueue = queued
    .catch(() => {})
    .finally(() => {
      popupUiMutationState.queued = Math.max(
        0,
        popupUiMutationState.queued - 1,
      );
      updatePopupUiMutationState();
    });
  return queued;
}

function hideElement(id) {
  const element = document.getElementById(id);
  if (element) element.style.display = 'none';
}

function renderConnectorDiagnostic(connector, options = {}) {
  if (!connector || typeof connector !== 'object' || Array.isArray(connector)) {
    throw new Error('Connector diagnostic requires connector state');
  }
  const {
    reveal = true,
    title: titleOverride,
    message: messageOverride,
  } = options;
  const formatted = formatDesktopConnectorState(connector);
  const actions = [];
  if (connector.state === 'offline' && connector.hasToken === false) {
    actions.push({
      id: 'installDesktopBtn',
      label: tr('extensionInstallBrowserRecall', 'Install Browser Recall'),
      onClick: () =>
        chrome.runtime.openOptionsPage().catch((error) => {
          showErrorBubble(error.message);
        }),
    });
  }
  renderPageDiagnostic({
    title: titleOverride || formatted.status,
    message: messageOverride || formatted.meta,
    actions,
    kind: 'connector',
    reveal,
  });
}

function replaceConnectorDiagnosticOwner(active) {
  connectorDiagnosticActive = active;
  connectorDiagnosticGeneration += 1;
}

function currentConnectorDiagnosticOwner() {
  return connectorDiagnosticVisible() ? connectorDiagnosticGeneration : null;
}

function connectorDiagnosticOwnedBy(owner) {
  return (
    owner !== null &&
    connectorDiagnosticVisible() &&
    connectorDiagnosticGeneration === owner
  );
}

function renderBannerOnly() {
  replaceConnectorDiagnosticOwner(false);
  setPopupSurface('banner');
}

function renderPageDiagnostic({
  title,
  message,
  detail = null,
  actions = [],
  kind = 'page',
  reveal = true,
}) {
  hideElement('blacklisted');
  replaceConnectorDiagnosticOwner(kind === 'connector');
  resetDashboardSections();
  const section = document.getElementById('pageDiagnosticSection');
  const titleEl = document.getElementById('pageDiagnosticTitle');
  const messageEl = document.getElementById('pageDiagnosticMessage');
  const detailEl = document.getElementById('pageDiagnosticDetail');
  const actionsEl = document.getElementById('pageDiagnosticActions');
  const pageHeader = document.getElementById('pageHeader');
  if (section) section.style.display = '';
  if (titleEl) titleEl.textContent = title;
  if (messageEl) messageEl.textContent = message;
  const detailText = formatDiagnosticDetail(detail);
  if (detailEl) {
    detailEl.textContent = detailText;
    detailEl.style.display = detailText ? 'block' : 'none';
  }
  if (actionsEl) {
    actionsEl.replaceChildren();
    actionsEl.style.display = actions.length > 0 ? 'flex' : 'none';
    for (const action of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = action.id;
      button.className = action.className || 'page-diagnostic-link';
      button.textContent = action.label;
      button.disabled = action.disabled === true;
      if (action.onClick) button.addEventListener('click', action.onClick);
      actionsEl.appendChild(button);
    }
  }
  if (pageHeader) pageHeader.style.display = 'none';
  setPopupSurface('diagnostic', { reveal });
}

function showUnavailablePage(
  message = tr(
    'extensionNotAvailablePage',
    'Not available for this page',
    undefined,
  ),
) {
  renderPageDiagnostic({ title: message, message: '' });
}

function openDesktopApp(route = 'open') {
  window.open(`browser-recall://${route}`);
  window.close();
}

function showErrorBubble(message, options = {}) {
  const displayMessage =
    message || tr('extensionActionFailed', 'Action failed');
  renderErrorBubble({
    ...errorBubbleOptions(
      displayMessage,
      tr,
      chrome.runtime.getManifest().version,
    ),
    id: 'errorBubble',
    inline: true,
    detail: options.detail || displayMessage,
    pageUrl: options.pageUrl ?? currentPage.tab?.url ?? currentPage.url ?? '',
    onDismiss: focusListSearchCapture,
  });
}

function autoResizeTextarea(textarea) {
  textarea.style.height = '0';
  textarea.style.height = textarea.scrollHeight + 'px';
}

function isImeCompositionKeyEvent(event) {
  return event.isComposing || event.keyCode === 229;
}

function isEditableEventTarget(target) {
  const ElementCtor = target?.ownerDocument?.defaultView?.Element;
  if (!ElementCtor || !(target instanceof ElementCtor)) return false;
  if (target.closest('input, textarea, select')) return true;
  return Boolean(
    target.closest('[contenteditable=""], [contenteditable="true"]'),
  );
}

function isPrintableKeyEvent(event) {
  return (
    event.key?.length === 1 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !isImeCompositionKeyEvent(event)
  );
}

function formatTimestamp(ts) {
  const d = new Date(ts);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(ms) {
  if (!ms) return '0s';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function applyDesktopConnectorUi(connector, owner) {
  if (!connectorDiagnosticOwnedBy(owner)) return;
  // Keep the diagnostic in place until the replacement dashboard is ready.
  if (connector.state === 'connected' && connector.deviceId) return;
  renderConnectorDiagnostic(connector);
}

function showDesktopDataUnavailable(
  message = tr(
    'extensionDesktopPageDataUnavailable',
    'Desktop page data unavailable.',
    undefined,
  ),
  diagnostic = null,
) {
  const actions =
    diagnostic?.reason === 'snapshot-file-access-required'
      ? [
          {
            id: 'extensionFileAccessSettingsBtn',
            label: tr(
              'extensionManageSettings',
              'Manage in Settings',
              undefined,
            ),
            onClick: (event) => {
              const button = event.currentTarget;
              button.disabled = true;
              void chrome.runtime
                .sendMessage({ action: 'openExtensionFileAccessSettings' })
                .then((response) => {
                  requireSuccessfulResponse(
                    response,
                    'openExtensionFileAccessSettings',
                  );
                  window.close();
                })
                .catch((error) => {
                  button.disabled = false;
                  showErrorBubble(error.message);
                });
            },
          },
        ]
      : [];
  renderPageDiagnostic({
    title: tr(
      'extensionPageDataUnavailable',
      'Page Data Unavailable',
      undefined,
    ),
    message,
    detail: diagnostic,
    actions,
  });
}

function formatDiagnosticDetail(diagnostic) {
  if (!diagnostic) return '';
  const lines = [];
  if (diagnostic.reason) lines.push(`reason: ${diagnostic.reason}`);
  if (diagnostic.url) lines.push(`url: ${diagnostic.url}`);
  if (diagnostic.summary) {
    lines.push(`success: ${diagnostic.summary.success ? 'yes' : 'no'}`);
    lines.push(`hasPage: ${diagnostic.summary.page ? 'yes' : 'no'}`);
    if (diagnostic.summary.error)
      lines.push(`summaryError: ${diagnostic.summary.error}`);
  }
  if (diagnostic.connector) {
    lines.push(`connector: ${diagnostic.connector.state || 'unknown'}`);
    lines.push(`deviceId: ${diagnostic.connector.deviceId || 'none'}`);
    lines.push(`pendingCommands: ${diagnostic.connector.pendingCommands}`);
    lines.push(`pendingBytes: ${diagnostic.connector.pendingBytes}`);
    if (diagnostic.connector.lastError)
      lines.push(`connectorError: ${diagnostic.connector.lastError}`);
  }
  if (diagnostic.error) lines.push(`error: ${diagnostic.error}`);
  return lines.join('\n');
}

function showPageIdentityFailure(error, tab) {
  const diagnostic = {
    reason: error.code || 'popup-page-identity-failed',
    url: tab.url,
    error: error.message || String(error),
  };
  showDesktopDataUnavailable(error.message, diagnostic);
}

function showSection(id) {
  const section = document.getElementById(id);
  if (section) section.style.display = '';
}

function hideSection(id) {
  const section = document.getElementById(id);
  if (section) section.style.display = 'none';
}

function clearPageDiagnosticContent() {
  const pageHeader = document.getElementById('pageHeader');
  if (pageHeader) pageHeader.style.display = '';
  const detail = document.getElementById('pageDiagnosticDetail');
  if (detail) {
    detail.style.display = 'none';
    detail.textContent = '';
  }
  const actions = document.getElementById('pageDiagnosticActions');
  if (actions) {
    actions.style.display = 'none';
    actions.replaceChildren();
  }
}

function resetDashboardSections() {
  closeListPicker();
  for (const id of [
    'pageDiagnosticSection',
    'visitsLikesSection',
    'listSection',
    'notesSection',
    'snapshotSection',
  ]) {
    hideSection(id);
    document.getElementById(id)?.classList.remove('is-empty');
  }
  clearPageDiagnosticContent();
  const attention = document.getElementById('attentionGrid');
  attention?.replaceChildren();
  const listChips = document.getElementById('listChips');
  listChips?.replaceChildren();
  const listCount = document.getElementById('listCount');
  if (listCount) listCount.textContent = '00';
  const markupControls = document.getElementById('markupControls');
  markupControls?.replaceChildren();
  const highlights = document.getElementById('highlightList');
  highlights?.replaceChildren();
  const annotationCount = document.getElementById('annotationCount');
  if (annotationCount) annotationCount.textContent = '00';
  const snapshots = document.getElementById('snapshotList');
  snapshots?.replaceChildren();
  const snapshotCount = document.getElementById('snapshotCount');
  if (snapshotCount) snapshotCount.textContent = '00';
}

function clearPageDiagnosticSection() {
  hideSection('pageDiagnosticSection');
  document
    .getElementById('pageDiagnosticSection')
    ?.classList.remove('is-empty');
  clearPageDiagnosticContent();
}

async function refreshDesktopConnectorState() {
  const diagnosticOwner = currentConnectorDiagnosticOwner();
  try {
    const connector = await requestConnectorState();
    applyDesktopConnectorUi(connector, diagnosticOwner);
    return connector;
  } catch (error) {
    if (connectorDiagnosticOwnedBy(diagnosticOwner)) {
      renderPageDiagnostic({
        title: tr('extensionDesktopOffline', 'Desktop Offline'),
        message:
          error.message ||
          tr(
            'extensionDesktopBridgeUnavailable',
            'Desktop bridge unavailable.',
          ),
        kind: 'connector',
      });
    }
    throw error;
  }
}

function connectorDiagnosticVisible() {
  return (
    document.documentElement.dataset.popupHidden !== 'true' &&
    connectorDiagnosticActive &&
    popupShellState.surface === 'diagnostic'
  );
}

async function loadDashboardIfConnected(connector) {
  if (connector?.state !== 'connected' || !connector?.deviceId) return false;
  if (currentPage.loadInFlight) {
    await currentPage.loadInFlight;
    return true;
  }
  currentPage.loadInFlight = loadConnectedDashboard(connector).finally(() => {
    currentPage.loadInFlight = null;
  });
  await currentPage.loadInFlight;
  return true;
}

// Render snapshots section
function renderSnapshots(snapshots) {
  if (!Array.isArray(snapshots)) {
    throw new Error('Popup snapshot projection must be an array');
  }
  const container = document.getElementById('snapshotList');
  const count = document.getElementById('snapshotCount');
  const section = document.getElementById('snapshotSection');
  if (count) count.textContent = String(snapshots.length).padStart(2, '0');
  if (snapshots.length === 0) {
    container.replaceChildren();
    section?.classList.add('is-empty');
    showSection('snapshotSection');
    return;
  }
  section?.classList.remove('is-empty');

  const rows = document.createDocumentFragment();
  const deleteTitle = tr('extensionDeleteSnapshot', 'Delete snapshot');
  for (const snapshot of snapshots) {
    rows.append(
      createSnapshotRow(document, snapshot, {
        timeLabel: formatTimestamp(snapshot.timestamp),
        deleteTitle,
      }),
    );
  }
  container.replaceChildren(rows);

  // Attach delete handlers
  container.querySelectorAll('.delete-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      void runPopupUiMutation('delete-snapshot', async () => {
        const ts = parseInt(btn.dataset.ts, 10);
        const response = await chrome.runtime.sendMessage({
          action: 'deleteSnapshot',
          slug: currentPage.slug,
          timestamp: ts,
        });
        requireSuccessfulResponse(response, 'deleteSnapshot');
        await refreshCurrentPageSummary();
      }).catch((error) => showErrorBubble(error.message));
    });
  });

  container.querySelectorAll('.snapshot-row').forEach((row) => {
    row.addEventListener('click', async () => {
      const ts = parseInt(row.dataset.ts, 10);
      await chrome.runtime.sendMessage({
        action: 'openSnapshot',
        slug: currentPage.slug,
        timestamp: ts,
      });
    });
  });
  showSection('snapshotSection');
}

// Render attention section (flat fields on history entry)
function renderVisitsAndLikes(entry) {
  const section = document.getElementById('visitsLikesSection');
  const container = document.getElementById('attentionGrid');
  if (!section || !container) return;

  const items = document.createDocumentFragment();
  const appendMetric = (label, value) => {
    const item = document.createElement('span');
    item.className = 'attention-item';
    const heading = document.createElement('strong');
    heading.textContent = label;
    const metric = document.createElement('span');
    metric.className = 'metric-value';
    metric.textContent = value;
    item.append(heading, metric);
    items.append(item);
  };

  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.visitDates)) {
    throw new Error('Popup page projection is missing visitDates');
  }
  const visitDates = entry.visitDates;
  if (visitDates.length > 0) {
    const parse = (yyyymmdd) => {
      const y = Math.floor(yyyymmdd / 10000);
      const m = Math.floor((yyyymmdd % 10000) / 100) - 1;
      const d = yyyymmdd % 100;
      return new Date(y, m, d);
    };
    const fmtDate = (d) =>
      d.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    const now = new Date();
    const today =
      now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate();
    const sorted = [...visitDates].sort((a, b) => a - b);
    if (sorted[0] !== today) {
      appendMetric(tr('extensionFirst', 'First'), fmtDate(parse(sorted[0])));
    }
  }

  const likes = entry?.likes || 0;
  if (likes > 0) {
    appendMetric(tr('extensionLiked', 'Liked'), likes);
  }

  if (items.hasChildNodes()) {
    container.replaceChildren(items);
    showSection('visitsLikesSection');
  } else {
    hideSection('visitsLikesSection');
  }
}

function isSnapshotViewerTab(tab) {
  if (typeof tab?.url !== 'string' || !tab.url) return false;
  try {
    const actual = new URL(tab.url);
    const viewer = new URL(chrome.runtime.getURL('snapshot-viewer.html'));
    return (
      actual.origin === viewer.origin && actual.pathname === viewer.pathname
    );
  } catch {
    return false;
  }
}

function sendHighlightMarkupAction(tab, action) {
  if (isSnapshotViewerTab(tab)) {
    return chrome.runtime.sendMessage({ action, targetTabId: tab.id });
  }
  return chrome.tabs.sendMessage(tab.id, { action });
}

function renderMarkupControls() {
  const wrap = document.getElementById('markupControls');
  const tab = currentPage.tab;
  wrap.replaceChildren();
  refreshMarkupControls = null;
  if (!currentPage.notes.length || !Number.isInteger(tab?.id)) return;

  const template = document.getElementById('markupToggleTemplate');
  const markupButton = template.content.firstElementChild.cloneNode(true);
  wrap.append(markupButton);
  let markupHidden;
  let markupStateError;
  let readingMarkupState = false;
  let completedWhileReading;
  const renderMarkupButtonState = (hidden) => {
    markupHidden = hidden;
    markupButton.classList.toggle('is-markup-hidden', hidden === true);
    markupButton.textContent = hidden
      ? tr('extensionShowMarkup', 'Show markup')
      : tr('extensionHideMarkup', 'Hide markup');
    if (hidden === undefined) markupButton.removeAttribute('aria-pressed');
    else markupButton.setAttribute('aria-pressed', String(hidden));
  };
  renderMarkupButtonState();

  // Saved highlights render before the page reports its markup state.
  const refreshState = async (target, loadCompleted = false) => {
    if (
      refreshMarkupControls !== refreshState ||
      target.url !== tab.url ||
      target.status === 'loading'
    ) {
      return;
    }
    if (readingMarkupState) {
      if (loadCompleted) completedWhileReading = target;
      return;
    }
    if (!loadCompleted && markupHidden !== undefined) return;
    readingMarkupState = true;
    markupStateError = undefined;
    if (loadCompleted) renderMarkupButtonState();
    try {
      const action = 'getHighlightMarkupState';
      const response = requireSuccessfulResponse(
        await sendHighlightMarkupAction(tab, action),
        action,
      );
      if (typeof response.hidden !== 'boolean') {
        throw new Error('getHighlightMarkupState response missing hidden');
      }
      if (refreshMarkupControls !== refreshState || completedWhileReading)
        return;
      renderMarkupButtonState(response.hidden);
      if (!markupButton.isConnected) wrap.append(markupButton);
    } catch (error) {
      if (refreshMarkupControls !== refreshState || completedWhileReading)
        return;
      if (globalThis.browserRecallWebExtension?.isRuntimeFailure?.(error)) {
        // A later tab completion can restore the control when its receiver returns.
        markupButton.remove();
      } else {
        markupStateError = error;
      }
    } finally {
      readingMarkupState = false;
      if (completedWhileReading) {
        const completed = completedWhileReading;
        completedWhileReading = undefined;
        void refreshState(completed, true);
      }
    }
  };
  refreshMarkupControls = refreshState;
  void chrome.tabs
    .get(tab.id)
    .then(refreshState)
    .catch((error) => {
      markupStateError = error;
    });

  markupButton.addEventListener('click', () => {
    void runPopupUiMutation('hide-highlight-markup', async () => {
      const target = await chrome.tabs.get(tab.id);
      if (!markupButton.isConnected) return;
      if (target.url !== tab.url) {
        throw new Error(
          tr('extensionNotAvailablePage', 'Not available for this page'),
        );
      }
      if (target.status !== 'loading' && markupStateError) {
        const error = markupStateError;
        void refreshState(target);
        throw error;
      }
      if (target.status === 'loading' || markupHidden === undefined) {
        void refreshState(target);
        throw new Error(
          tr(
            'extensionMarkupPageLoading',
            'Highlight controls are still loading. Try again in a moment.',
          ),
        );
      }
      const action = markupHidden
        ? 'showHighlightMarkup'
        : 'hideHighlightMarkup';
      const response = await sendHighlightMarkupAction(tab, action);
      requireSuccessfulResponse(response, action);
      renderMarkupButtonState(!markupHidden);
    }).catch((error) => showErrorBubble(error.message));
  });
}

chrome.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
  if (tabId === currentPage.tab?.id && changeInfo.status === 'complete') {
    void refreshMarkupControls?.(tab, true);
  }
});

function renderNotes(notes) {
  const container = document.getElementById('highlightList');
  const section = document.getElementById('notesSection');
  if (!Array.isArray(notes)) {
    throw new Error('Popup note projection must be an array');
  }
  currentPage.notes = notes;
  renderMarkupControls();
  const textNotes = currentPage.notes;
  section?.classList.toggle('is-empty', textNotes.length === 0);
  const count = document.getElementById('annotationCount');
  if (count) count.textContent = String(textNotes.length).padStart(2, '0');

  if (textNotes.length === 0) {
    container.replaceChildren();
    hideSection('notesSection');
    return;
  }

  const entries = document.createDocumentFragment();
  const options = {
    deleteWhileEditing: true,
    deleteTitle: tr('extensionDeleteHighlight', 'Delete highlight'),
    editTitle: tr('extensionEditNote', 'Edit note'),
  };
  for (const note of textNotes) {
    entries.append(
      extensionSurface.createHighlightEntry(document, note, options),
    );
  }
  container.replaceChildren(entries);

  bindHighlightActions(container);
  showSection('notesSection');
}

const popupNoteSessions = new Map();

function bindHighlightActions(container) {
  container.querySelectorAll('.note-action-btn.delete').forEach((btn) => {
    btn.addEventListener('click', () => {
      void runPopupUiMutation('delete-note', async () => {
        const item = btn.closest('.highlight-item');
        const noteSlug = item?.dataset.noteSlug;
        if (!noteSlug) return;
        const session = popupNoteSessions.get(item);
        const response = session
          ? await session.remove()
          : await chrome.runtime.sendMessage({
              action: 'deleteNote',
              noteSlug,
            });
        requireSuccessfulResponse(response, 'deleteNote');
        session?.close();
        popupNoteSessions.delete(item);
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (tab?.id) {
          chrome.tabs
            .sendMessage(tab.id, { action: 'removeHighlightMark', noteSlug })
            .catch((error) =>
              logDebug(
                '[popup] Highlight removal message had no receiver:',
                error.message,
              ),
            );
        }
        currentPage.notes = currentPage.notes.filter(
          (n) => n.slug !== noteSlug,
        );
        item.remove();
        const count = document.getElementById('annotationCount');
        if (count) {
          count.textContent = String(currentPage.notes.length).padStart(2, '0');
        }
        if (!currentPage.notes.length) hideSection('notesSection');
      }).catch((error) => showErrorBubble(error.message));
    });
  });

  container.querySelectorAll('.note-action-btn.edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!btn.classList.contains('edit')) return;
      const item = btn.closest('.highlight-item');
      const noteSlug = item?.dataset.noteSlug;
      const note = currentPage.notes.find((n) => n.slug === noteSlug);
      if (!note) return;
      openHighlightNoteEditor(item, note);
    });
  });
}

function openHighlightNoteEditor(item, note) {
  const session = createPopupNoteSession(note, currentPage.tab?.id, (error) =>
    showErrorBubble(error.message),
  );
  popupNoteSessions.set(item, session);
  extensionSurface.openHighlightNoteEditor({
    item,
    note,
    placeholder: tr('extensionAddNote', 'Add a note...', undefined),
    confirmTitle: tr('commonConfirm', 'Confirm', undefined),
    editTitle: tr('extensionEditNote', 'Edit note', undefined),
    onChange: (text) => session.update(text),
    async save(nextNote) {
      let response;
      const saved = await runPopupUiMutation(
        'save-highlight-note',
        async () => {
          response = requireSuccessfulResponse(
            await session.save(nextNote),
            'updateNote',
          );
          if (typeof response.noteSlug !== 'string' || !response.noteSlug) {
            throw new Error('updateNote response missing noteSlug');
          }
        },
      );
      if (!saved)
        throw new Error(
          'Another popup action is still pending; retry saving the note',
        );
      return response;
    },
    onSaved(response) {
      note.slug = response.noteSlug;
      item.dataset.noteSlug = response.noteSlug;
      session.close();
      popupNoteSessions.delete(item);
    },
    onError(error) {
      showErrorBubble(error.message);
    },
  });
}

// Lists — pin current page to lists
function applyPinStateToLists(lists, listId, pinned) {
  if (!Array.isArray(lists)) return;
  const list = lists.find((candidate) => candidate.slug === listId);
  if (!list) return;
  list.containsPage = pinned;
  if (pinned) list.lastActivity = Date.now();
}

function applyLocalListPinState(listId, pinned) {
  applyPinStateToLists(currentPage.summary?.lists, listId, pinned);
}

function escapeCssSelector(value) {
  if (globalThis.CSS && typeof globalThis.CSS.escape === 'function') {
    return globalThis.CSS.escape(value);
  }
  return String(value).replace(/[^a-zA-Z0-9_-]/g, (character) => {
    return `\\${character.codePointAt(0).toString(16)} `;
  });
}

function syncListChipToggle(listId, pinned) {
  const chip = document.querySelector(
    `#listChips .list-chip[data-list-id="${escapeCssSelector(listId)}"]`,
  );
  if (!chip) return false;
  chip.classList.toggle('selected', pinned);
  syncListCountFromSummary();
  return true;
}

function syncListCountFromSummary() {
  const listCount = document.getElementById('listCount');
  if (!listCount) return;
  const lists = Array.isArray(currentPage.summary?.lists)
    ? currentPage.summary.lists
    : [];
  const nextCount = lists.filter((list) => list.containsPage).length;
  listCount.textContent = String(nextCount).padStart(2, '0');
}

function syncListPickerOptionToggle(listId, pinned) {
  const option = document.querySelector(
    `#listPickerHost.list-picker .list-picker-option[data-list-id="${escapeCssSelector(listId)}"]`,
  );
  if (!option) return false;
  option.classList.toggle('selected', pinned);
  const check = option.querySelector('.list-picker-row-check');
  if (check) check.textContent = pinned ? '✓' : '';
  return true;
}

function handleListChipsClick(event) {
  const target = event.target?.closest?.('.list-chip, #listAddBtn');
  if (!target || !event.currentTarget?.contains?.(target)) return;
  if (target.classList.contains('list-chip')) {
    event.preventDefault();
    void runSilentPopupUiMutation('toggle-list-pin', async () => {
      const listId = target.dataset.listId;
      await toggleListPin(listId);
    }).catch((err) => showErrorBubble(err.message));
    return;
  }
  if (target.id === 'listAddBtn') {
    event.stopPropagation();
    void runPopupUiMutation('open-list-picker', async () => {
      if (listPickerElement()) {
        closeListPicker();
        return;
      }
      const lists = currentPage.summary?.lists || [];
      openListPicker(lists);
    }).catch((err) => showErrorBubble(err.message));
  }
}

function renderListChips(listOverride = null) {
  const container = document.getElementById('listChips');
  const lists = listOverride ?? currentPage.summary?.lists;
  if (!Array.isArray(lists)) {
    throw new Error('Popup list projection must be an array');
  }

  const layout = layoutListChips(lists, frozenChipOrder);
  frozenChipOrder = layout.order;
  const listCount = document.getElementById('listCount');
  if (listCount) {
    listCount.textContent = String(layout.pinnedCount).padStart(2, '0');
  }

  const displayLists = layout.lists;
  const existingChips = [...container.querySelectorAll('.list-chip')];
  const canPatchInPlace =
    existingChips.length === displayLists.length &&
    existingChips.every(
      (chip, index) => chip.dataset.listId === displayLists[index]?.slug,
    ) &&
    container.querySelector('.list-add-btn');

  if (canPatchInPlace) {
    existingChips.forEach((chip, index) => {
      const list = displayLists[index];
      const pinned = list.containsPage;
      chip.classList.toggle('selected', pinned);
      chip.dataset.listId = list.slug;
      chip.textContent = list.name;
    });
  } else {
    const chips = document.createDocumentFragment();
    for (const list of displayLists)
      chips.append(createListChip(document, list));
    const add = document.createElement('span');
    add.className = 'list-add-btn';
    add.id = 'listAddBtn';
    add.title = tr('extensionAddToList', 'Add to list');
    add.textContent = '+';
    container.replaceChildren(chips, add);
  }

  if (!listChipsClickBound) {
    container.addEventListener('click', handleListChipsClick);
    listChipsClickBound = true;
  }
  showSection('listSection');
  ensureListSearchCapture();
  focusListSearchCapture();
}

async function sendListPinToggle(listId) {
  return chrome.runtime.sendMessage({
    action: 'toggleListPin',
    listId,
    url: currentPage.url,
    title: currentPage.title || currentPage.tab?.title || '',
  });
}

function requireListPinToggleResponse(response) {
  requireSuccessfulResponse(response, 'toggleListPin');
  if (typeof response.pinned !== 'boolean') {
    throw new Error('toggleListPin response missing boolean pinned');
  }
  return response.pinned;
}

function requireSuccessfulResponse(response, action) {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new Error(`${action} returned no response`);
  }
  if (response.success !== true) {
    throw new Error(response.error || `${action} failed`);
  }
  return response;
}

async function toggleListPin(listId) {
  const response = await sendListPinToggle(listId);
  const pinned = requireListPinToggleResponse(response);
  applyLocalListPinState(listId, pinned);
  syncListChipToggle(listId, pinned);
  return response;
}

function borderBlockSize(element) {
  const style = getComputedStyle(element);
  return (
    Number.parseFloat(style.borderTopWidth) +
    Number.parseFloat(style.borderBottomWidth)
  );
}

function positionListPickerOverlay(wrap, picker, options = {}) {
  if (!wrap || !picker) return null;
  const input = picker.querySelector('#listSearchInput');
  if (!wrap.isConnected || !picker.isConnected || !input) return null;
  const gap = 5;
  const listMaxHeight = 160;
  const listMinHeight = 48;
  const fixedTop = Number.isFinite(options.fixedTop) ? options.fixedTop : null;
  const contentHeight =
    Number.isFinite(options.listContentHeight) && options.listContentHeight > 0
      ? options.listContentHeight
      : listMaxHeight;
  const preferredListHeight = Math.min(listMaxHeight, contentHeight);
  const wrapRect = wrap.getBoundingClientRect();
  const viewportWidth =
    document.documentElement.clientWidth || window.innerWidth || wrapRect.width;
  const viewportHeight =
    document.documentElement.clientHeight ||
    window.innerHeight ||
    wrapRect.bottom + listMaxHeight;
  const width = Math.max(1, Math.min(wrapRect.width, viewportWidth));
  const left = Math.max(0, Math.min(wrapRect.left, viewportWidth - width));

  picker.style.left = `${left}px`;
  picker.style.top = '0px';
  picker.style.width = `${width}px`;

  const inputHeight = input.getBoundingClientRect().height;
  const pickerFrameHeight = borderBlockSize(picker);
  const belowTop = Math.max(gap, wrapRect.bottom + gap);
  const belowSpace =
    viewportHeight - belowTop - inputHeight - gap - pickerFrameHeight;
  const hasBelowSpace = belowSpace >= listMinHeight;
  let pickerTop = belowTop;
  let listHeight = Math.min(preferredListHeight, Math.max(0, belowSpace));

  if (fixedTop !== null) {
    pickerTop = fixedTop;
    listHeight = Math.min(
      preferredListHeight,
      Math.max(
        0,
        viewportHeight - pickerTop - inputHeight - gap - pickerFrameHeight,
      ),
    );
  } else if (!hasBelowSpace) {
    listHeight = Math.min(
      preferredListHeight,
      Math.max(0, viewportHeight - inputHeight - gap * 2 - pickerFrameHeight),
    );
    const blockHeight = inputHeight + listHeight + pickerFrameHeight;
    pickerTop = Math.max(
      gap,
      Math.min(belowTop, viewportHeight - blockHeight - gap),
    );
  }

  picker.style.top = `${pickerTop}px`;
  picker.style.setProperty('--list-picker-list-max-height', `${listHeight}px`);
  return pickerTop;
}

function closeListPicker() {
  const existing = listPickerElement();
  const pickerInput = listPickerInput();
  if (pickerInput) {
    pickerInput.__browserRecallPickerAbort?.abort();
    pickerInput.__browserRecallPickerAbort = null;
    configureListSearchCaptureInput(pickerInput);
  }
  if (existing) {
    existing.className = 'list-picker-host';
    existing.removeAttribute('style');
    document.getElementById('listPickerOptions').replaceChildren();
  }
  document.removeEventListener('click', pickerOutsideClickHandler);
  ensureListSearchCapture();
  focusListSearchCapture();
}

function pickerOutsideClickHandler(e) {
  const picker = listPickerElement();
  if (
    picker &&
    !picker.contains(e.target) &&
    e.target !== listSearchInput() &&
    e.target.id !== 'listAddBtn'
  ) {
    closeListPicker();
  }
}

function configureListPickerInput(input) {
  input.__browserRecallPickerAbort?.abort();
  const AbortControllerCtor =
    input.ownerDocument?.defaultView?.AbortController ||
    globalThis.AbortController;
  input.__browserRecallPickerAbort = new AbortControllerCtor();
  input.className = 'list-picker-input';
  input.type = 'text';
  input.tabIndex = 0;
  input.setAttribute('aria-expanded', 'true');
  input.placeholder = tr(
    'extensionSearchOrCreate',
    'Search or create...',
    undefined,
  );
  input.autocomplete = 'off';
  input.autocapitalize = 'off';
  input.spellcheck = false;
  return input;
}

function isListSearchInputComposing(input) {
  return Boolean(input?.__browserRecallListSearchComposing);
}

function setListSearchInputCursorToEnd(input) {
  if (isListSearchInputComposing(input)) return;
  input.setSelectionRange(input.value.length, input.value.length);
}

function openListPicker(lists, options = {}) {
  const { initialQuery = '', inputElement = null } = options;
  // Close if already open
  if (listPickerElement()) {
    closeListPicker();
    return null;
  }

  const wrap = document.querySelector('.list-chips-wrap');
  if (!wrap) return null;
  const input = inputElement || listSearchCaptureInput();
  if (!input) throw new Error('List search input is missing');
  const shouldRestoreFocus = document.activeElement !== input;
  const picker = document.getElementById('listPickerHost');
  if (!picker || !picker.contains(input)) {
    throw new Error('List picker host is missing its search input');
  }
  configureListPickerInput(input);
  picker.className = 'list-picker';
  positionListPickerOverlay(wrap, picker);

  const listEl = document.getElementById('listPickerList');
  const optionsEl = document.getElementById('listPickerOptions');
  const listRowEl = picker.querySelector('.list-picker-list-row');
  const scrollThumb = document.getElementById('listPickerScrollThumb');
  if (initialQuery) input.value = initialQuery;
  let pickerLists = lists;
  let activePickerIndex = -1;
  let pickerScrollTop = 0;
  let fixedPickerTop = null;

  function isCurrentPicker() {
    return (
      listPickerElement() === picker &&
      picker.isConnected &&
      picker.contains(input) &&
      input.classList.contains('list-picker-input')
    );
  }

  function positionPickerForRenderedRows() {
    if (!isCurrentPicker()) return;
    const renderedHeight = optionsEl.getBoundingClientRect().height;
    const pickerTop = positionListPickerOverlay(wrap, picker, {
      fixedTop: fixedPickerTop,
      listContentHeight: renderedHeight || optionsEl.scrollHeight,
    });
    if (fixedPickerTop === null && pickerTop !== null) {
      fixedPickerTop = pickerTop;
    }
  }

  function scrollRangeForPicker() {
    return Math.max(0, optionsEl.scrollHeight - listEl.clientHeight);
  }

  function setPickerScrollTop(nextScrollTop) {
    const scrollRange = scrollRangeForPicker();
    pickerScrollTop = Math.max(0, Math.min(nextScrollTop, scrollRange));
    optionsEl.style.transform =
      pickerScrollTop > 0 ? `translateY(${-pickerScrollTop}px)` : '';
    updatePickerScrollThumb();
  }

  function updatePickerScrollThumb() {
    if (!scrollThumb) return;
    const scrollRange = scrollRangeForPicker();
    if (scrollRange <= 0 || listEl.clientHeight <= 0) {
      picker.classList.remove('list-picker-has-scroll');
      pickerScrollTop = 0;
      optionsEl.style.transform = '';
      return;
    }

    picker.classList.add('list-picker-has-scroll');
    const trackHeight = listEl.clientHeight;
    const thumbHeight = Math.max(
      12,
      scrollThumb.parentElement?.clientWidth || 0,
    );
    const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
    const thumbTop =
      maxThumbTop === 0
        ? 0
        : Math.round((pickerScrollTop / scrollRange) * maxThumbTop);

    scrollThumb.style.height = `${thumbHeight}px`;
    scrollThumb.style.top = `${thumbTop}px`;
  }

  function schedulePickerScrollThumbUpdate() {
    updatePickerScrollThumb();
    const raf =
      window.requestAnimationFrame || ((callback) => setTimeout(callback, 0));
    raf(updatePickerScrollThumb);
  }

  function pickerOptions() {
    return [...optionsEl.querySelectorAll('.list-picker-option')];
  }

  function setActivePickerIndex(index) {
    const options = pickerOptions();
    listEl.querySelectorAll('.list-picker-option.active').forEach((option) => {
      option.classList.remove('active');
      option.removeAttribute('aria-selected');
    });
    if (!options.length) {
      activePickerIndex = -1;
      input.removeAttribute('aria-activedescendant');
      return null;
    }
    activePickerIndex =
      ((index % options.length) + options.length) % options.length;
    const option = options[activePickerIndex];
    option.classList.add('active');
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    const optionTop = option.offsetTop;
    const optionBottom = optionTop + option.offsetHeight;
    if (optionTop < pickerScrollTop) {
      setPickerScrollTop(optionTop);
    } else if (optionBottom > pickerScrollTop + listEl.clientHeight) {
      setPickerScrollTop(optionBottom - listEl.clientHeight);
    } else {
      updatePickerScrollThumb();
    }
    return option;
  }

  function moveActivePickerIndex(delta) {
    const options = pickerOptions();
    if (!options.length) return null;
    if (activePickerIndex < 0) {
      return setActivePickerIndex(delta > 0 ? 0 : options.length - 1);
    }
    return setActivePickerIndex(activePickerIndex + delta);
  }

  async function activatePickerOption(option) {
    if (!option) return false;
    try {
      if (option.classList.contains('list-picker-create')) {
        const inputVal = input.value.trim();
        if (!inputVal) return true;
        await createListAndPin(inputVal);
        closeListPicker();
        return true;
      }

      const listId = option.dataset.listId;
      if (!listId) return true;
      const response = await sendListPinToggle(listId);
      const pinned = requireListPinToggleResponse(response);
      applyLocalListPinState(listId, pinned);
      applyPinStateToLists(pickerLists, listId, pinned);
      const chipSynced = syncListChipToggle(listId, pinned);
      const pickerSynced = syncListPickerOptionToggle(listId, pinned);
      if (!chipSynced || !pickerSynced) {
        await renderListChips(currentPage.summary?.lists || pickerLists);
      }
      closeListPicker();
      return true;
    } catch (err) {
      showErrorBubble(err.message);
      return true;
    }
  }

  function renderPickerRows() {
    if (!isCurrentPicker()) return;
    const inputVal = input.value.trim();
    const query = inputVal.toLowerCase();
    const filtered = query
      ? pickerLists.filter((list) => list.name.toLowerCase().startsWith(query))
      : pickerLists;

    const rows = document.createDocumentFragment();
    for (const list of filtered) {
      const row = document.createElement('div');
      row.className = 'list-picker-option list-picker-row';
      row.classList.toggle('selected', list.containsPage);
      row.id = `listPickerOption-list-${list.slug}`;
      row.setAttribute('role', 'option');
      row.dataset.listId = list.slug;
      const check = document.createElement('span');
      check.className = 'list-picker-row-check';
      check.textContent = list.containsPage ? '✓' : '';
      const name = document.createElement('span');
      name.textContent = list.name;
      row.append(check, name);
      rows.append(row);
    }

    if (query && !filtered.some((list) => list.name.toLowerCase() === query)) {
      const create = document.createElement('div');
      create.className = 'list-picker-option list-picker-create';
      create.id = 'listPickerCreate';
      create.setAttribute('role', 'option');
      create.textContent = tr(
        'extensionCreateListNamed',
        `Create "${inputVal}"`,
        [inputVal],
      );
      rows.append(create);
    }

    if (!rows.hasChildNodes()) {
      const empty = document.createElement('div');
      empty.style.cssText =
        'padding: 8px 10px; font-size: 11px; color: #999; text-align: center;';
      empty.textContent = tr('extensionNoLists', 'No lists');
      rows.append(empty);
    }

    optionsEl.replaceChildren(rows);
    pickerScrollTop = 0;
    optionsEl.style.transform = '';
    positionPickerForRenderedRows();
    schedulePickerScrollThumbUpdate();
    if (activePickerIndex >= pickerOptions().length) activePickerIndex = -1;
    if (activePickerIndex >= 0) setActivePickerIndex(activePickerIndex);
    else input.removeAttribute('aria-activedescendant');

    // Attach click handlers to rows
    optionsEl.querySelectorAll('.list-picker-row').forEach((row) => {
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        const runMutation = row.classList.contains('list-picker-create')
          ? runPopupUiMutation
          : runSilentPopupUiMutation;
        void runMutation('activate-list-picker-option', async () => {
          await activatePickerOption(row);
        }).catch((err) => showErrorBubble(err.message));
      });
    });

    const createBtn = document.getElementById('listPickerCreate');
    if (createBtn) {
      createBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void runPopupUiMutation('activate-list-picker-option', async () => {
          await activatePickerOption(createBtn);
        }).catch((err) => showErrorBubble(err.message));
      });
    }
  }

  renderPickerRows();
  if (inputElement) {
    if (document.activeElement !== input) input.focus({ preventScroll: true });
  } else if (shouldRestoreFocus) {
    // Use setTimeout to avoid the click event that opened the picker from immediately focusing away.
    setTimeout(() => {
      input.focus();
      setListSearchInputCursorToEnd(input);
    }, 0);
  }

  input.addEventListener(
    'input',
    () => {
      activePickerIndex = -1;
      renderPickerRows();
    },
    { signal: input.__browserRecallPickerAbort.signal },
  );

  listRowEl.addEventListener(
    'wheel',
    (e) => {
      const scrollRange = scrollRangeForPicker();
      if (scrollRange <= 0) return;
      e.preventDefault();
      setPickerScrollTop(pickerScrollTop + e.deltaY);
    },
    { passive: false, signal: input.__browserRecallPickerAbort.signal },
  );

  async function handlePickerKeydown(e) {
    if (isImeCompositionKeyEvent(e)) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveActivePickerIndex(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveActivePickerIndex(-1);
    } else if (e.key === 'Enter') {
      if (isPopupUiMutating()) {
        e.preventDefault();
        return;
      }
      const activeOption = listEl.querySelector('.list-picker-option.active');
      if (activeOption) {
        e.preventDefault();
        const runMutation = activeOption.classList.contains(
          'list-picker-create',
        )
          ? runPopupUiMutation
          : runSilentPopupUiMutation;
        await runMutation('activate-list-picker-option', async () => {
          await activatePickerOption(activeOption);
        });
        if (listPickerElement() && document.body.contains(input)) {
          input.focus({ preventScroll: true });
        }
        return;
      }
      const inputVal = input.value.trim();
      if (!inputVal) return;
      const exactMatch = pickerLists.find(
        (c) => c.name.toLowerCase() === inputVal.toLowerCase(),
      );
      const runMutation = exactMatch
        ? runSilentPopupUiMutation
        : runPopupUiMutation;
      await runMutation('activate-list-picker-option', async () => {
        try {
          if (exactMatch) {
            await toggleListPin(exactMatch.slug);
            if (
              !document.querySelector(
                `#listChips .list-chip[data-list-id="${escapeCssSelector(exactMatch.slug)}"]`,
              )
            ) {
              await renderListChips(currentPage.summary?.lists || pickerLists);
            }
            closeListPicker();
          } else {
            await createListAndPin(inputVal);
            closeListPicker();
          }
        } catch (err) {
          showErrorBubble(err.message);
        }
      });
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeListPicker();
    }
  }

  input.addEventListener('keydown', handlePickerKeydown, {
    signal: input.__browserRecallPickerAbort.signal,
  });

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.target === input || !listPickerElement()) return;
      if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(e.key)) return;
      if (isEditableEventTarget(e.target)) return;
      if (
        e.target !== document.body &&
        e.target !== document.documentElement &&
        !picker.contains(e.target) &&
        !e.target?.closest?.('.list-chip, .list-add-btn')
      ) {
        return;
      }
      void handlePickerKeydown(e);
    },
    { signal: input.__browserRecallPickerAbort.signal },
  );

  // Close on outside click (deferred to avoid catching the opening click)
  setTimeout(() => {
    document.addEventListener('click', pickerOutsideClickHandler);
  }, 0);

  return { input };
}

let listSearchShortcutOpening = false;

function shouldFocusListSearchCapture() {
  const doc = globalThis.document;
  if (!doc) return false;
  if (isPopupUiMutating()) return false;
  if (doc.getElementById('errorBubble')?.contains(doc.activeElement))
    return false;
  if (popupShellState.surface !== 'dashboard') return false;
  if (!doc.getElementById('dashboardContent')) return false;
  if (listPickerElement()) return false;
  if (!currentPage.url) return false;
  const input = listSearchCaptureInput();
  if (isEditableEventTarget(doc.activeElement) && doc.activeElement !== input)
    return false;
  return true;
}

function listSearchCaptureInput() {
  const input = listSearchInput();
  return input?.classList.contains('list-search-capture') ? input : null;
}

function listSearchInput() {
  return document.getElementById('listSearchInput');
}

function listPickerInput() {
  const input = listSearchInput();
  return input?.classList.contains('list-picker-input') ? input : null;
}

function listPickerElement() {
  const picker = document.getElementById('listPickerHost');
  return picker?.classList.contains('list-picker') ? picker : null;
}

function focusListSearchCapture() {
  if (!shouldFocusListSearchCapture()) return;
  const input = listSearchInput();
  if (!input) return;
  if (document.activeElement !== input) input.focus({ preventScroll: true });
  if (input.value || isListSearchInputComposing(input)) {
    void openListPickerFromTyping(input.value, input);
  }
}

function restoreOrionListSearchFocus() {
  const input = listSearchCaptureInput();
  if (
    !input ||
    !shouldFocusListSearchCapture() ||
    isListSearchInputComposing(input)
  ) {
    return;
  }
  // Orion can leave keyboard focus on the page even when its popup reports
  // this input as focused. Renew focus after the native popup is visible.
  if (document.activeElement === input) input.blur();
  focusListSearchCapture();
}

function configureListSearchCaptureInput(input) {
  input.className = 'list-search-capture';
  input.type = 'text';
  input.tabIndex = -1;
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  input.removeAttribute('placeholder');
  input.autocomplete = 'off';
  input.autocapitalize = 'off';
  input.spellcheck = false;
  input.value = '';
  input.__browserRecallListSearchComposing = false;
  return input;
}

function bindListSearchCapture() {
  const input = listSearchCaptureInput();
  if (!input || boundListSearchCaptureInputs.has(input)) return;
  boundListSearchCaptureInputs.add(input);
  input.addEventListener('input', (event) => {
    if (!input.classList.contains('list-search-capture')) return;
    if (!input.value) return;
    if (!currentPage.url || popupShellState.surface !== 'dashboard') return;
    void openListPickerFromTyping(input.value, input);
  });
  input.addEventListener('compositionstart', () => {
    input.__browserRecallListSearchComposing = true;
    if (!input.classList.contains('list-search-capture')) return;
    if (!currentPage.url || popupShellState.surface !== 'dashboard') return;
    void openListPickerFromTyping(input.value, input);
  });
  input.addEventListener('compositionend', () => {
    input.__browserRecallListSearchComposing = false;
  });
}

function ensureListSearchCapture() {
  const input = listSearchInput();
  if (!input) throw new Error('List search input is missing');
  bindListSearchCapture();
  return input;
}

async function openListPickerFromTyping(
  initialQuery = '',
  inputElement = null,
) {
  if (isPopupUiMutating()) return;
  if (!currentPage.summary) {
    await popupInitialization;
    if (!currentPage.summary || popupShellState.surface !== 'dashboard') return;
  }
  const existingInput = listPickerInput();
  if (existingInput) {
    if (initialQuery) {
      existingInput.value = initialQuery;
      existingInput.dispatchEvent(new Event('input', { bubbles: true }));
      setListSearchInputCursorToEnd(existingInput);
    }
    existingInput.focus();
    return;
  }

  if (listSearchShortcutOpening) return;
  listSearchShortcutOpening = true;
  try {
    const lists = currentPage.summary?.lists || [];
    const pickerController = openListPicker(lists, { inputElement });
    if (initialQuery && pickerController?.input && !inputElement) {
      pickerController.input.value = initialQuery;
      pickerController.input.dispatchEvent(
        new Event('input', { bubbles: true }),
      );
      setListSearchInputCursorToEnd(pickerController.input);
    }
  } catch (error) {
    showErrorBubble(error.message);
  } finally {
    listSearchShortcutOpening = false;
  }
}

function handleListSearchShortcut(event) {
  if (event.defaultPrevented) return;
  if (event.target?.closest?.('#errorBubble')) return;
  if (isPopupUiMutating()) return;
  if (!isPrintableKeyEvent(event)) return;
  if (isImeCompositionKeyEvent(event)) return;
  if (isEditableEventTarget(event.target)) return;
  if (popupShellState.surface !== 'dashboard') return;
  if (!document.getElementById('dashboardContent')) return;

  event.preventDefault();
  void openListPickerFromTyping(event.key);
}

async function createListAndPin(name) {
  const lists = currentPage.summary?.lists || [];
  if (lists.some((c) => c.name === name)) return;

  const resp = await chrome.runtime.sendMessage({
    action: 'createListAndPin',
    name,
    url: currentPage.url,
    title: currentPage.title || currentPage.tab?.title || '',
  });
  requireSuccessfulResponse(resp, 'createListAndPin');
  const listId = resp?.listId;
  if (!listId || resp.pinned !== true) {
    throw new Error('Desktop did not create and pin the list');
  }

  const list = {
    slug: listId,
    name,
    containsPage: true,
    lastActivity: Date.now(),
  };
  lists.push(list);
  await renderListChips(lists);

  logDebug('[popup] Created list and pinned page:', name, listId);
}

// The background owns recording state for popup and content-script consumers.
async function loadRecordingState() {
  if (recordingUiState.hydrated) {
    return { paused: recordingUiState.paused };
  }
  const recording = requireSuccessfulResponse(
    await chrome.runtime.sendMessage({ action: 'getRecordingState' }),
    'getRecordingState',
  );
  if (recording.mode !== 'default' && recording.mode !== 'private') {
    throw new Error('Recording state must have mode default or private');
  }
  recordingUiState.paused = recording.mode === 'private';
  recordingUiState.hydrated = true;
  applyRecordingBarState();
  return { paused: recordingUiState.paused };
}

async function saveRecordingState(paused) {
  requireSuccessfulResponse(
    await chrome.runtime.sendMessage({
      action: 'setRecordingPaused',
      paused,
    }),
    'setRecordingPaused',
  );
}

function applyRecordingBarState() {
  const bar = document.getElementById('recordingBar');
  const button = document.getElementById('recordingToggle');
  const label = document.getElementById('recordingLabel');
  if (!bar || !button || !label) return;

  const paused = recordingUiState.paused;
  const pending = isPopupUiMutating();
  bar.classList.toggle('is-paused', paused);
  button.disabled = pending;
  button.setAttribute('aria-disabled', pending ? 'true' : 'false');
  button.setAttribute('aria-pressed', paused ? 'true' : 'false');
  button.title = pending
    ? tr('extensionUpdatingTracing', 'Updating tracing', undefined)
    : paused
      ? tr('extensionResumeTracing', 'Resume tracing', undefined)
      : tr('extensionPauseTracing', 'Pause tracing', undefined);
  label.textContent = tr('extensionName', 'Browser Recall', undefined);
}

async function renderRecordingBar() {
  await loadRecordingState();
  applyRecordingBarState();
}

async function handleRecordingToggleClick() {
  await loadRecordingState();
  const paused = recordingUiState.paused;
  const nextPaused = !paused;
  try {
    await saveRecordingState(nextPaused);
    recordingUiState.paused = nextPaused;
    const transitionGeneration = nextCurrentPageGeneration();
    applyRecordingBarState();

    // Resuming recording: read the current page details.
    if (paused && !nextPaused && currentPage.tab) {
      const resumedTab = currentPage.tab;
      await resumeDashboard(resumedTab, transitionGeneration);
      return;
    }

    if (paused && !nextPaused) {
      restoreDashboardContent();
      return;
    }

    // Pausing recording: hide page details while keeping the DOM stable.
    if (nextPaused) {
      renderBannerOnly();
    }
  } catch (error) {
    // The background may have committed the global state before a toolbar update
    // failed. Read the committed state so the toggle remains truthful.
    recordingUiState.hydrated = false;
    await loadRecordingState();
    throw error;
  } finally {
    applyRecordingBarState();
  }
}

// Recording toggle handler
document.getElementById('recordingToggle').addEventListener('click', () => {
  void runPopupUiMutation('recording-toggle', handleRecordingToggleClick).catch(
    (error) => {
      logError('[popup] Recording toggle failed:', error);
      renderPageDiagnostic({
        title: tr('extensionActionFailed', 'Action failed', undefined),
        message: error.message,
      });
    },
  );
});

// Title editing
function startEditingTitle() {
  if (isPopupUiMutating()) return;
  const titleEl = document.getElementById('pageTitle');
  const currentTitle = titleEl.textContent;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'page-title-input';
  input.value = currentTitle;

  titleEl.replaceWith(input);
  input.focus();
  input.select();

  async function saveTitle() {
    const newTitle = input.value.trim() || currentTitle;
    const newTitleEl = document.createElement('div');
    newTitleEl.className = 'page-title';
    newTitleEl.id = 'pageTitle';
    newTitleEl.textContent = newTitle;
    newTitleEl.addEventListener('click', startEditingTitle);
    input.replaceWith(newTitleEl);

    if (newTitle !== currentTitle && currentPage.entry) {
      currentPage.entry.user_title = newTitle;
      currentPage.title = newTitle;
      await enqueuePopupUiMutation('save-title', async () => {
        const response = await chrome.runtime.sendMessage({
          action: 'recordPageActivity',
          url: currentPage.entry.url,
          user_title: newTitle,
        });
        requireSuccessfulResponse(response, 'recordPageActivity');
        logDebug('[popup] User title updated to:', newTitle);
      }).catch((error) => {
        logError('[popup] Failed to save user title:', error);
      });
    }
  }

  input.addEventListener('blur', saveTitle);
  input.addEventListener('keydown', (e) => {
    if (isImeCompositionKeyEvent(e)) return;
    if (e.key === 'Enter') {
      input.blur();
    } else if (e.key === 'Escape') {
      input.value = currentTitle;
      input.blur();
    }
  });
}

document
  .getElementById('pageTitle')
  .addEventListener('click', startEditingTitle);
document.addEventListener('keydown', handleListSearchShortcut);

document.getElementById('pageUrl').addEventListener('click', async () => {
  if (!currentPage.url) return;
  await chrome.tabs.create({ url: currentPage.url });
});

// Open the desktop app to Explore. Page detail can be inaccurate before checkpointing.
document.querySelector('.recording-copy').addEventListener('click', () => {
  openDesktopApp();
});

// Capture button handler
document.getElementById('captureBtn').addEventListener('click', () => {
  void runPopupUiMutation('capture-frame', async () => {
    const btn = document.getElementById('captureBtn');
    btn.disabled = true;
    btn.textContent = tr('extensionCapturing', 'Capturing...', undefined);

    try {
      logDebug('[popup] Capturing snapshot...');
      const resp = await chrome.runtime.sendMessage({
        action: 'captureCurrentPageFromPopup',
      });
      logDebug('[popup] Capture response:', resp);
      if (resp?.success === true) {
        await refreshCurrentPageSummary();
        if (resp.warning) {
          showErrorBubble(resp.warning);
        }
      } else {
        logDebug('[popup] Capture failed:', resp);
        showErrorBubble(
          resp?.error || tr('extensionCaptureFailed', 'Capture failed'),
        );
      }
    } catch (error) {
      logError('[popup] Capture error:', error);
      showErrorBubble(
        error.message || tr('extensionCaptureFailed', 'Capture failed'),
      );
    }

    btn.disabled = false;
    btn.textContent = tr('extensionCaptureFrame', 'CAPTURE FRAME', undefined);
  }).catch((error) => showErrorBubble(error.message));
});

// ─── showDashboard phases ────────────────────────────────────────────

function restoreDashboardContent() {
  const diagnosticVisible =
    document.getElementById('pageDiagnosticSection')?.style.display !== 'none';
  setPopupSurface(diagnosticVisible ? 'diagnostic' : 'dashboard');
}

async function resolvePageIdentity(tab) {
  const effectiveUrl = tab._effectiveUrl || tab.url;
  const title = tab._effectiveTitle || tab.title || '';
  const slug = tab._effectiveSlug || generateSlugFromUrl(effectiveUrl);
  return { slug, url: effectiveUrl, title };
}

function transientPageView(slug, summary) {
  return {
    slug,
    url: summary.url,
    title: summary.displayTitle,
    visitDates: [],
    hasSnapshots: false,
    transient: true,
  };
}

function validatePopupSummary(summary) {
  if (
    summary?.success !== true ||
    typeof summary.url !== 'string' ||
    typeof summary.displayTitle !== 'string' ||
    typeof summary.access?.blacklisted !== 'boolean' ||
    typeof summary.access?.hasVisitHistory !== 'boolean' ||
    !Array.isArray(summary.notes) ||
    !Array.isArray(summary.snapshots) ||
    !Array.isArray(summary.lists) ||
    (summary.page !== null &&
      (typeof summary.page !== 'object' || Array.isArray(summary.page)))
  ) {
    throw new Error('Desktop returned an incomplete popup summary');
  }
}

async function renderDashboardSummary(tab, identity, summary, options = {}) {
  const {
    generation = currentPage.generation,
    resetSections = true,
    renderSections = true,
    renderLists = false,
    finish = false,
  } = options;
  validatePopupSummary(summary);
  if (generation !== currentPage.generation) return false;
  if (summary.access.blacklisted && !summary.access.hasVisitHistory) {
    currentPage.pageSummaryState = 'succeeded';
    renderBlacklistDiagnostic(tab, summary.url || identity.url || tab.url);
    return false;
  }
  if (resetSections) resetDashboardSections();
  else clearPageDiagnosticSection();
  const page = summary.page || transientPageView(identity.slug, summary);
  const title = page.user_title ? page.user_title : summary.displayTitle;
  if (generation !== currentPage.generation) return false;
  currentPage.summary = { ...summary, page };
  currentPage.entry = page;
  currentPage.pageSummaryState = 'succeeded';
  currentPage.title = title || '';
  currentPage.url = page.url || identity.url;
  document.getElementById('pageTitle').textContent = currentPage.title;
  document.getElementById('pageUrl').textContent = currentPage.url;
  renderVisitsAndLikes(page);
  if (renderSections) {
    renderSnapshots(summary.snapshots);
    renderNotes(summary.notes);
  }
  if (renderLists) renderListChips(summary.lists);
  if (finish) {
    await finishDashboardRender(tab, generation);
    if (generation !== currentPage.generation) return false;
    schedulePendingLivePopupRefresh();
  }
  logDebug(
    `[popup] Loaded ${summary.notes.length} notes, ${summary.snapshots.length} snapshots, ${summary.lists.length} lists`,
  );
  return true;
}

async function fetchAndRenderPageData(tab, identity, options = {}) {
  const generation = currentPage.generation;
  currentPage.entry = null;
  currentPage.pageSummaryState = 'loading';

  try {
    const url = currentPage.url || tab.url;
    logDebug(`[popup] Fetching page summary for url=${url}`);
    const summary = await chrome.runtime.sendMessage({
      action: 'getPageSummary',
      url,
      title: currentPage.title || tab.title || url,
    });
    if (generation !== currentPage.generation) return false;
    logDebug('[popup] getPageSummary response:', summary);

    if (summary?.success) {
      return await renderDashboardSummary(tab, identity, summary, {
        ...options,
        generation,
      });
    } else {
      currentPage.pageSummaryState = 'failed';
      logDebug('[popup] getPageSummary returned failure:', summary);
      const connector = await refreshDesktopConnectorState();
      if (connector?.state === 'connected' && connector?.deviceId) {
        showDesktopDataUnavailable(
          summary?.error ||
            tr(
              'extensionDesktopPageDataUnavailable',
              'Desktop page data unavailable.',
              undefined,
            ),
          {
            reason: 'popup-page-summary-failed',
            summary,
            connector,
            url: currentPage.url || tab.url,
          },
        );
      } else {
        renderConnectorDiagnostic(connector);
      }
      return false;
    }
  } catch (error) {
    if (generation !== currentPage.generation) return false;
    currentPage.pageSummaryState = 'failed';
    logError('[popup] Could not load page summary:', error);
    const connector = await refreshDesktopConnectorState();
    if (connector?.state === 'connected' && connector?.deviceId) {
      showDesktopDataUnavailable(
        error.message ||
          tr(
            'extensionDesktopPageDataUnavailable',
            'Desktop page data unavailable.',
            undefined,
          ),
        {
          reason: 'popup-page-summary-error',
          error: error.message || String(error),
          connector,
          url: currentPage.url || tab.url,
        },
      );
    } else {
      renderConnectorDiagnostic(connector);
    }
    return false;
  }
}

async function refreshCurrentPageSummary(options = {}) {
  const { renderSections = true, renderLists = true, finish = false } = options;
  if (!currentPage.tab || !currentPage.url) return;
  const { paused } = await loadRecordingState();
  if (
    paused ||
    !['dashboard', 'diagnostic'].includes(popupShellState.surface) ||
    !document.getElementById('dashboardContent')
  ) {
    await renderRecordingBar();
    return;
  }
  const generation = nextCurrentPageGeneration();
  const identity = {
    slug: currentPage.slug,
    url: currentPage.url,
    title: currentPage.title,
  };
  const updated = await fetchAndRenderPageData(currentPage.tab, identity, {
    resetSections: false,
    renderSections,
    renderLists,
    finish,
  });
  if (!updated || generation !== currentPage.generation) return;
  await renderRecordingBar();
}

function schedulePendingLivePopupRefresh() {
  if (document.documentElement.hasAttribute('data-popup-hidden')) return;
  if (!currentPage.slug) {
    pendingLivePopupMutations = [];
    return;
  }
  if (
    !pendingLivePopupMutations.length ||
    livePopupRefreshQueued ||
    (popupShellState.surface === 'diagnostic' &&
      currentPage.pageSummaryState === 'loading')
  ) {
    return;
  }
  livePopupRefreshQueued = true;
  void enqueuePopupUiMutation('refresh-live-popup-mutation', async () => {
    const mutations = pendingLivePopupMutations;
    pendingLivePopupMutations = [];
    if (
      !mutations.some((mutation) =>
        affectsPopupPage(mutation, currentPage.slug),
      )
    )
      return;
    const showDashboard = popupShellState.surface === 'diagnostic';
    await refreshCurrentPageSummary({
      renderSections: showDashboard,
      renderLists:
        showDashboard ||
        mutations.some(({ type }) => type === 'lists' || type === 'pins'),
      finish: showDashboard,
    });
  })
    .catch((error) => {
      logDebug('[popup] live refresh failed:', error.message);
    })
    .finally(() => {
      livePopupRefreshQueued = false;
      schedulePendingLivePopupRefresh();
    });
}

chrome.runtime.onMessage.addListener((request) => {
  if (request?.action !== 'mutation') return;
  const { type, affectsPopup } = request;
  if (
    (type === 'lists' ||
      type === 'pins' ||
      (type === 'history' && affectsPopup === true)) &&
    affectsPopupPage(request, currentPage.slug)
  ) {
    pendingLivePopupMutations.push(request);
    schedulePendingLivePopupRefresh();
  }
});

function renderPageDashboardShell(options = {}) {
  const { updateRecordingBar = true } = options;
  hideElement('blacklisted');
  replaceConnectorDiagnosticOwner(false);
  setPopupSurface('dashboard');
  if (updateRecordingBar) void renderRecordingBar();
}

function showDashboardUI(options = {}) {
  renderPageDashboardShell(options);
  ensureListSearchCapture();
  focusListSearchCapture();
  const frame =
    globalThis.requestAnimationFrame ||
    globalThis.window?.requestAnimationFrame ||
    ((callback) => setTimeout(callback, 0));
  frame(() => {
    focusListSearchCapture();
  });
}

function scheduleDelayedTitleCheck(tab, initialTitle) {
  if (currentPage.entry?.user_title) return;
  setTimeout(async () => {
    try {
      const [freshTab] = await chrome.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (!freshTab || freshTab.id !== tab.id) return;

      const freshTitle = freshTab.title || '';
      if (freshTitle === initialTitle) return;

      const titleEl = document.getElementById('pageTitle');
      if (!titleEl || titleEl.textContent !== initialTitle) return;

      titleEl.textContent = freshTitle;
      await chrome.runtime.sendMessage({
        action: 'recordPageActivity',
        url: tab.url,
        title: freshTitle,
      });
      if (currentPage.entry) currentPage.entry.title = freshTitle;
      logDebug('[popup] Auto-updated title to:', freshTitle);
    } catch (error) {
      logDebug('[popup] Title re-check failed:', error);
    }
  }, 1000);
}

async function finishDashboardRender(tab, generation) {
  await renderRecordingBar();
  if (generation !== currentPage.generation) return;
  showDashboardUI({ updateRecordingBar: false });
  scheduleDelayedTitleCheck(tab, tab.title || '');
}

async function resumeDashboard(tab, generation) {
  // Recording policy belongs to the background. Resume only reads daemon data.
  try {
    await resolveEffectiveUrl(tab);
  } catch (error) {
    if (generation === currentPage.generation) {
      showPageIdentityFailure(error, tab);
    }
    return;
  }
  if (generation !== currentPage.generation) return;
  await showDashboard(tab);
}

// Show dashboard for a tab: set up state, fetch data, render sections
async function showDashboard(tab) {
  replaceConnectorDiagnosticOwner(false);
  const generation = nextCurrentPageGeneration();
  const previousSlug = currentPage.slug;
  const identity = await resolvePageIdentity(tab);
  if (generation !== currentPage.generation) return;
  if (identity.slug !== previousSlug) frozenChipOrder = null;
  resetCurrentPageIdentity({ ...identity, tab });
  await fetchAndRenderPageData(tab, identity, {
    renderLists: true,
    finish: true,
  });
}

// ─── Init phases ─────────────────────────────────────────────────────

async function verifyDeviceIdentity(connector) {
  if (connector?.deviceId) return connector.deviceId;
  throw new Error(
    tr(
      'extensionDesktopNotConnectedRefresh',
      'Browser Recall Desktop is not connected yet. Start the desktop app and refresh from the popup.',
      undefined,
    ),
  );
}

async function resolveActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (
    !tab ||
    (isUnavailablePageUrl(tab.url) && !isSnapshotViewerUrl(tab.url))
  ) {
    showUnavailablePage(
      tr('extensionNotAvailablePage', 'Not available for this page', undefined),
    );
    return null;
  }
  return tab;
}

function isSnapshotViewerUrl(url) {
  return (
    typeof url === 'string' &&
    url.startsWith(chrome.runtime.getURL('snapshot-viewer.html'))
  );
}

async function resolveEffectiveUrl(tab) {
  const response = await chrome.runtime.sendMessage({
    action: 'resolvePopupPageIdentity',
    tabId: tab.id,
  });
  const identity = response?.identity;
  if (
    response?.success !== true ||
    !identity ||
    typeof identity.slug !== 'string' ||
    !identity.slug ||
    typeof identity.url !== 'string' ||
    !identity.url ||
    typeof identity.title !== 'string'
  ) {
    const error = new Error(
      response?.error || 'Popup page identity response is invalid',
    );
    if (typeof response?.code === 'string') error.code = response.code;
    throw error;
  }
  tab._effectiveSlug = identity.slug;
  tab._effectiveUrl = identity.url;
  tab._effectiveTitle = identity.title;
}

async function handlePrivateMode(tab) {
  const { paused } = await loadRecordingState();
  if (!paused) return false;
  currentPage.tab = tab;
  renderBannerOnly();
  revealPopup();
  return true;
}

function renderBlacklistDiagnostic(tab, effectiveUrl) {
  renderPageDiagnostic({
    title: tr('extensionBlacklisted', 'Blacklisted', undefined),
    message: tab.url,
    actions: [
      {
        id: 'captureOnceBtn',
        className: 'capture-once-btn',
        label: tr('extensionCaptureIt', 'Capture It', undefined),
        onClick: (event) => {
          const btn = event.currentTarget;
          void runPopupUiMutation('capture-blacklisted-page', async () => {
            btn.disabled = true;
            btn.textContent = tr(
              'extensionCapturing',
              'Capturing...',
              undefined,
            );

            try {
              const slug = generateSlugFromUrl(effectiveUrl);
              const activityResponse = await chrome.runtime.sendMessage({
                action: 'recordPageActivity',
                url: effectiveUrl,
                title: tab.title || null,
                slug,
                isInitialLoad: true,
                bypassBlacklist: true,
              });
              requireSuccessfulResponse(activityResponse, 'recordPageActivity');
              const resp = await chrome.runtime.sendMessage({
                action: 'captureCurrentPageFromPopup',
              });
              if (resp?.success === true && resp.warning) {
                showErrorBubble(resp.warning);
              } else if (resp?.success !== true) {
                showErrorBubble(
                  resp?.error || tr('extensionCaptureFailed', 'Capture failed'),
                );
              }
              logDebug('[popup] Capture once completed for blacklisted page');
            } catch (error) {
              logError('[popup] Capture once failed:', error);
              showErrorBubble(
                error.message || tr('extensionCaptureFailed', 'Capture failed'),
              );
            }

            await showDashboard(tab);
          }).catch((error) => showErrorBubble(error.message));
        },
      },
      {
        id: 'blacklistSettingsLink',
        label: tr('extensionManageSettings', 'Manage in Settings', undefined),
        onClick: () => openDesktopApp('settings'),
      },
    ],
  });
}

function popupBootstrapToken() {
  return new URL(window.location.href).searchParams.get('bootstrap');
}

function popupActionTabId() {
  const value = new URL(window.location.href).searchParams.get('actionTabId');
  if (!value) return null;
  const tabId = Number(value);
  return Number.isSafeInteger(tabId) && tabId > 0 ? tabId : null;
}

let popupBootstrapLifecyclePort = null;

async function consumePopupBootstrap() {
  const token = popupBootstrapToken();
  if (!token) return null;
  const targetTabId = popupActionTabId();
  popupBootstrapLifecyclePort = chrome.runtime.connect({
    name: `popup-bootstrap:${token}:${targetTabId ?? ''}`,
  });
  popupBootstrapLifecyclePort.onDisconnect.addListener(() => {
    popupBootstrapLifecyclePort = null;
  });
  // Background prepared the popup model before opening this URL. The token is
  // an in-memory one-shot handoff, not extension-side product persistence.
  const response = await chrome.runtime.sendMessage({
    action: 'consumePopupBootstrap',
    token,
    ...(targetTabId === null ? {} : { targetTabId }),
  });
  if (response?.success === true && response.missing === true) {
    popupBootstrapLifecyclePort.disconnect?.();
    popupBootstrapLifecyclePort = null;
    return null;
  }
  if (response?.success !== true) {
    throw new Error(response?.error || 'Popup bootstrap consume failed');
  }
  if (
    !response.bootstrap ||
    typeof response.bootstrap !== 'object' ||
    Array.isArray(response.bootstrap)
  ) {
    throw new Error('Popup bootstrap response is missing its prepared model');
  }
  const notification = response.errorNotification;
  if (
    notification != null &&
    (typeof notification !== 'object' ||
      typeof notification.message !== 'string' ||
      !notification.message ||
      typeof notification.detail !== 'string' ||
      !notification.detail ||
      typeof notification.pageUrl !== 'string' ||
      !notification.pageUrl)
  ) {
    throw new Error('Popup error notification is invalid');
  }
  return {
    bootstrap: response.bootstrap,
    errorNotification: notification,
  };
}

async function renderPreparedDashboard(bootstrap) {
  replaceConnectorDiagnosticOwner(false);
  const generation = nextCurrentPageGeneration();
  const tab = bootstrap.tab;
  const identity = bootstrap.identity;
  const summary = bootstrap.summary;
  if (!tab || !identity || typeof identity !== 'object') {
    throw new Error('Prepared popup is missing tab identity');
  }
  if (
    typeof identity.slug !== 'string' ||
    typeof identity.url !== 'string' ||
    typeof identity.title !== 'string'
  ) {
    throw new Error('Prepared popup identity is incomplete');
  }
  if (identity.slug !== currentPage.slug) frozenChipOrder = null;
  resetCurrentPageIdentity({ ...identity, tab });
  await renderDashboardSummary(tab, identity, summary, {
    generation,
    renderLists: true,
    finish: true,
  });
}

async function renderPreparedPopup(bootstrap) {
  if (!bootstrap || typeof bootstrap !== 'object' || Array.isArray(bootstrap)) {
    throw new Error('Prepared popup model must be an object');
  }
  if (typeof bootstrap.mode !== 'string') {
    throw new Error('Prepared popup model is missing its mode');
  }
  if (bootstrap.tab && typeof bootstrap.tab === 'object') {
    currentPage.tab = bootstrap.tab;
  }

  // Session storage is the authority for the recording control.
  const { paused } = await loadRecordingState();
  if (
    paused &&
    (bootstrap.mode === 'private' || bootstrap.mode === 'dashboard')
  ) {
    renderBannerOnly();
    revealPopup();
    return;
  }
  if (bootstrap.mode === 'private') {
    if (!bootstrap.tab || typeof bootstrap.tab !== 'object') {
      throw new Error('Private popup model is missing its tab');
    }
    await showDashboard(bootstrap.tab);
    return;
  }

  switch (bootstrap.mode) {
    case 'connector-diagnostic':
      renderConnectorDiagnostic(bootstrap.connector);
      return;
    case 'unavailable':
      if (typeof bootstrap.message !== 'string' || !bootstrap.message) {
        throw new Error('Unavailable popup model is missing its message');
      }
      showUnavailablePage(bootstrap.message);
      return;
    case 'blacklisted': {
      if (
        !bootstrap.tab ||
        typeof bootstrap.tab !== 'object' ||
        typeof bootstrap.identity?.url !== 'string' ||
        !bootstrap.identity.url
      ) {
        throw new Error('Blacklisted popup model is missing its page identity');
      }
      resetCurrentPageIdentity({ ...bootstrap.identity, tab: bootstrap.tab });
      renderBlacklistDiagnostic(bootstrap.tab, bootstrap.identity.url);
      return;
    }
    case 'data-unavailable':
      if (typeof bootstrap.error !== 'string' || !bootstrap.error) {
        throw new Error('Data-unavailable popup model is missing its error');
      }
      showDesktopDataUnavailable(bootstrap.error, bootstrap.diagnostic);
      return;
    case 'dashboard':
      await renderPreparedDashboard(bootstrap);
      return;
    default:
      throw new Error(`Unknown prepared popup mode: ${bootstrap.mode}`);
  }
}

// Initialize popup
async function loadConnectedDashboard(connector) {
  await verifyDeviceIdentity(connector);

  const tab = await resolveActiveTab();
  if (!tab) return;
  if (await handlePrivateMode(tab)) return;
  try {
    await resolveEffectiveUrl(tab);
  } catch (error) {
    showPageIdentityFailure(error, tab);
    return;
  }
  await showDashboard(tab);
}

async function initPopup() {
  await initializeExtensionI18n();
  localizeDocument();
  // Hydrate the session-authoritative pause state while the static shell is
  // still hidden, before any prepared diagnostic or controls are revealed.
  const [, , handoff] = await Promise.all([
    applyTheme(),
    loadRecordingState(),
    consumePopupBootstrap(),
  ]);
  if (handoff) {
    try {
      await renderPreparedPopup(handoff.bootstrap);
    } finally {
      if (handoff.errorNotification) {
        showErrorBubble(
          handoff.errorNotification.message,
          handoff.errorNotification,
        );
      }
    }
    return;
  }

  if (isOrionBrowser()) {
    const tab = await resolveActiveTab();
    if (!tab) return;
    const { bootstrap } = requireSuccessfulResponse(
      await chrome.runtime.sendMessage({
        action: 'getPopupStartupModel',
        tabId: tab.id,
      }),
      'getPopupStartupModel',
    );
    await renderPreparedPopup(bootstrap);
    return;
  }

  // Startup has no painted connector diagnostic to refresh. Read the terminal
  // state without rendering its transient `starting`/`connected` projections;
  // the branch below or the completed dashboard owns the first reveal.
  const connector = await requestConnectorState();
  if (connector.state !== 'connected' || !connector.deviceId) {
    renderConnectorDiagnostic(connector);
    return;
  }

  await loadConnectedDashboard(connector);
}
ensureListSearchCapture();
listSearchInput().focus({ preventScroll: true });
const popupInitialization = initPopup();
popupInitialization.catch((err) => showFatalError(err.message));

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (!hasConnectorStateStorageChange(changes)) return;
  if (!connectorDiagnosticVisible()) return;
  void (async () => {
    const connector = await refreshDesktopConnectorState();
    if (connectorDiagnosticVisible()) {
      await loadDashboardIfConnected(connector);
    }
  })().catch((error) => {
    logDebug('[popup] reactive connector refresh failed:', error.message);
  });
});
