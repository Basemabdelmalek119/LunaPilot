import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createDrexAdapter, resolveDrexKey } from './drex.mjs';

function findExecutable(name, env = process.env) {
  for (const dir of (env.PATH || '').split(delimiter)) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return null;
}

function runStatusCommand(path, args, timeout = 15_000) {
  if (!path) return { ok: false, output: '' };
  const result = spawnSync(path, args, { encoding: 'utf8', timeout, maxBuffer: 128 * 1024 });
  return { ok: result.status === 0, output: `${result.stdout || ''}\n${result.stderr || ''}` };
}

function mcpRows(output) {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*([a-z][a-z0-9_-]*)\s+.+?\s+(enabled|disabled)\s+\S+\s*$/i);
    return match ? [{ name: match[1], enabled: match[2].toLowerCase() === 'enabled' }] : [];
  });
}

export async function inspectProviders({ env = process.env, drexConfig, fetchImpl = fetch } = {}) {
  const codexPath = findExecutable('codex', env);
  const claudePath = findExecutable('claude', env);
  const drexPath = findExecutable('nace', env);
  const drexKey = drexConfig?.enabled === false ? { key: null, source: null } : resolveDrexKey({ env, config: drexConfig });
  let drexApi = { ok: false, models: [], error: drexKey.key ? null : 'no key configured' };
  if (drexKey.key) {
    try {
      drexApi = await createDrexAdapter({ key: drexKey.key, fetchImpl }).health();
    } catch (error) {
      drexApi = { ok: false, models: [], error: error.category || 'error' };
    }
  }
  const codexLogin = runStatusCommand(codexPath, ['login', 'status']);
  const claudeAuth = runStatusCommand(claudePath, ['auth', 'status']);
  let claudeAuthenticated = false;
  if (claudePath && claudeAuth.ok) {
    const status = JSON.parse(claudeAuth.output);
    if (typeof status.loggedIn !== 'boolean') {
      throw new Error('Claude auth status returned an unexpected response.');
    }
    claudeAuthenticated = status.loggedIn;
  }
  const mcpResult = runStatusCommand(codexPath, ['mcp', 'list']);
  const mcp = mcpRows(mcpResult.output);
  let playwright = false;
  try {
    await import('@playwright/test');
    playwright = true;
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  }
  const chrome = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].find((path) => existsSync(path));
  return {
    providers: [
      { id: 'codex-cli', available: Boolean(codexPath), authenticated: codexPath ? codexLogin.ok : null, cost: 'unknown', autoRunnable: false, path: codexPath },
      { id: 'claude-cli', available: Boolean(claudePath), authenticated: claudePath ? claudeAuthenticated : null, cost: 'unknown', autoRunnable: false, path: claudePath },
      { id: 'drex', transport: 'https-api', available: Boolean(drexKey.key), authenticated: drexKey.key ? drexApi.ok : null, cost: drexApi.ok ? 'per-run-capped' : 'unknown', autoRunnable: drexApi.ok, path: drexPath, keySource: drexKey.source, models: drexApi.models, error: drexApi.error },
      { id: 'playwright', available: playwright && Boolean(chrome), authenticated: null, cost: 'known-zero', autoRunnable: playwright && Boolean(chrome), path: chrome || null },
      { id: 'native-macos', available: false, authenticated: null, cost: 'known-zero', autoRunnable: false, path: null },
    ],
    mcp,
  };
}
