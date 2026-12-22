import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.', testMatch: 'reliability.browser.spec.mjs', workers: 1,
  use: { channel:process.env.BETTER_NOTEBOOKS_BROWSER, headless: true, baseURL: 'http://127.0.0.1:4178', viewport: { width: 1440, height: 1000 } },
  webServer: { command: 'node tests/preview-server.mjs', cwd: fileURLToPath(new URL('..', import.meta.url)), url: 'http://127.0.0.1:4178', reuseExistingServer: false },
  reporter: 'list', outputDir: '../test-results',
});
