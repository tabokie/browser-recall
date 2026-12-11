// Shared by the extension popup and the website's fictional capture controls.
export function createSnapshotRow(
  doc,
  snapshot,
  { timeLabel, deleteTitle, canOpen = true },
) {
  const row = doc.createElement('div');
  row.className = 'snapshot-row';
  row.dataset.ts = snapshot.timestamp;
  if (canOpen) {
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
  }

  const time = doc.createElement('span');
  time.className = 'snapshot-time';
  time.textContent = timeLabel;
  const badges = doc.createElement('span');
  badges.className = 'snapshot-badges';
  for (const [available, format, label] of [
    [snapshot.hasMd, 'md', 'Markdown'],
    [snapshot.hasHtml, 'html', 'HTML'],
  ]) {
    if (!available) continue;
    const badge = doc.createElement('span');
    badge.className = `badge ${format}`;
    badge.dataset.ts = snapshot.timestamp;
    badge.translate = false;
    badge.textContent = label;
    badges.append(badge);
  }

  const remove = doc.createElement('button');
  remove.className = 'delete-btn';
  remove.dataset.ts = snapshot.timestamp;
  remove.title = deleteTitle;
  remove.setAttribute('aria-label', deleteTitle);
  remove.textContent = '×';
  badges.append(remove);
  row.append(time, badges);
  return row;
}
