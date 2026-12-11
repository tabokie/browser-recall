(function () {
  const MAX_EDITOR_QUOTE_HEIGHT = 70;
  const SHADOW_CSS = `
    :host {
      all: initial;
      color-scheme: light;
      --br-bg-base: #f7f4ea;
      --br-bg-surface-active: rgba(23, 23, 19, 0.08);
      --br-border-section: rgba(23, 23, 19, 0.22);
      --br-floating-border: 2px solid var(--br-text-primary);
      --br-text-primary: #171713;
      --br-text-muted: #77746a;
      --br-accent-primary: #171713;
      --br-accent-soft: rgba(23, 23, 19, 0.055);
      --br-accent-red: #ff2d20;
      --br-accent-red-soft: rgba(255, 45, 32, 0.14);
      --br-font-body: SFMono-Regular, Menlo, Consolas, 'Liberation Mono', system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      --br-ease-smooth: cubic-bezier(0.25, 0.1, 0.25, 1);
    }

    * {
      box-sizing: border-box;
    }

    button,
    textarea {
      font: inherit;
    }

    button {
      cursor: pointer;
    }
  `;

  const HIGHLIGHT_ENTRY_CSS = `
    .highlight-item {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 0;
      padding: 9px var(--br-highlight-side-padding, 0px);
      border: 0;
      border-top: 1px dotted var(--br-border-section, var(--border-section));
      border-radius: 0;
      background: transparent;
      overflow: visible;
    }

    .note-display-row {
      display: flex;
      align-items: flex-start;
      gap: 6px;
      color: var(--br-text-primary, var(--text-primary));
      font-size: 12px;
      line-height: 1.45;
    }

    .highlight-quote {
      flex: 1;
      min-width: 0;
      padding-left: 10px;
      border-left: 3px solid var(--br-accent-red, var(--accent-red));
    }

    .highlight-item.is-editing .highlight-quote {
      max-height: ${MAX_EDITOR_QUOTE_HEIGHT}px;
      overflow: hidden;
    }

    .highlight-quote-line {
      min-width: 0;
      min-height: 1.45em;
    }

    .highlight-excerpt {
      min-width: 0;
      color: var(--br-text-primary, var(--text-primary));
      font-style: normal;
      line-height: 1.45;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .highlight-note-row {
      min-height: 1.45em;
      margin-top: 8px;
      padding-right: 22px;
    }

    .highlight-note-text {
      flex: 1;
      min-width: 0;
      color: var(--br-text-primary, var(--text-primary));
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .highlight-note-editor {
      display: block;
      width: 100%;
      min-width: 0;
      min-height: 1.45em;
      padding: 0;
      border: 0;
      outline: 0;
      background: transparent;
      color: var(--br-text-primary, var(--text-primary));
      font: inherit;
      line-height: inherit;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      caret-color: var(--br-text-primary, var(--text-primary));
    }

    .highlight-note-editor:empty::before {
      content: attr(data-placeholder);
      color: var(--br-text-muted, var(--text-muted));
      font-size: 10px;
      font-style: italic;
      pointer-events: none;
    }

    .note-action-btn {
      flex-shrink: 0;
      width: 16px;
      height: 16px;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 0;
      border: 0;
      border-radius: 2px;
      background: none;
      color: var(--br-text-muted, var(--text-muted));
      cursor: pointer;
      font: inherit;
      line-height: 1;
    }

    .note-action-btn:hover {
      background: var(--br-bg-surface-active, var(--bg-surface-active));
      color: var(--br-text-primary, var(--text-primary));
    }

    .note-action-btn:disabled {
      cursor: default;
      opacity: 0.55;
    }

    .note-action-btn svg {
      display: block;
      width: 12px;
      height: 12px;
    }

    .highlight-edit-action {
      position: absolute;
      right: var(--br-highlight-side-padding, 0px);
      bottom: 9px;
    }

    .highlight-item.delete-while-editing .highlight-note-row:empty {
      display: none;
    }

    /* Edit and Delete take turns in the same space beside the quote. */
    .highlight-item.delete-while-editing:not(.is-editing) .note-action-btn.delete {
      visibility: hidden;
    }

    .highlight-item.delete-while-editing .highlight-edit-action.edit {
      top: 9px;
      bottom: auto;
    }
  `;

  const HIGHLIGHT_ICON_PATHS = {
    edit: 'M11.5 1.5l3 3L5 14H2v-3z',
    trash: 'M2.5 4.75h11M6 4.75V3h4v1.75M4 4.75l.75 8.5h6.5l.75-8.5',
    checkmark: 'M2.5 8.5l3.2 3.2L13.5 4',
  };

  function createHighlightIcon(doc, icon) {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(namespace, 'svg');
    svg.dataset.icon = icon;
    svg.setAttribute('viewBox', icon === 'trash' ? '1 1 14 14' : '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    // Match the apparent stroke of the 16-unit icons within the trash icon's 14-unit viewBox.
    svg.setAttribute('stroke-width', icon === 'trash' ? '1.3125' : '1.5');
    svg.setAttribute(
      'stroke-linecap',
      icon === 'checkmark' ? 'square' : 'round',
    );
    svg.setAttribute(
      'stroke-linejoin',
      icon === 'checkmark' ? 'miter' : 'round',
    );
    const path = doc.createElementNS(namespace, 'path');
    path.setAttribute('d', HIGHLIGHT_ICON_PATHS[icon]);
    svg.append(path);
    return svg;
  }

  function formatHighlightExcerpt(excerpt) {
    return highlightExcerptParts(excerpt).join('\n');
  }

  function highlightExcerptParts(excerpt) {
    if (
      !Array.isArray(excerpt) ||
      excerpt.length === 0 ||
      !excerpt.every((part) => typeof part === 'string' && part)
    ) {
      throw new Error('Highlight excerpt must be a non-empty string array');
    }
    return excerpt;
  }

  function renderHighlightNote(row, value) {
    if (!value) {
      row.replaceChildren();
      return;
    }
    const text = row.ownerDocument.createElement('span');
    text.className = 'highlight-note-text';
    text.textContent = value;
    row.replaceChildren(text);
  }

  function createHighlightEntry(
    doc,
    note,
    { deleteTitle = '', editTitle = '', deleteWhileEditing = false } = {},
  ) {
    const item = doc.createElement('div');
    item.className = 'highlight-item';
    item.classList.toggle('delete-while-editing', deleteWhileEditing);
    item.dataset.noteSlug = note.slug;

    const quoteRow = doc.createElement('div');
    quoteRow.className = 'highlight-quote-row note-display-row';
    const quote = doc.createElement('div');
    quote.className = 'highlight-quote';
    for (const line of formatHighlightExcerpt(note.excerpt).split('\n')) {
      const quoteLine = doc.createElement('div');
      quoteLine.className = 'highlight-quote-line';
      const excerpt = doc.createElement('span');
      excerpt.className = 'highlight-excerpt';
      excerpt.textContent = line;
      quoteLine.append(excerpt);
      quote.append(quoteLine);
    }
    const remove = doc.createElement('button');
    remove.className = 'note-action-btn delete';
    remove.title = deleteTitle;
    remove.append(createHighlightIcon(doc, 'trash'));
    quoteRow.append(quote, remove);

    const noteRow = doc.createElement('div');
    noteRow.className = 'highlight-note-row note-display-row';
    renderHighlightNote(noteRow, note.note);

    const edit = doc.createElement('button');
    edit.className = 'note-action-btn highlight-edit-action edit';
    edit.title = editTitle;
    edit.append(createHighlightIcon(doc, 'edit'));
    item.append(quoteRow, noteRow, edit);
    return item;
  }

  function installHighlightEntryStyles(doc = document) {
    if (doc.getElementById('browser-recall-highlight-entry-styles')) return;
    const style = doc.createElement('style');
    style.id = 'browser-recall-highlight-entry-styles';
    style.textContent = HIGHLIGHT_ENTRY_CSS;
    (doc.head || doc.documentElement).appendChild(style);
  }

  const noteEditors = new WeakMap();
  const noteOverlays = new WeakMap();

  async function saveHighlightNoteEditors(root) {
    const results = await Promise.all(
      [...root.querySelectorAll('.highlight-item')].map((item) =>
        noteEditors.get(item)?.save(),
      ),
    );
    return results.every((result) => result !== false);
  }

  function closeHighlightEditOverlay(doc = document) {
    return noteOverlays.get(doc)?.save() ?? Promise.resolve(true);
  }

  function fitEditorQuote(quote, excerpt) {
    if (quote.scrollHeight <= MAX_EDITOR_QUOTE_HEIGHT) return () => {};
    const original = [...quote.childNodes];
    const segments = Array.from(
      new Intl.Segmenter(undefined, { granularity: 'word' }).segment(
        formatHighlightExcerpt(excerpt),
      ),
      ({ segment }) => segment,
    );
    const line = quote.ownerDocument.createElement('div');
    line.className = 'highlight-quote-line';
    const preview = quote.ownerDocument.createElement('span');
    preview.className = 'highlight-excerpt';
    line.appendChild(preview);
    quote.replaceChildren(line);

    const render = (count) => {
      const prefix = segments
        .slice(0, count)
        .join('')
        .trimEnd()
        .replace(/\.+$/, '');
      preview.textContent = `${prefix}...`;
    };
    // Measure actual wrapping, retaining only complete words before the ellipsis.
    let low = 0;
    let high = segments.length - 1;
    while (low < high) {
      const count = Math.ceil((low + high) / 2);
      render(count);
      if (quote.scrollHeight <= MAX_EDITOR_QUOTE_HEIGHT) low = count;
      else high = count - 1;
    }
    render(low);
    return () => quote.replaceChildren(...original);
  }

  function openHighlightNoteEditor({
    item,
    note,
    placeholder,
    confirmTitle,
    editTitle,
    save,
    onSaved = () => {},
    onError = () => {},
    onChange = () => {},
    view = window,
  }) {
    const row = item?.querySelector('.highlight-note-row');
    const action = item?.querySelector('.highlight-edit-action');
    const deleteAction = item?.querySelector('.note-action-btn.delete');
    if (!row || !action || action.classList.contains('confirm')) return;

    item.classList.add('is-editing');
    const restoreQuote = fitEditorQuote(
      item.querySelector('.highlight-quote'),
      note.excerpt,
    );

    const doc = row.ownerDocument;
    const editor = doc.createElement('span');
    editor.className = 'highlight-note-editor';
    editor.contentEditable = 'plaintext-only';
    editor.setAttribute('role', 'textbox');
    editor.setAttribute('aria-multiline', 'true');
    editor.dataset.placeholder = placeholder || '';
    editor.textContent = note.note || '';
    row.replaceChildren(editor);
    action.classList.remove('edit');
    action.classList.add('confirm');
    action.title = confirmTitle || '';
    action.replaceChildren(createHighlightIcon(doc, 'checkmark'));

    let saving = null;
    let finished = false;

    const finish = (displayNote) => {
      if (finished) return;
      finished = true;
      noteEditors.delete(item);
      item.classList.remove('is-editing');
      restoreQuote();
      action.removeEventListener('click', saveCurrent);
      renderHighlightNote(row, displayNote);
      action.classList.remove('confirm');
      action.classList.add('edit');
      action.title = editTitle || '';
      action.replaceChildren(createHighlightIcon(doc, 'edit'));
      action.disabled = false;
      if (deleteAction) deleteAction.disabled = false;
    };

    const runMutation = (task) => {
      if (saving) return saving;
      if (finished) return Promise.resolve(true);
      action.disabled = true;
      editor.contentEditable = 'false';
      // Saving replaces the note slug. Keep sibling deletion locked until the
      // caller has installed the committed identity returned by save().
      if (deleteAction) deleteAction.disabled = true;
      saving = (async () => {
        try {
          await task();
          return true;
        } catch (error) {
          onError(error);
          if (item.isConnected) {
            action.disabled = false;
            editor.contentEditable = 'plaintext-only';
            if (deleteAction) deleteAction.disabled = false;
            editor.focus();
          }
          return false;
        } finally {
          saving = null;
        }
      })();
      return saving;
    };

    const saveCurrent = () =>
      runMutation(async () => {
        const nextNote = editor.innerText.replace(/\r\n/g, '\n');
        const result =
          nextNote === (note.note || '')
            ? { noteSlug: note.slug }
            : await save(nextNote);
        note.note = nextNote;
        await onSaved(result, nextNote);
        finish(nextNote);
      });
    const controller = {
      save: saveCurrent,
      remove: (remove) =>
        runMutation(async () => {
          await remove();
          finish(note.note || '');
        }),
    };
    noteEditors.set(item, controller);
    editor.addEventListener('input', () => {
      onChange(editor.innerText.replace(/\r\n/g, '\n'));
    });
    action.addEventListener('click', saveCurrent);
    editor.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Escape' && !saving) {
        event.preventDefault();
        void saveCurrent();
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void saveCurrent();
      }
    });
    for (const eventName of ['keypress', 'keyup']) {
      editor.addEventListener(eventName, (event) => {
        event.stopPropagation();
      });
    }
    editor.focus();
    const selection = view.getSelection();
    const range = view.document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
    return controller;
  }

  function createHighlightEditOverlay({
    doc = document,
    view = doc.defaultView || window,
    rect,
    note,
    placeholder,
    confirmTitle,
    editTitle,
    deleteTitle,
    save,
    onSaved,
    onDelete,
    onError = () => {},
  }) {
    // Callers close the previous editor before reading replacement note identity.
    if (noteOverlays.has(doc)) return;

    const host = doc.createElement('div');
    host.id = 'browser-recall-highlight-overlay';
    host.style.cssText =
      'position: absolute; z-index: 2147483647; visibility: hidden;';

    // This tree contains private note text and mutation controls. Keep it
    // closed, and stop its input events below so an archived or live page
    // cannot inspect the editor or react to its save/delete interactions.
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = doc.createElement('style');
    const css = `
        ${SHADOW_CSS}
        ${HIGHLIGHT_ENTRY_CSS}
        .overlay {
          width: 300px;
          background: var(--br-bg-base);
          border: var(--br-floating-border);
          border-radius: 2px;
          color: var(--br-text-primary);
          font-family: var(--br-font-body);
          font-size: 12px;
          line-height: 1.45;
          padding: 0 8px;
        }
        .highlight-item {
          --br-highlight-side-padding: 0px;
          border-top: 0;
        }
    `;
    style.textContent = css;
    const overlay = doc.createElement('div');
    overlay.className = 'overlay';
    const item = createHighlightEntry(doc, note, { deleteTitle, editTitle });
    overlay.append(item);
    shadow.append(style, overlay);
    doc.body.appendChild(host);

    for (const eventName of [
      'pointerdown',
      'pointerup',
      'mousedown',
      'mouseup',
      'click',
      'dblclick',
      'touchstart',
      'touchend',
    ]) {
      shadow.addEventListener(eventName, (event) => event.stopPropagation());
    }

    let handleOutsideClick;
    const removeHost = () => {
      if (handleOutsideClick) {
        doc.removeEventListener('mousedown', handleOutsideClick);
      }
      host.remove();
      noteOverlays.delete(doc);
    };
    const controller = openHighlightNoteEditor({
      item,
      note,
      placeholder,
      confirmTitle,
      editTitle,
      save,
      async onSaved(...args) {
        await onSaved(...args);
        removeHost();
      },
      onError,
      view,
    });
    noteOverlays.set(doc, controller);

    const deleteAction = shadow.querySelector('.note-action-btn.delete');
    deleteAction.addEventListener('click', () => {
      void controller.remove(async () => {
        await onDelete();
        removeHost();
      });
    });

    handleOutsideClick = (event) => {
      if (!host.contains(event.target) && !deleteAction.disabled) {
        void controller.save();
      }
    };
    doc.addEventListener('mousedown', handleOutsideClick);

    positionNearRect(host, rect, view);
    const editor = shadow.querySelector('.highlight-note-editor');
    editor?.focus();
    return { host, editor, remove: controller.save };
  }

  function positionNearRect(host, rect, win = window, options = {}) {
    const gap = options.gap ?? 4;
    const margin = options.margin ?? 8;
    const viewportWidth =
      win.innerWidth || document.documentElement.clientWidth;
    const viewportHeight =
      win.innerHeight || document.documentElement.clientHeight;
    const scrollX = win.scrollX || win.pageXOffset || 0;
    const scrollY = win.scrollY || win.pageYOffset || 0;
    const hostRect = host.getBoundingClientRect();
    const width = hostRect.width || options.width || 300;
    const height = hostRect.height || options.height || 120;
    const minLeft = scrollX + margin;
    const maxLeft = scrollX + Math.max(margin, viewportWidth - width - margin);
    const desiredLeft = scrollX + rect.left;
    const left = Math.min(Math.max(desiredLeft, minLeft), maxLeft);
    const belowTop = scrollY + rect.bottom + gap;
    const aboveTop = scrollY + rect.top - height - gap;
    const maxBottom = scrollY + viewportHeight - margin;
    const top =
      belowTop + height <= maxBottom
        ? belowTop
        : Math.max(scrollY + margin, aboveTop);

    host.style.left = `${left}px`;
    host.style.top = `${top}px`;
    host.style.visibility = 'visible';
  }

  globalThis.browserRecallExtensionSurface = {
    createHighlightEditOverlay,
    closeHighlightEditOverlay,
    saveHighlightNoteEditors,
    formatHighlightExcerpt,
    highlightEntryCss: HIGHLIGHT_ENTRY_CSS,
    createHighlightEntry,
    highlightExcerptParts,
    installHighlightEntryStyles,
    openHighlightNoteEditor,
    positionNearRect,
    shadowCss: SHADOW_CSS,
  };
})();
