import { defineConfig } from '@playwright/test'

// Runs the real server (it serves the built shop from frontend/build, so run `npm run build` first) on its own
// port, against a throw-away MongoDB database that is dropped afterwards. No PayPal keys are set, so checkout
// uses the demo payment. reuseExistingServer is off on purpose: a server that is already running could
// be pointed at real data.
const MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017'
process.env.STORM_E2E_DB ||= `storm_e2e_${Date.now()}`

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  globalTeardown: './e2e/teardown.js',
  use: { baseURL: 'http://127.0.0.1:5700', trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    command: 'node backend/server.js',
    url: 'http://127.0.0.1:5700/api/products',
    reuseExistingServer: false,
    timeout: 60000,
    env: {
      NODE_ENV: 'production',
      PORT: '5700',
      MONGO_URI,
      DB_NAME: process.env.STORM_E2E_DB,
      JWT_SECRET: 'e2e-secret-not-for-production',
      PAYPAL_CLIENT_ID: '',
      PAYPAL_APP_SECRET: '',
    },
  },
})
