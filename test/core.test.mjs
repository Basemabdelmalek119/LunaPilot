import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.mjs';
import { routeTask, authorizeBudget } from '../src/router.mjs';
import { planTask, startTask } from '../src/supervisor.mjs';
import { redactSensitive, taskFingerprint } from '../src/privacy.mjs';
import { inspectProviders } from '../src/providers.mjs';

function withStore(fn, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'lunapilot-'));
  const store = createStore({ dataDir, ...options });
  try {
    fn(store);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('router prefers approved deterministic paths and restricts confidential tasks', () => {
  assert.equal(routeTask({ capabilities: { codexSession: true, playwrightWorkflow: true } }).engine, 'playwright');
  assert.equal(routeTask({ sensitivity: 'confidential', capabilities: { codexCliCostBounded: true } }).engine, null);
  assert.equal(routeTask({ sensitivity: 'confidential', capabilities: { codexSession: true } }).engine, 'codex-session');
  assert.equal(routeTask({ capabilities: { codexCliCostBounded: true } }).engine, 'codex-cli');
  assert.throws(() => routeTask({ sensitivity: 'unknown' }), /sensitivity/);
});

test('budget refuses unknown costs and prevents overspend', () => {
  assert.equal(authorizeBudget({ budgetUsd: 0.04, spentKnownUsd: 0, nextCostUsd: null, costKnown: false }).allowed, false);
  assert.equal(authorizeBudget({ budgetUsd: 0.04, spentKnownUsd: 0.02, nextCostUsd: 0.03, costKnown: true }).allowed, false);
  assert.equal(authorizeBudget({ budgetUsd: 0.04, spentKnownUsd: 0.01, nextCostUsd: 0.03, costKnown: true }).allowed, true);
});

test('provider discovery reports missing CLIs without reading credentials', async () => {
  const emptyPath = mkdtempSync(join(tmpdir(), 'lunapilot-empty-path-'));
  try {
    const health = await inspectProviders({ env: { PATH: emptyPath } });
    for (const id of ['codex-cli', 'claude-cli', 'drex']) {
      const provider = health.providers.find((entry) => entry.id === id);
      assert.equal(provider.available, false);
      assert.equal(provider.authenticated, null);
    }
    assert.deepEqual(health.mcp, []);
  } finally {
    rmSync(emptyPath, { recursive: true, force: true });
  }
});

test('task lifecycle persists verification and rejects invalid transitions', () => {
  withStore((store) => {
    const planned = planTask(store, { goal: 'Read public status', currentSession: true });
    assert.equal(planned.task.status, 'WAITING_FOR_USER');
    assert.equal(startTask(store, planned.task.id).status, 'EXECUTING');
    assert.equal(store.recordResult(planned.task.id, {
      verification: 'VERIFIED', summary: 'Status confirmed.', evidenceKinds: ['dom-readback'],
    }).status, 'COMPLETED');
    assert.equal(store.getTask(planned.task.id).verification, 'VERIFIED');
    assert.equal(store.getEvents(planned.task.id).at(-1).stage, 'COMPLETED');
    assert.throws(() => store.transition(planned.task.id, 'EXECUTING'), /Invalid task transition/);
  });
});

test('task text is not stored by default; opt-in text is redacted', () => {
  withStore((store) => {
    const task = store.createTask({ goal: 'Use api_key=sk-abcdefghijklmnop to inspect account' });
    assert.equal(task.goal_label, 'Private task');
    assert.notEqual(task.goal_fingerprint, 'Use api_key=sk-abcdefghijklmnop to inspect account');
    assert.notEqual(task.goal_fingerprint, taskFingerprint('Use api_key=sk-abcdefghijklmnop to inspect account'));
  });
  withStore((store) => {
    const task = store.createTask({ goal: 'Use api_key=sk-abcdefghijklmnop to inspect account' });
    assert.doesNotMatch(task.goal_label, /sk-abcdefghijklmnop/);
  }, { storeTaskText: true });
  assert.match(redactSensitive('Bearer abcdefghijklmnop'), /REDACTED/);
  assert.equal(taskFingerprint('same'), taskFingerprint('same'));
});

test('database refuses a shared data directory instead of changing its permissions', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'lunapilot-shared-'));
  try {
    chmodSync(dataDir, 0o755);
    assert.throws(() => createStore({ dataDir }), /must not be accessible/);
    assert.equal((statSync(dataDir).mode & 0o777), 0o755);
  } finally {
    chmodSync(dataDir, 0o700);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('side-effect action claims require approval and are never duplicated', () => {
  withStore((store) => {
    const task = store.createTask({ goal: 'Send a message' });
    assert.equal(store.claimAction(task.id, 'send-message-1').claimed, false);
    store.authorizeSideEffects(task.id);
    store.transition(task.id, 'PLANNING');
    store.transition(task.id, 'ROUTING');
    store.transition(task.id, 'WAITING_FOR_USER');
    store.transition(task.id, 'EXECUTING');
    assert.equal(store.claimAction(task.id, 'send-message-1').claimed, true);
    assert.equal(store.claimAction(task.id, 'send-message-1').claimed, false);
    store.cancel(task.id);
    assert.throws(() => store.addProgress(task.id, 'EXECUTING', 'Continue sending'), /no further actions/);
    assert.equal(store.claimAction(task.id, 'send-message-2').claimed, false);
  });
});

test('attempt limit stops repeated recovery', () => {
  withStore((store) => {
    const task = store.createTask({ goal: 'Read status' });
    store.transition(task.id, 'PLANNING');
    store.transition(task.id, 'ROUTING');
    store.transition(task.id, 'EXECUTING');
    assert.equal(store.addAttempt(task.id), true);
    assert.equal(store.addAttempt(task.id), true);
    assert.equal(store.addAttempt(task.id), true);
    assert.equal(store.addAttempt(task.id), false);
    assert.equal(store.getTask(task.id).status, 'BUDGET_EXHAUSTED');
  });
});

test('installed CLI queues, starts, and verifies a confidential task without persisting its text', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'lunapilot-cli-'));
  const cli = fileURLToPath(new URL('../bin/lunapilot.mjs', import.meta.url));
  const invoke = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, LUNAPILOT_HOME: dataDir },
  });
  try {
    const queued = invoke('run', '--current-session', '--sensitivity', 'confidential', 'Read public report');
    assert.equal(queued.status, 0, queued.stderr);
    const queuedJson = JSON.parse(queued.stdout.slice(0, queued.stdout.indexOf('\nQueued only;')));
    assert.equal(queuedJson.task.status, 'WAITING_FOR_USER');
    assert.equal(queuedJson.route.engine, 'codex-session');

    const begun = invoke('begin', queuedJson.task.id);
    assert.equal(begun.status, 0, begun.stderr);
    const completed = invoke('complete', queuedJson.task.id, 'VERIFIED', 'State read back', 'dom-readback');
    assert.equal(completed.status, 0, completed.stderr);
    assert.equal(JSON.parse(completed.stdout).status, 'COMPLETED');

    const history = invoke('history');
    assert.equal(history.status, 0, history.stderr);
    assert.equal(JSON.parse(history.stdout)[0].goal, 'Private task');
    assert.doesNotMatch(history.stdout, /Read public report/);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
