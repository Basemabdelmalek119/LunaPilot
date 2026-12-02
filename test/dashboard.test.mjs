import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { createStore } from '../src/store.mjs';
import { startDashboard } from '../src/dashboard.mjs';

test('local dashboard queues a task, displays it in Chrome, and cancels it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'lunapilot-dashboard-'));
  const store = createStore({ dataDir });
  const server = startDashboard(store, { port: 0 });
  let browser;
  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    const response = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ goal: 'Verify the local fixture status' }),
    });
    assert.equal(response.status, 201);
    const { id } = await response.json();

    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage();
    await page.goto(base);
    await page.getByText('Private task').waitFor();
    await page.getByText(id).waitFor();
    assert.match(await page.locator('body').innerText(), /WAITING_FOR_USER/);

    const cancel = await fetch(`${base}/api/tasks/${id}/cancel`, { method: 'POST', headers: { origin: base } });
    assert.equal((await cancel.json()).status, 'CANCELLED');
    await page.getByText('CANCELLED').waitFor();

    const hostileOrigin = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://example.invalid' },
      body: JSON.stringify({ goal: 'Should be rejected' }),
    });
    assert.equal(hostileOrigin.status, 403);
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
