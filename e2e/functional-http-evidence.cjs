'use strict';

function collectHttp(test, include) {
  const exchangesByPage = new WeakMap();

  test.beforeEach(async ({ page }) => {
    const exchanges = [];
    exchangesByPage.set(page, exchanges);
    page.on('requestfinished', async (request) => {
      const endpoint = new URL(request.url()).pathname;
      if (!include(request, endpoint)) return;
      const response = await request.response();
      const durationMs = request.timing().responseEnd;
      exchanges.push({
        method: request.method(), endpoint, status: response?.status() ?? null,
        durationMs: durationMs >= 0 ? Math.round(durationMs) : null,
      });
    });
  });

  test.afterEach(async ({ page }, testInfo) => {
    await testInfo.attach('functional-http', {
      body: Buffer.from(JSON.stringify(exchangesByPage.get(page) ?? [])),
      contentType: 'application/json',
    });
  });
}

module.exports = { collectHttp };
