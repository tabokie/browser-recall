import { desktopInstallers, expect, test } from './fixtures.js';

test.use({ javaScriptEnabled: false });

test('each desktop installer opens the matching published asset with JavaScript disabled', async ({
  page,
}, testInfo) => {
  for (const { browser_download_url: url } of desktopInstallers) {
    // Serve HTML because WebKit cannot simulate an attachment with route.fulfill.
    await page.route(url, (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<h1>Desktop installer</h1>',
      }),
    );
  }
  await page.goto('./#get-started');
  await expect(page.getByRole('button', { name: 'Copy command' })).toHaveCount(
    0,
  );
  for (const { label, browser_download_url: url } of desktopInstallers) {
    await expect(
      page.getByRole('link', { name: label, exact: true }),
    ).toHaveAttribute('href', url);
  }
  await page.evaluate(() => document.fonts.ready);
  for (const width of [page.viewportSize().width, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.locator('#get-started').screenshot({
      path: testInfo.outputPath(`installation-${width}.png`),
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  for (const { label, browser_download_url: url } of desktopInstallers) {
    await page.getByRole('link', { name: label, exact: true }).click();
    await expect(page).toHaveURL(url);
    await page.goBack();
  }
});
