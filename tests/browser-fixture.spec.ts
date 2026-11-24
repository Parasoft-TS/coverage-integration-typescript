import { test as coverageTest, expect } from 'coverage-integration-typescript/playwright';

const test = coverageTest.extend({
  context: async ({ context }, use) => {
    if (process.env.FIXTURE_CORRELATION_FAILURE === 'true') {
      context.newCDPSession = async () => { throw new Error('Synthetic correlation initialization failure.'); };
    }
    await use(context);
  },
});

for (const name of ['first', 'second']) {
  test(`${name} test receives isolated browser correlation`, async ({ page, baseURL, coverageTest }) => {
    await page.setExtraHTTPHeaders({ Baggage: 'trace=fixture, Test-Operator-Id=spoofed, test-operator-id=stale' });
    await page.goto(baseURL!);
    const received = JSON.parse(await page.locator('body').innerText());
    expect(received.baggage).toContain(coverageTest.baggage);
    expect(received.baggage).toContain('trace=fixture');
    expect(received.baggage).not.toContain('spoofed');
    expect(received.baggage).not.toContain('stale');
    expect(received.authorization).toBeNull();
    await page.setExtraHTTPHeaders({ Baggage: 'trace=fixture' });
    await page.goto(new URL('cookie', baseURL!).toString());
    const cookie = JSON.parse(await page.locator('body').innerText());
    expect(cookie.cookie).toContain('fixture=present');
    await page.setContent('<form method="post" action="/app/login"><input name="username" value="fixture-user"><button type="submit">Log in</button></form>');
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page).toHaveURL(new URL('after-login', baseURL!).toString());
    const afterLogin = JSON.parse(await page.locator('body').innerText());
    expect(afterLogin.baggage).toContain(coverageTest.baggage);
    expect(afterLogin.baggage).toContain('trace=fixture');
    expect(afterLogin.cookie).toContain('login=present');
    expect(afterLogin.authorization).toBeNull();
    for (const path of ['/app/%2e%2e%2foutside', '/app/%252e%252e%252foutside']) {
      await page.goto(new URL(path, baseURL!).toString());
      const outside = JSON.parse(await page.locator('body').innerText());
      expect(outside.baggage ?? '').not.toContain('test-operator-id');
      expect(outside.baggage).toContain('trace=fixture');
    }
    await page.goto(new URL('redirect', baseURL!).toString());
    const external = JSON.parse(await page.locator('body').innerText());
    expect(external.baggage ?? '').not.toContain('test-operator-id');
    expect(external.baggage).toContain('trace=fixture');
    expect(external.authorization).toBeNull();
    if (process.env.FIXTURE_FAIL === 'true' && name === 'first') {
      expect(false, 'Intentional fixture failure to verify coverage cleanup').toBe(true);
    }
  });
}