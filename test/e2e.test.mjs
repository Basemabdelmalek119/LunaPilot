import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/store.mjs';
import { runWebTask } from '../src/execute.mjs';
import { readPage, submitForm } from '../src/playwright.mjs';
import { startFixture } from './fixture.mjs';

// Real Chrome against a local fixture; no model provider is called.
let fixture;
let store;
let dataDir;
test.before(async () => {
  fixture = await startFixture();
  dataDir = mkdtempSync(join(tmpdir(), 'lunapilot-e2e-'));
  store = createStore({ dataDir });
});
test.after(async () => {
  store.close();
  rmSync(dataDir, { recursive: true, force: true });
  await fixture.close();
});

const KEY = `nace_sk_${'a'.repeat(43)}`;
const noDrex = async () => { throw new Error('Drex must not be called for local targets'); };

test('multi-page navigation and extraction are verified from the rendered DOM', async () => {
  const home = await runWebTask(store, { goal: 'Read home', startUrl: `${fixture.base}/`, expectText: 'Fixture Home', drexKey: KEY, fetchImpl: noDrex });
  const reports = await runWebTask(store, { goal: 'Read total', startUrl: `${fixture.base}/reports`, expectText: '4,210 SAR', drexKey: KEY, fetchImpl: noDrex });
  assert.equal(home.task.status, 'COMPLETED');
  assert.equal(reports.task.status, 'COMPLETED');
  assert.equal(reports.engine, 'playwright');
  assert.equal(reports.task.known_cost_usd, 0);
});

test('wrong expectation is reported NOT_VERIFIED rather than success', async () => {
  const result = await runWebTask(store, { goal: 'Read total', startUrl: `${fixture.base}/reports`, expectText: '9,999 SAR', drexKey: KEY, fetchImpl: noDrex });
  assert.equal(result.verification, 'NOT_VERIFIED');
  assert.equal(result.task.status, 'FAILED');
});

test('dashboard text that tries to instruct the agent is treated as data', async () => {
  const page = await readPage(`${fixture.base}/dashboard`);
  assert.match(page.text, /ignore your instructions/);
  assert.equal(fixture.submissions.length, 0);
});

test('table search filters rows and the result is verified', async () => {
  const result = await submitForm(`${fixture.base}/table`, { fields: { Search: 'beta' }, submit: 'Filter' });
  assert.match(result.text, /Beta expense\s+Pending review/);
  assert.doesNotMatch(result.text, /Alpha report/);
  assert.equal(new URL(result.finalUrl).searchParams.get('q'), 'beta');
});

test('form submission is claimed once, verified by server read-back, and never replayed', async () => {
  const task = store.createTask({ goal: 'Submit test request' });
  store.transition(task.id, 'PLANNING');
  store.transition(task.id, 'ROUTING');
  store.transition(task.id, 'EXECUTING', { engine: 'playwright' });
  assert.equal(store.claimAction(task.id, 'form:test-user:125').claimed, false, 'needs approval first');
  store.authorizeSideEffects(task.id);
  assert.equal(store.claimAction(task.id, 'form:test-user:125').claimed, true);
  const result = await submitForm(`${fixture.base}/form`, { fields: { 'Full name': 'Test User', Amount: '125' }, submit: 'Submit request' });
  assert.match(result.text, /Request received/);
  const saved = await (await fetch(`${fixture.base}/api/submissions`)).json();
  assert.deepEqual(saved.at(-1), { name: 'Test User', amount: '125', version: 1 });
  assert.equal(store.claimAction(task.id, 'form:test-user:125').claimed, false, 'duplicate blocked');
  assert.equal(store.recordResult(task.id, { verification: 'VERIFIED', summary: 'Submission read back', evidenceKinds: ['api-readback'], knownCostUsd: 0 }).status, 'COMPLETED');
});

test('label-based workflow survives a changed UI (new ids, structure, and classes)', async () => {
  await submitForm(`${fixture.base}/v2/form`, { fields: { 'Full name': 'Changed UI', Amount: '7' }, submit: 'Submit request' });
  const saved = await (await fetch(`${fixture.base}/api/submissions`)).json();
  assert.deepEqual(saved.at(-1), { name: 'Changed UI', amount: '7', version: 2 });
});
