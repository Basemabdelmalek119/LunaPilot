#!/usr/bin/env node
// Real comparative benchmark on public read-only tasks. Spends real Drex credit (each run capped).
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../src/store.mjs';
import { runWebTask } from '../src/execute.mjs';
import { createDrexAdapter, resolveDrexKey } from '../src/drex.mjs';

const configPath = join(homedir(), '.config', 'lunapilot', 'config.json');
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
const { key } = resolveDrexKey({ config: config.drex });
if (!key) throw new Error('No Drex key configured; see README.');
const maxCostPerRun = Number(process.env.LUNAPILOT_BENCH_MAX_COST || 0.03);

const tasks = [
  { id: 'A-single-page', goal: 'Open the page and report the page title exactly.', startUrl: 'https://example.com/', expectText: 'Example Domain' },
  { id: 'B-navigate', goal: 'Find the IANA page that explains example domains (example.com etc.) and report which RFCs reserve them.', startUrl: 'https://www.iana.org/', allowedOrigins: ['https://www.iana.org'], expectText: 'RFC 2606' },
];
const modes = [
  { id: 'drex-direct', engine: 'drex' },
  { id: 'lunapilot-auto', engine: 'auto' },
];

const store = createStore({ storeTaskText: false });
const results = [];
try {
  for (const task of tasks) {
    for (const mode of modes) {
      const started = Date.now();
      const out = await runWebTask(store, {
        goal: task.goal, startUrl: task.startUrl, allowedOrigins: task.allowedOrigins || [], expectText: task.expectText,
        budgetUsd: maxCostPerRun, maxSeconds: 180, engine: mode.engine, drexKey: key,
        onProgress: (stage, message) => process.stderr.write(`[${task.id}/${mode.id}] ${message}\n`),
      });
      const row = store.getTask(out.task.id);
      const events = store.getEvents(out.task.id);
      results.push({
        task: task.id, mode: mode.id, engine: row.engine, status: row.status, verification: row.verification,
        elapsedMs: Date.now() - started, attempts: row.attempts,
        drexRuns: events.filter((e) => /Drex run brun_\w+ queued/.test(e.message)).length,
        knownCostUsd: row.known_cost_usd, humanInterventions: 0,
      });
    }
  }

  // Live cancellation: a queued/running run cancelled before completion is not charged.
  const drex = createDrexAdapter({ key });
  const run = await drex.start({ task: 'Read the page title.', startUrl: 'https://example.com/', maxCostUsd: 0.01, maxSeconds: 60 });
  const cancelled = await drex.cancel(run.id);
  const after = await drex.get(run.id);
  results.push({ task: 'C-cancel', mode: 'drex-api', status: after.status, cancelResponse: cancelled.status, knownCostUsd: after.usage?.cost_usd ?? 0 });
} finally {
  store.close();
}

const outDir = new URL('./results/', import.meta.url);
mkdirSync(outDir, { recursive: true });
writeFileSync(new URL('latest.json', outDir), JSON.stringify({ generatedAt: new Date().toISOString(), maxCostPerRun, results }, null, 2));
process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
