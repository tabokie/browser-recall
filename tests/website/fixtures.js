import { readFileSync } from 'node:fs';

export { test, expect } from '@playwright/test';

const { assets } = JSON.parse(
  readFileSync(new URL('./release-fixture.json', import.meta.url), 'utf8'),
);
export const desktopInstallers = assets.filter(({ label }) => label);
