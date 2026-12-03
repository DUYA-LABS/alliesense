// End-to-end journey in a real browser against "alliesense demo" (fresh start).
// Usage: BASE_URL=http://localhost:3940 AS_PASSWORD=... node test/e2e/journey.mjs   (SHOTS_DIR=... saves screenshots)
import { chromium } from 'playwright-core';
import { existsSync } from 'node:fs';

const BASE = process.env.BASE_URL ?? 'http://localhost:3940';
const PASSWORD = process.env.AS_PASSWORD;
if (!PASSWORD) throw new Error('Set AS_PASSWORD');
const CHROME = process.env.CHROME_PATH ?? ['C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--lang=en-US'] });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: process.env.SHOTS_DIR ? 2 : 1, locale: 'en-US' });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && !/status of 40[019]|status of 422/.test(m.text()) && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(e.message));
const shot = async (name) => process.env.SHOTS_DIR && page.screenshot({ path: `${process.env.SHOTS_DIR}/${name}.png` });
const overflow = async (label) => {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(`no sideways scrolling: ${label}`, over <= 1, `${over}px`);
};
const api = (method, path, body) => page.evaluate(async ([m, p, b]) => (await fetch(`/api${p}`, { method: m, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined })).json(), [method, path, body]);
const syncNow = async () => {
  await api('POST', '/sync/pull');
  await api('POST', '/sync/push');
};

try {
  await page.goto(BASE);
  await page.getByLabel('Email').fill('demo@example.com');
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'Overview' }).waitFor();
  await page.locator('.stat').first().waitFor();
  check('overview says the sync is healthy', /Healthy/.test(await page.locator('.stats').innerText()));
  check('all 4 companies and 8 contacts are linked', /companies\s*4\s*4/.test(await page.locator('table.simple').innerText()) && /contacts\s*8\s*8/.test(await page.locator('table.simple').innerText()));
  await shot('overview');

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Records', exact: true }).click();
  await page.locator('table.records tbody tr').first().waitFor();
  const text = await page.locator('table.records').innerText();
  check('records show each contact with its company, in sync', /Maya[\s\S]*Northwind Traders[\s\S]*In sync/.test(text));
  await shot('records');

  // HubSpot -> Postgres: a salesperson edits Maya in HubSpot.
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'HubSpot (demo)', exact: true }).click();
  const maya = page.locator('.hs-list li', { hasText: 'Maya' });
  await maya.getByRole('button', { name: 'Edit' }).click();
  await page.locator('form.hs-edit').getByLabel('Job title').fill('VP Procurement');
  await page.locator('form.hs-edit').getByRole('button', { name: 'Save in HubSpot' }).click();
  await page.getByText(/Saved in HubSpot/).waitFor();
  await shot('hubspot');
  await syncNow();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Records', exact: true }).click();
  await page.locator('table.records', { hasText: 'VP Procurement' }).waitFor({ timeout: 15000 });
  check('a change made in HubSpot arrives in Postgres', true);

  // Postgres -> HubSpot: the app updates Daniel's row.
  const daniel = page.locator('table.records tr', { hasText: 'Daniel' });
  await daniel.getByRole('button', { name: 'Edit in Postgres' }).click();
  await page.locator('form.hs-edit input[name=last_name]').fill('Okafor-Reed');
  await page.getByRole('button', { name: 'Save in Postgres' }).click();
  await page.getByText(/Updated in Postgres/).waitFor();
  await syncNow();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'HubSpot (demo)', exact: true }).click();
  await page.locator('.hs-list', { hasText: 'Okafor-Reed' }).waitFor({ timeout: 15000 });
  check('a change made in Postgres arrives in HubSpot', true);

  // The same field on both sides: a conflict, decided, reviewable.
  const contacts = await api('GET', '/records/contacts?q=grace');
  const grace = contacts.records[0];
  const hs = (await api('GET', '/simulator/contacts')).records.find((r) => r.properties.email.startsWith('grace'));
  // Back to back (the demo syncs every few seconds): HubSpot first, then Postgres, so Postgres is newer.
  await Promise.all([
    api('PATCH', `/simulator/contacts/${hs.id}`, { properties: { jobtitle: 'Chief Financial Officer' } }).then(() => api('PATCH', `/demo/postgres/contacts/${grace.id}`, { values: { job_title: 'CFO' } })),
  ]);
  await syncNow();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Conflicts', exact: true }).click();
  await page.locator('.conflicts li').first().waitFor({ timeout: 15000 });
  const conflict = await page.locator('.conflicts li').first().innerText();
  check('the same field changed on both sides shows as a conflict with both values', /CFO/.test(conflict) && /Chief Financial Officer/.test(conflict) && /Postgres won/.test(conflict));
  await shot('conflicts');
  await page.getByRole('button', { name: /Use HubSpot's value/ }).click();
  await page.getByText(/Reversed/).waitFor();
  await syncNow();
  const after = (await api('GET', '/simulator/contacts')).records.find((r) => r.id === hs.id);
  const pgAfter = (await api('GET', '/records/contacts?q=grace')).records[0];
  check('reversing a conflict puts the other value on both sides', after.properties.jobtitle === 'Chief Financial Officer' && pgAfter.job_title === 'Chief Financial Officer');

  // A value HubSpot rejects: shown as a problem, fixed by correcting the row.
  const leo = (await api('GET', '/records/contacts?q=leo')).records[0];
  await api('PATCH', `/demo/postgres/contacts/${leo.id}`, { values: { email: 'leo-at-copperleaf' } });
  await syncNow();
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Problems', exact: true }).click();
  await page.locator('.problems li', { hasText: 'INVALID_EMAIL' }).waitFor({ timeout: 15000 });
  check('a record HubSpot rejects is shown with HubSpot\'s reason', true);
  await shot('problems');
  await api('PATCH', `/demo/postgres/contacts/${leo.id}`, { values: { email: 'leo@copperleaf.example' } });
  await syncNow();
  const failures = await api('GET', '/failures');
  check('fixing the row clears the problem', failures.failures.length === 0);

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Settings', exact: true }).click();
  await page.getByRole('heading', { name: 'Settings' }).waitFor();
  check('settings never show the token or database password', !/demo-[0-9a-f]{16}|postgres:\/\//.test(await page.locator('main').innerText()));

  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`${BASE}/`);
  await page.locator('.stat').first().waitFor();
  await overflow('overview at 360px');
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/phone.png` });
  await page.goto(`${BASE}/records`);
  await page.locator('table.records tbody tr').first().waitFor();
  await overflow('records at 360px');
  await page.goto(`${BASE}/conflicts?`);
  await overflow('conflicts at 360px');
  check('no errors in the browser console', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
} catch (e) {
  check('journey finished', false, e.message.split('\n')[0]);
  await page.screenshot({ path: 'journey-failure.png', fullPage: true }).catch(() => {});
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
