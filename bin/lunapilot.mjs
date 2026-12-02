#!/usr/bin/env node
import { mkdirSync, readFileSync, symlinkSync, existsSync, lstatSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from '../src/store.mjs';
import { planTask, startTask } from '../src/supervisor.mjs';
import { inspectProviders } from '../src/providers.mjs';
import { startDashboard } from '../src/dashboard.mjs';
import { authorizeBudget } from '../src/router.mjs';
import { createDrexAdapter, resolveDrexKey } from '../src/drex.mjs';
import { runWebTask } from '../src/execute.mjs';

const here = resolve(fileURLToPath(new URL('..', import.meta.url)));
const skillSource = join(here, 'skill', 'SKILL.md');
const help = `LunaPilot — local-first computer-use task ledger

Usage:
  lunapilot doctor
  lunapilot run <goal> [--current-session] [--sensitivity public|personal|confidential]
  lunapilot run <goal> --url <start-url> [--allow <origin>]... [--expect <text>]
                [--budget <usd>] [--max-seconds <n>] [--engine auto|drex|playwright]
                execute a read-only web task now (auto = free Playwright check, then Drex)
  lunapilot begin <task-id>
  lunapilot guard <task-id>
  lunapilot progress <task-id> <stage> <message>
  lunapilot complete <task-id> <VERIFIED|PARTIALLY_VERIFIED|NOT_VERIFIED|BLOCKED> <summary> [evidence-kind ...]
  lunapilot authorize <task-id>
  lunapilot claim-action <task-id> <stable-action-key>
  lunapilot cancel <task-id>
  lunapilot status
  lunapilot history
  lunapilot dashboard [port]
  lunapilot benchmark [--live]
  lunapilot config
  lunapilot install

Task text and page content are not retained by default. External CLI execution is
disabled when cost cannot be bounded. No Codex agent is spawned by "run".
`;

function formatTask(task) {
  return {
    id: task.id, status: task.status, goal: task.goal_label, engine: task.engine,
    attempts: task.attempts, verification: task.verification,
    knownCostUsd: task.known_cost_usd, costStatus: task.cost_status,
    evidenceCount: task.evidence_count, failureCategory: task.failure_category,
    externalRef: task.external_ref, updatedAt: task.updated_at,
  };
}

function loadConfig() {
  const configPath = process.env.LUNAPILOT_CONFIG || join(homedir(), '.config', 'lunapilot', 'config.json');
  return existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
}

function makeStore(config = loadConfig()) {
  return createStore({ storeTaskText: config.storeTaskText === true });
}

async function main(args) {
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(help);
    return;
  }
  if (command === 'config') {
    process.stdout.write(`${JSON.stringify({
      defaultExternalBudgetUsd: 0.04,
      storeTaskText: false,
      externalCliExecution: 'disabled when cost cannot be bounded',
      dataDirectory: process.env.LUNAPILOT_HOME || join(homedir(), '.local', 'share', 'lunapilot'),
    }, null, 2)}\n`);
    return;
  }
  if (command === 'doctor') {
    const health = await inspectProviders({ drexConfig: loadConfig().drex });
    process.stdout.write(`${JSON.stringify({
      node: process.version,
      platform: process.platform,
      providers: health.providers.map(({ id, available, authenticated, cost, autoRunnable, path, keySource, models, error }) => ({
        id, available, authenticated, cost, autoRunnable, executable: path,
        ...(keySource !== undefined ? { keySource, models, error } : {}),
      })),
      mcp: health.mcp,
      policy: {
        defaultExternalBudgetUsd: 0.04,
        currentSessionOnlyByDefault: true,
        noCredentialValuesReadOrStored: true,
      },
    }, null, 2)}\n`);
    return;
  }
  if (command === 'benchmark') {
    const benchDir = join(here, 'benchmark');
    if (rest.includes('--live')) {
      await import(join(benchDir, 'run.mjs'));
      return;
    }
    const latest = join(benchDir, 'results', 'latest.json');
    if (!existsSync(latest)) {
      process.stdout.write('No benchmark results yet. Run "lunapilot benchmark --live" (spends a few cents of capped Drex credit).\n');
      return;
    }
    process.stdout.write(`${readFileSync(latest, 'utf8')}\nReport: ${join(benchDir, 'REPORT.md')}\n`);
    return;
  }
  if (command === 'install') {
    const update = rest.includes('--update');
    const binDir = join(homedir(), '.local', 'bin');
    const skillsDir = join(homedir(), '.codex', 'skills', 'luna-pilot');
    const linkPath = join(binDir, 'lunapilot');
    const target = join(here, 'bin', 'lunapilot.mjs');
    const skillText = readFileSync(skillSource, 'utf8');
    mkdirSync(binDir, { recursive: true, mode: 0o700 });
    mkdirSync(join(homedir(), '.codex', 'skills'), { recursive: true, mode: 0o700 });
    const { writeFileSync } = await import('node:fs');
    const installedLink = lstatSync(linkPath, { throwIfNoEntry: false });
    if (installedLink) {
      if (!installedLink.isSymbolicLink() || readlinkSync(linkPath) !== target) {
        throw new Error(`Refusing to overwrite existing path: ${linkPath}`);
      }
    } else {
      symlinkSync(target, linkPath);
    }
    const skillPath = join(skillsDir, 'SKILL.md');
    if (existsSync(skillsDir)) {
      const { readdirSync } = await import('node:fs');
      const entries = readdirSync(skillsDir);
      if (entries.length !== 1 || entries[0] !== 'SKILL.md' || !existsSync(skillPath)) {
        throw new Error(`Refusing to update unexpected skill contents: ${skillsDir}`);
      }
      const installedText = readFileSync(skillPath, 'utf8');
      if (installedText !== skillText && !update) {
        throw new Error('Installed skill differs from source; use install --update to refresh LunaPilot files.');
      }
      if (installedText !== skillText) writeFileSync(skillPath, skillText, { mode: 0o600 });
    } else {
      mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
      writeFileSync(skillPath, skillText, { mode: 0o600, flag: 'wx' });
    }
    process.stdout.write(`Installed CLI link at ${linkPath}\nInstalled Codex skill at ${skillsDir}\n`);
    return;
  }

  const config = loadConfig();
  const store = makeStore(config);
  try {
    if (command === 'run') {
      const positional = [];
      const allow = [];
      let currentSession = false;
      let sideEffects = false;
      let sensitivity = 'personal';
      let url = null;
      let expectText = null;
      let budgetUsd = Number(config.drex?.maxCostUsdPerTask ?? 0.04);
      let maxSeconds = 180;
      let engine = 'auto';
      const valueOf = (index) => {
        if (rest[index + 1] === undefined) throw new Error(`Missing value for ${rest[index]}`);
        return rest[index + 1];
      };
      for (let index = 0; index < rest.length; index += 1) {
        const argument = rest[index];
        if (argument === '--current-session') currentSession = true;
        else if (argument === '--side-effects') sideEffects = true;
        else if (argument === '--sensitivity') sensitivity = valueOf(index++);
        else if (argument === '--url') url = valueOf(index++);
        else if (argument === '--allow') allow.push(valueOf(index++));
        else if (argument === '--expect') expectText = valueOf(index++);
        else if (argument === '--budget') budgetUsd = Number(valueOf(index++));
        else if (argument === '--max-seconds') maxSeconds = Number(valueOf(index++));
        else if (argument === '--engine') engine = valueOf(index++);
        else if (argument.startsWith('--')) throw new Error(`Unknown run option: ${argument}`);
        else positional.push(argument);
      }
      const goal = positional.join(' ');
      if (!goal.trim()) throw new Error('Provide a task goal.');
      if (url) {
        if (sideEffects) throw new Error('Web execution is read-only; side-effect tasks must go through the Codex skill with approval.');
        if (!Number.isFinite(budgetUsd) || budgetUsd < 0) throw new Error('--budget must be a non-negative number.');
        if (!Number.isInteger(maxSeconds) || maxSeconds < 10 || maxSeconds > 1800) throw new Error('--max-seconds must be 10..1800.');
        const { key } = config.drex?.enabled === false ? { key: null } : resolveDrexKey({ config: config.drex });
        const started = Date.now();
        const result = await runWebTask(store, {
          goal, startUrl: url, allowedOrigins: allow, expectText, sensitivity, budgetUsd, maxSeconds, engine, drexKey: key,
          onProgress: (stage, message) => process.stderr.write(`[${stage}] ${message}\n`),
        });
        process.stdout.write(`${JSON.stringify({
          task: formatTask(store.getTask(result.task.id)),
          engine: result.engine,
          verification: result.verification,
          checks: result.checks,
          drexRunId: result.runId,
          answer: result.answer,
          knownCostUsd: store.getTask(result.task.id).known_cost_usd,
          elapsedMs: Date.now() - started,
        }, null, 2)}\n`);
        if (result.verification !== 'VERIFIED') process.exitCode = 3;
        return;
      }
      const { task, route } = planTask(store, { goal, sensitivity, currentSession, sideEffects });
      process.stdout.write(`${JSON.stringify({ task: formatTask(task), route }, null, 2)}\n`);
      process.stdout.write(task.status === 'BLOCKED'
        ? 'No safe executor is available. Review the doctor output and do not replay side effects.\n'
        : 'Queued only; no provider was launched. In Codex, invoke $luna-pilot with this task ID to execute it.\n');
      return;
    }
    if (command === 'begin') {
      const task = startTask(store, rest[0]);
      process.stdout.write(`${JSON.stringify(formatTask(task), null, 2)}\n`);
      return;
    }
    if (command === 'guard') {
      const result = store.guardTask(rest[0]);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.allowed) process.exitCode = 2;
      return;
    }
    if (command === 'progress') {
      const [id, stage, ...messageParts] = rest;
      if (!id || !stage || !messageParts.length) throw new Error('Usage: lunapilot progress <task-id> <stage> <message>');
      const task = store.getTask(id);
      if (!task) throw new Error(`Task not found: ${id}`);
      store.addProgress(id, stage, messageParts.join(' '));
      process.stdout.write(`${JSON.stringify(formatTask(store.getTask(id)), null, 2)}\n`);
      return;
    }
    if (command === 'complete') {
      const [id, verification, ...remaining] = rest;
      if (!id || !verification || remaining.length === 0) throw new Error('Usage: lunapilot complete <task-id> <verification> <summary> [evidence-kind ...]');
      const result = store.recordResult(id, { verification, summary: remaining[0], evidenceKinds: remaining.slice(1) });
      process.stdout.write(`${JSON.stringify(formatTask(result), null, 2)}\n`);
      return;
    }
    if (command === 'authorize') {
      process.stdout.write(`${JSON.stringify(formatTask(store.authorizeSideEffects(rest[0])), null, 2)}\n`);
      return;
    }
    if (command === 'claim-action') {
      const [id, actionKey] = rest;
      if (!id || !actionKey) throw new Error('Usage: lunapilot claim-action <task-id> <stable-action-key>');
      const result = store.claimAction(id, actionKey);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.claimed) process.exitCode = 2;
      return;
    }
    if (command === 'cancel') {
      const before = store.getTask(rest[0]);
      const task = store.cancel(rest[0]);
      if (before?.engine === 'drex' && before.external_ref && task.status === 'CANCELLED') {
        const { key } = resolveDrexKey({ config: config.drex });
        if (key) await createDrexAdapter({ key }).cancel(before.external_ref);
      }
      process.stdout.write(`${JSON.stringify(formatTask(task), null, 2)}\n`);
      return;
    }
    if (command === 'status' || command === 'history') {
      process.stdout.write(`${JSON.stringify(store.listTasks().map(formatTask), null, 2)}\n`);
      return;
    }
    if (command === 'dashboard') {
      const port = Number(rest[0] || 4317);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Port must be 1..65535.');
      const health = await inspectProviders();
      const server = startDashboard(store, { port, health });
      server.on('listening', () => process.stdout.write(`LunaPilot dashboard: http://127.0.0.1:${port}\n`));
      process.on('SIGINT', () => server.close(() => store.close()));
      process.on('SIGTERM', () => server.close(() => store.close()));
      return;
    }
    if (command === 'budget-check') {
      const allowed = authorizeBudget({
        budgetUsd: Number(rest[0]), spentKnownUsd: Number(rest[1]),
        nextCostUsd: rest[2] === 'unknown' ? null : Number(rest[2]),
        costKnown: rest[2] !== 'unknown',
      });
      process.stdout.write(`${JSON.stringify(allowed, null, 2)}\n`);
      if (!allowed.allowed) process.exitCode = 2;
      return;
    }
    throw new Error(`Unknown command: ${command}\n${help}`);
  } finally {
    if (command !== 'dashboard') store.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`lunapilot: ${error.message}\n`);
  process.exitCode = 1;
});
