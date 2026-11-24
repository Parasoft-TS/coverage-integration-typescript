import { test, expect } from './fixtures.js';

test('ParaBank is reachable using the project fixtures', async ({ page, baseURL, projectLabel }) => {
  expect(projectLabel).toBe('parabank-example');
  if (!baseURL) throw new Error('Configure a ParaBank baseURL.');
  const response = await page.goto(baseURL);
  expect(response?.ok()).toBe(true);
  await expect(page).toHaveTitle(/ParaBank/i);
});