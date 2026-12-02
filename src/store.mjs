import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { redactSensitive, taskFingerprint } from './privacy.mjs';

export const STATES = [
  'RECEIVED', 'PLANNING', 'ROUTING', 'EXECUTING', 'VERIFYING',
  'RECOVERING', 'WAITING_FOR_USER', 'BLOCKED', 'BUDGET_EXHAUSTED',
  'CANCELLED', 'PARTIALLY_COMPLETED', 'COMPLETED', 'FAILED',
];

const terminal = new Set(['BLOCKED', 'BUDGET_EXHAUSTED', 'CANCELLED', 'PARTIALLY_COMPLETED', 'COMPLETED', 'FAILED']);
const transitions = {
  RECEIVED: ['PLANNING', 'CANCELLED'],
  PLANNING: ['ROUTING', 'BLOCKED', 'BUDGET_EXHAUSTED', 'CANCELLED'],
  ROUTING: ['EXECUTING', 'WAITING_FOR_USER', 'BLOCKED', 'BUDGET_EXHAUSTED', 'CANCELLED'],
  EXECUTING: ['VERIFYING', 'RECOVERING', 'WAITING_FOR_USER', 'BLOCKED', 'BUDGET_EXHAUSTED', 'CANCELLED', 'PARTIALLY_COMPLETED', 'FAILED'],
  VERIFYING: ['COMPLETED', 'RECOVERING', 'BLOCKED', 'CANCELLED', 'PARTIALLY_COMPLETED', 'FAILED'],
  RECOVERING: ['ROUTING', 'EXECUTING', 'WAITING_FOR_USER', 'BLOCKED', 'BUDGET_EXHAUSTED', 'CANCELLED', 'FAILED'],
  WAITING_FOR_USER: ['EXECUTING', 'BLOCKED', 'CANCELLED'],
};

export function defaultDataDir() {
  return process.env.LUNAPILOT_HOME || join(homedir(), '.local', 'share', 'lunapilot');
}

export function createStore({ dataDir = defaultDataDir(), storeTaskText = false } = {}) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if ((statSync(dataDir).mode & 0o077) !== 0) {
    throw new Error('LunaPilot data directory must not be accessible to group or other users.');
  }
  const dbPath = join(dataDir, 'lunapilot.sqlite');
  const db = new DatabaseSync(dbPath);
  chmodSync(dbPath, 0o600);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      goal_fingerprint TEXT NOT NULL,
      goal_label TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN (${STATES.map((state) => `'${state}'`).join(',')})),
      engine TEXT,
      sensitivity TEXT NOT NULL CHECK(sensitivity IN ('public','personal','confidential')),
      side_effects_authorized INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      known_cost_usd REAL,
      cost_status TEXT NOT NULL DEFAULT 'unknown' CHECK(cost_status IN ('known','unknown','none')),
      verification TEXT CHECK(verification IN ('VERIFIED','PARTIALLY_VERIFIED','NOT_VERIFIED','BLOCKED')),
      summary TEXT,
      failure_category TEXT,
      evidence_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      external_ref TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      stage TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_task_time ON events(task_id, created_at);
    CREATE TABLE IF NOT EXISTS action_claims (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      action_fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY(task_id, action_fingerprint)
    );
    CREATE TABLE IF NOT EXISTS provider_performance (
      engine TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL DEFAULT 0,
      verified_successes INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);

  const columns = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  for (const [name, type] of [['failure_category', 'TEXT'], ['started_at', 'TEXT'], ['completed_at', 'TEXT'], ['external_ref', 'TEXT']]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${type}`);
  }

  const now = () => new Date().toISOString();
  const getTask = (id) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);

  function addEvent(taskId, stage, message) {
    db.prepare('INSERT INTO events(task_id, stage, message, created_at) VALUES (?, ?, ?, ?)')
      .run(taskId, stage, redactSensitive(message), now());
  }

  function guardTask(id) {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    return { allowed: !terminal.has(task.status), status: task.status };
  }

  function addProgress(id, stage, message) {
    const guard = guardTask(id);
    if (!guard.allowed) throw new Error(`Task is ${guard.status}; no further actions are allowed.`);
    addEvent(id, stage, message);
    return getTask(id);
  }

  function createTask({ id, goal, sensitivity = 'personal', engine = null, sideEffectsAuthorized = false }) {
    if (typeof goal !== 'string' || !goal.trim() || goal.length > 10_000) {
      throw new TypeError('goal must contain 1 to 10000 characters');
    }
    if (!['public', 'personal', 'confidential'].includes(sensitivity)) {
      throw new TypeError('sensitivity must be public, personal, or confidential');
    }
    const taskId = id || crypto.randomUUID();
    const timestamp = now();
    const label = storeTaskText ? redactSensitive(goal).replace(/\s+/g, ' ').slice(0, 160) : 'Private task';
    db.prepare(`INSERT INTO tasks
      (id, goal_fingerprint, goal_label, status, engine, sensitivity, side_effects_authorized, created_at, updated_at)
      VALUES (?, ?, ?, 'RECEIVED', ?, ?, ?, ?, ?)`)
      .run(taskId, taskFingerprint(crypto.randomUUID()), label, engine, sensitivity, sideEffectsAuthorized ? 1 : 0, timestamp, timestamp);
    addEvent(taskId, 'RECEIVED', 'Task received; task text is not retained.');
    return getTask(taskId);
  }

  function transition(id, nextStatus, { engine, message } = {}) {
    if (!STATES.includes(nextStatus)) throw new TypeError(`Unknown task state: ${nextStatus}`);
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (!transitions[task.status]?.includes(nextStatus)) {
      throw new Error(`Invalid task transition: ${task.status} -> ${nextStatus}`);
    }
    const timestamp = now();
    db.prepare(`UPDATE tasks SET status = ?, engine = COALESCE(?, engine), updated_at = ?,
      started_at = CASE WHEN ? = 'EXECUTING' THEN COALESCE(started_at, ?) ELSE started_at END,
      completed_at = CASE WHEN ? THEN ? ELSE completed_at END WHERE id = ?`)
      .run(nextStatus, engine ?? null, timestamp, nextStatus, timestamp, terminal.has(nextStatus) ? 1 : 0, timestamp, id);
    addEvent(id, nextStatus, message || `Task entered ${nextStatus}.`);
    return getTask(id);
  }

  function addAttempt(id) {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (terminal.has(task.status)) throw new Error(`Cannot retry terminal task: ${task.status}`);
    if (task.attempts >= 3) {
      transition(id, 'BUDGET_EXHAUSTED', { message: 'Maximum of three attempts reached.' });
      return false;
    }
    db.prepare('UPDATE tasks SET attempts = attempts + 1, updated_at = ? WHERE id = ?').run(now(), id);
    return true;
  }

  function authorizeSideEffects(id) {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (terminal.has(task.status)) throw new Error(`Cannot authorize terminal task: ${task.status}`);
    db.prepare('UPDATE tasks SET side_effects_authorized = 1, updated_at = ? WHERE id = ?').run(now(), id);
    addEvent(id, task.status, 'A human explicitly authorized side effects for this task.');
    return getTask(id);
  }

  function claimAction(id, actionKey) {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (task.status !== 'EXECUTING') return { claimed: false, reason: `Task is ${task.status}; side effects are blocked.` };
    if (!task.side_effects_authorized) return { claimed: false, reason: 'Human approval is required before side effects.' };
    const actionFingerprint = taskFingerprint(actionKey);
    try {
      db.prepare('INSERT INTO action_claims(task_id, action_fingerprint, created_at) VALUES (?, ?, ?)')
        .run(id, actionFingerprint, now());
      addEvent(id, task.status, 'A one-time side-effect action claim was recorded.');
      return { claimed: true, reason: 'First claim; do not replay this action.' };
    } catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR' && String(error.message).includes('UNIQUE constraint failed')) {
        return { claimed: false, reason: 'Duplicate action blocked; inspect state instead of replaying.' };
      }
      throw error;
    }
  }

  function recordResult(id, { verification, summary, evidenceKinds = [], knownCostUsd = null }) {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (!['VERIFIED', 'PARTIALLY_VERIFIED', 'NOT_VERIFIED', 'BLOCKED'].includes(verification)) {
      throw new TypeError('Invalid verification status');
    }
    if (!['EXECUTING', 'VERIFYING', 'WAITING_FOR_USER'].includes(task.status)) {
      throw new Error(`Cannot record a result in state ${task.status}`);
    }
    if (!Array.isArray(evidenceKinds) || evidenceKinds.some((kind) => typeof kind !== 'string' || kind.length > 80)) {
      throw new TypeError('evidenceKinds must be short labels');
    }
    if (knownCostUsd !== null && (!Number.isFinite(knownCostUsd) || knownCostUsd < 0)) {
      throw new TypeError('knownCostUsd must be a non-negative number or null');
    }
    if (task.status !== 'VERIFYING') transition(id, 'VERIFYING', { message: 'Collecting independent verification evidence.' });
    const status = {
      VERIFIED: 'COMPLETED',
      PARTIALLY_VERIFIED: 'PARTIALLY_COMPLETED',
      NOT_VERIFIED: 'FAILED',
      BLOCKED: 'BLOCKED',
    }[verification];
    const timestamp = now();
    const failureCategory = verification === 'NOT_VERIFIED' ? 'verification_failed' : verification === 'BLOCKED' ? 'blocked' : null;
    db.prepare(`UPDATE tasks SET verification = ?, summary = ?, failure_category = ?, evidence_count = ?, known_cost_usd = ?,
      cost_status = ?, updated_at = ? WHERE id = ?`)
      .run(verification, redactSensitive(summary || '').slice(0, 1000), failureCategory, evidenceKinds.length, knownCostUsd,
        knownCostUsd === null ? 'unknown' : 'known', timestamp, id);
    if (status === 'BLOCKED') {
      transition(id, 'BLOCKED', { message: 'Task stopped; human input or authorization is required.' });
    } else {
      transition(id, status, { message: `Result recorded with ${verification} verification.` });
    }
    if (task.engine) {
      db.prepare(`INSERT INTO provider_performance(engine, attempts, verified_successes, updated_at)
        VALUES (?, 1, ?, ?) ON CONFLICT(engine) DO UPDATE SET
        attempts = attempts + 1, verified_successes = verified_successes + excluded.verified_successes,
        updated_at = excluded.updated_at`)
        .run(task.engine, verification === 'VERIFIED' ? 1 : 0, timestamp);
    }
    return getTask(id);
  }

  function setExternalRef(id, ref) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(ref)) throw new TypeError('Invalid external reference');
    db.prepare('UPDATE tasks SET external_ref = ?, updated_at = ? WHERE id = ?').run(ref, now(), id);
  }

  function fail(id, status, category, message, knownCostUsd = null) {
    db.prepare(`UPDATE tasks SET failure_category = ?, known_cost_usd = COALESCE(?, known_cost_usd),
      cost_status = CASE WHEN ? IS NOT NULL THEN 'known' ELSE cost_status END, updated_at = ? WHERE id = ?`)
      .run(category, knownCostUsd, knownCostUsd, now(), id);
    return transition(id, status, { message });
  }

  function cancel(id) {
    const task = getTask(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    if (terminal.has(task.status)) return task;
    return transition(id, 'CANCELLED', { message: 'Cancellation requested; active operator must stop before further actions.' });
  }

  function getEvents(id) {
    return db.prepare('SELECT stage, message, created_at FROM events WHERE task_id = ? ORDER BY id').all(id);
  }

  function listTasks(limit = 50) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError('limit must be 1..200');
    return db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  function getPerformance() {
    return db.prepare('SELECT engine, attempts, verified_successes, updated_at FROM provider_performance ORDER BY engine').all();
  }

  function getMetrics() {
    return db.prepare(`SELECT COUNT(*) AS task_count,
      SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS verified_tasks,
      SUM(CASE WHEN known_cost_usd IS NOT NULL THEN known_cost_usd ELSE 0 END) AS known_cost_usd,
      SUM(CASE WHEN known_cost_usd IS NULL AND cost_status = 'unknown' THEN 1 ELSE 0 END) AS unknown_cost_tasks
      FROM tasks`).get();
  }

  return { db, dataDir, createTask, getTask, transition, addEvent, addProgress, guardTask, addAttempt, authorizeSideEffects, claimAction, recordResult, cancel, getEvents, listTasks, setExternalRef, fail, getPerformance, getMetrics, close: () => db.close() };
}
