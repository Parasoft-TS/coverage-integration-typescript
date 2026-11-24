import { test as base } from '@playwright/test';
import { PlaywrightCoverageIntegration } from 'coverage-integration-typescript/playwright';

const projectTest = base.extend<{ projectLabel: string }>({
  projectLabel: async ({}, use) => {
    await use('parabank-example');
  },
});

export const test = PlaywrightCoverageIntegration.extend(projectTest);
export { expect } from '@playwright/test';