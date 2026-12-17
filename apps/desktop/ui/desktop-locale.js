import { canonicalRegisteredLocale } from '../../../packages/core/i18n.js';

export function resolveDesktopLocale(localeOverride, systemLocale) {
  const selectedOverride =
    localeOverride === 'system'
      ? localeOverride
      : canonicalRegisteredLocale(localeOverride);
  if (!selectedOverride) {
    throw new Error(`Unsupported locale override: ${String(localeOverride)}`);
  }
  return {
    selectedOverride,
    effectiveLocale:
      selectedOverride === 'system' ? systemLocale : selectedOverride,
  };
}
