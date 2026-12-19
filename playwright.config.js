import { defineConfig, devices } from '@playwright/test';

const PORT = 3111;
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: { baseURL: `http://127.0.0.1:${PORT}`, ...devices['Pixel 7'], trace: 'retain-on-failure' },
  projects: [{ name: 'phone', use: {} }],
  webServer: {
    command: 'node e2e/start-server.js',
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: false,
    env: { PORT: String(PORT), LOG_LEVEL: 'warn' },
    timeout: 30_000,
  },
});
