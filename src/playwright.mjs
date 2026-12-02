import { chromium } from '@playwright/test';

export async function readPage(url, { timeoutMs = 30_000, channel = 'chrome' } = {}) {
  const browser = await chromium.launch({ channel, headless: true });
  try {
    const context = await browser.newContext({ javaScriptEnabled: true, acceptDownloads: false });
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
    const title = await page.title();
    const body = await page.locator('body').innerText({ timeout: timeoutMs });
    return {
      status: response?.status() ?? null,
      finalUrl: page.url(),
      title,
      text: `${title}\n${body}`.slice(0, 200_000),
    };
  } finally {
    await browser.close();
  }
}

// Accessibility-first form workflow: locates fields by label and the button by role/name,
// so it survives id/class/layout changes that keep the same visible labels.
export async function submitForm(url, { fields, submit, timeoutMs = 30_000, channel = 'chrome' }) {
  const browser = await chromium.launch({ channel, headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    for (const [label, value] of Object.entries(fields)) {
      await page.getByLabel(label, { exact: true }).fill(String(value), { timeout: timeoutMs });
    }
    await Promise.all([
      page.waitForLoadState('domcontentloaded'),
      page.getByRole('button', { name: submit, exact: true }).click({ timeout: timeoutMs }),
    ]);
    await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {});
    return { finalUrl: page.url(), text: await page.locator('body').innerText({ timeout: timeoutMs }) };
  } finally {
    await browser.close();
  }
}
