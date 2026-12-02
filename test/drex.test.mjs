import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/store.mjs';
import { createDrexAdapter, resolveDrexKey, verifyDrexRun } from '../src/drex.mjs';
import { runWebTask, isPublicHost } from '../src/execute.mjs';

const KEY = `nace_sk_${'a'.repeat(43)}`;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function withStore(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'lunapilot-drex-'));
  const store = createStore({ dataDir });
  return Promise.resolve(fn(store)).finally(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
}

// Minimal fake Drex API; `script` decides each GET of the run.
function fakeDrex({ startResponses = [], runStates = [], pageHtml = '<p>Example Domain</p>' } = {}) {
  const calls = { starts: [], gets: 0, cancels: 0, readbacks: 0 };
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    if (u.hostname !== 'console.nace.ai') {
      calls.readbacks += 1;
      return new Response(pageHtml, { status: 200 });
    }
    assert.equal(options.headers.authorization, `Bearer ${KEY}`);
    if (options.method === 'POST' && u.pathname === '/v1/browser/runs') {
      calls.starts.push(JSON.parse(options.body));
      const next = startResponses.shift();
      if (next instanceof Error) throw next;
      return next || json(202, { id: 'brun_test1', status: 'queued' });
    }
    if (options.method === 'POST' && u.pathname.endsWith('/cancel')) {
      calls.cancels += 1;
      return json(200, { id: 'brun_test1', status: 'cancelled' });
    }
    calls.gets += 1;
    return json(200, runStates.length > 1 ? runStates.shift() : runStates[0]);
  };
  return { fetchImpl, calls };
}

const succeeded = (answer_text, final_url = 'https://example.com/') => ({
  id: 'brun_test1', status: 'succeeded', answer_text, final_url,
  outcome: { kind: 'completed' }, usage: { cost_usd: 0.006 },
});
const noSleep = async () => {};
const neverReader = async () => { throw new Error('Playwright should not run'); };

test('key resolution prefers env, reads configured file, and ignores malformed keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lunapilot-key-'));
  try {
    const file = join(dir, '.env');
    writeFileSync(file, `OTHER=1\nexport GENUI_DREX_API_KEY="${KEY}"\n`);
    assert.deepEqual(resolveDrexKey({ env: {}, config: { keyFile: file, keyVar: 'GENUI_DREX_API_KEY' } }), { key: KEY, source: 'GENUI_DREX_API_KEY in configured key file' });
    assert.equal(resolveDrexKey({ env: { NACE_API_KEY: KEY }, config: {} }).source, 'NACE_API_KEY');
    assert.equal(resolveDrexKey({ env: { NACE_API_KEY: 'not-a-key' }, config: {} }).key, null);
    assert.equal(resolveDrexKey({ env: {}, config: { keyFile: join(dir, 'missing'), keyVar: 'X' } }).key, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('adapter classifies Drex errors without echoing the key', async () => {
  for (const [status, body, category] of [
    [401, {}, 'auth'], [422, { error: { code: 'origin_blocked' } }, 'policy'],
    [429, { error: { code: 'daily_spend_limit' } }, 'budget'], [429, { error: { code: 'rate_limited' } }, 'rate_limited'], [503, {}, 'provider'],
  ]) {
    const drex = createDrexAdapter({ key: KEY, fetchImpl: async () => json(status, body) });
    await assert.rejects(drex.health(), (error) => error.category === category && !error.message.includes(KEY));
  }
});

test('run body is read-only, capped, and screenshot-free', () => {
  const body = createDrexAdapter({ key: KEY }).buildRun({ task: 'Read title', startUrl: 'https://example.com/a', maxCostUsd: 0.02 });
  assert.equal(body.risky_actions, 'deny');
  assert.deepEqual(body.allowed_origins, ['https://example.com']);
  assert.equal(body.limits.max_cost_usd, 0.02);
  assert.equal(body.artifacts.screenshots, false);
  assert.throws(() => createDrexAdapter({ key: KEY }).buildRun({ task: 'x', startUrl: 'https://example.com', maxCostUsd: 2 }), /max cost/);
});

test('verification rejects a success status whose evidence does not hold', async () => {
  const { fetchImpl } = fakeDrex();
  const offOrigin = await verifyDrexRun(succeeded('Example Domain', 'https://evil.example.net/'), { allowedOrigins: ['https://example.com'], expectText: 'Example Domain', fetchImpl });
  assert.equal(offOrigin.verification, 'NOT_VERIFIED');
  const blocked = await verifyDrexRun({ status: 'partial', outcome: { kind: 'blocked_login' } }, {});
  assert.equal(blocked.verification, 'BLOCKED');
});

test('Drex result is verified independently and its cost recorded', () => withStore(async (store) => {
  const { fetchImpl, calls } = fakeDrex({ runStates: [{ id: 'brun_test1', status: 'running' }, succeeded('The heading is Example Domain')] });
  const result = await runWebTask(store, { goal: 'Read heading', startUrl: 'https://example.com/', expectText: 'Example Domain', drexKey: KEY, fetchImpl, sleep: noSleep, pollMs: 0, reader: neverReader, preferDeterministic: false });
  assert.equal(result.verification, 'VERIFIED');
  assert.equal(result.task.status, 'COMPLETED');
  assert.equal(result.task.known_cost_usd, 0.006);
  assert.equal(result.task.external_ref, 'brun_test1');
  assert.equal(calls.readbacks, 1);
  assert.equal(calls.starts[0].idempotency_key, `lunapilot-${result.task.id}`);
}));

test('deliberately wrong success response triggers deterministic recovery, not a paid re-run', () => withStore(async (store) => {
  const { fetchImpl, calls } = fakeDrex({ runStates: [succeeded('I could not find anything')] });
  let reads = 0;
  const reader = async () => { reads += 1; return { status: 200, finalUrl: 'https://example.com/', text: 'Example Domain' }; };
  const result = await runWebTask(store, { goal: 'Read heading', startUrl: 'https://example.com/', expectText: 'Example Domain', drexKey: KEY, fetchImpl, sleep: noSleep, pollMs: 0, reader, preferDeterministic: false });
  assert.equal(calls.starts.length, 1);
  assert.equal(reads, 1);
  assert.equal(result.engine, 'playwright');
  assert.equal(result.task.status, 'COMPLETED');
  assert.ok(store.getEvents(result.task.id).some((e) => e.stage === 'RECOVERING'));
}));

test('unavailable Drex retries with the same idempotency key, then switches engine', () => withStore(async (store) => {
  const down = () => json(503, {});
  const { fetchImpl, calls } = fakeDrex({ startResponses: [down(), down()] });
  const reader = async () => ({ status: 200, finalUrl: 'https://example.com/', text: 'Example Domain' });
  const result = await runWebTask(store, { goal: 'Read heading', startUrl: 'https://example.com/', expectText: 'Example Domain', drexKey: KEY, fetchImpl, sleep: noSleep, pollMs: 0, reader, preferDeterministic: false });
  assert.equal(calls.starts.length, 2);
  assert.equal(calls.starts[0].idempotency_key, calls.starts[1].idempotency_key);
  assert.equal(result.engine, 'playwright');
  assert.equal(result.recoveredFrom, 'provider');
  assert.equal(result.task.status, 'COMPLETED');
}));

test('cancelling an active task cancels the remote Drex run', () => withStore(async (store) => {
  const { fetchImpl, calls } = fakeDrex({ runStates: [{ id: 'brun_test1', status: 'running' }] });
  let polls = 0;
  const sleep = async () => {
    polls += 1;
    if (polls === 2) store.cancel(store.listTasks(1)[0].id);
  };
  const result = await runWebTask(store, { goal: 'Long read', startUrl: 'https://example.com/', drexKey: KEY, fetchImpl, sleep, pollMs: 0, reader: neverReader });
  assert.equal(result.task.status, 'CANCELLED');
  assert.equal(calls.cancels, 1);
}));

test('budget below the Drex minimum stops before any call', () => withStore(async (store) => {
  const { fetchImpl, calls } = fakeDrex();
  const result = await runWebTask(store, { goal: 'Read', startUrl: 'https://example.com/', budgetUsd: 0.005, drexKey: KEY, fetchImpl, reader: neverReader });
  assert.equal(result.task.status, 'BUDGET_EXHAUSTED');
  assert.equal(calls.starts.length, 0);
}));

test('local and confidential targets never reach Drex', () => withStore(async (store) => {
  const { fetchImpl, calls } = fakeDrex();
  const reader = async (url) => ({ status: 200, finalUrl: url, text: 'Fixture OK' });
  const local = await runWebTask(store, { goal: 'Read fixture', startUrl: 'http://127.0.0.1:9/', expectText: 'Fixture OK', drexKey: KEY, fetchImpl, reader });
  assert.equal(local.engine, 'playwright');
  const confidential = await runWebTask(store, { goal: 'Read', startUrl: 'https://example.com/', sensitivity: 'confidential', drexKey: KEY, fetchImpl, reader });
  assert.equal(confidential.task.status, 'BLOCKED');
  assert.equal(calls.starts.length, 0);
  assert.equal(isPublicHost('http://localhost:3000'), false);
  assert.equal(isPublicHost('https://example.com'), true);
}));

test('cheapest engine first: a free deterministic check avoids any Drex call', () => withStore(async (store) => {
  const { fetchImpl, calls } = fakeDrex();
  const reader = async () => ({ status: 200, finalUrl: 'https://example.com/', text: 'Example Domain' });
  const result = await runWebTask(store, { goal: 'Read heading', startUrl: 'https://example.com/', expectText: 'Example Domain', drexKey: KEY, fetchImpl, reader });
  assert.equal(result.engine, 'playwright');
  assert.equal(result.task.known_cost_usd, 0);
  assert.equal(calls.starts.length, 0);
}));

test('escalates to Drex when the deterministic check cannot confirm, without re-reading after', () => withStore(async (store) => {
  const { fetchImpl, calls } = fakeDrex({ runStates: [succeeded('Found: Example Domain')] });
  let reads = 0;
  const reader = async () => { reads += 1; return { status: 200, finalUrl: 'https://example.com/', text: 'Landing page' }; };
  const result = await runWebTask(store, { goal: 'Find heading', startUrl: 'https://example.com/', expectText: 'Example Domain', drexKey: KEY, fetchImpl, sleep: noSleep, pollMs: 0, reader });
  assert.equal(reads, 1);
  assert.equal(calls.starts.length, 1);
  assert.equal(result.engine, 'drex');
  assert.equal(result.task.status, 'COMPLETED');
}));
