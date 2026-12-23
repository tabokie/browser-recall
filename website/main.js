import { t } from './locale.js';

for (const demo of document.querySelectorAll('.interactive-demo'))
  demo.hidden = false;
for (const image of document.querySelectorAll('.demo-still'))
  image.hidden = true;

const desktop = document.querySelector('.timeline-frame');
const styleToggle = document.querySelector('.demo-style-toggle');
function applyDesktopStyle() {
  const style = styleToggle.querySelector('input:checked').value;
  desktop.contentWindow.postMessage(
    { type: 'desktop-style', style },
    location.origin,
  );
}
styleToggle.addEventListener('change', applyDesktopStyle);
desktop.addEventListener('load', applyDesktopStyle);
applyDesktopStyle();

// Keep repeated sample captures visible without adding an inner scroll area.
window.addEventListener('message', (event) => {
  const frame = document.querySelector('.browser-frame');
  if (
    event.origin !== location.origin ||
    event.source !== frame?.contentWindow ||
    event.data?.type !== 'browser-height'
  )
    return;
  const height = event.data.height;
  if (Number.isFinite(height) && height >= 540)
    frame.style.height = `${height}px`;
});

const copyStatus = document.querySelector('.install-command [role="status"]');
let copyTimer;
for (const button of document.querySelectorAll('.copy-button')) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    const command = button
      .closest('.install-command-line')
      .querySelector('code');
    clearTimeout(copyTimer);
    for (const other of document.querySelectorAll('.copy-button'))
      delete other.dataset.state;
    try {
      await navigator.clipboard.writeText(command.textContent);
      button.dataset.state = 'copied';
      copyStatus.textContent = t('copied');
    } catch {
      // Leave the command selected so the visitor can copy it manually.
      getSelection().selectAllChildren(command);
      copyStatus.textContent = t('copyFailed');
    }
    copyTimer = setTimeout(() => {
      delete button.dataset.state;
      copyStatus.textContent = '';
    }, 2000);
  });
}
