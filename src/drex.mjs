import { readFileSync } from 'node:fs';

export const DREX_BASE_URL = 'https://console.nace.ai';
const FINAL = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'timed_out']);
const KEY_PATTERN = /^nace_sk_[A-Za-z0-9_-]{43}$/;

export class DrexError extends Error {
  constructor(category, message, { status = null, code = null, retryable = false } = {}) {
    super(message);
    this.category = category;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

function readEnvVar(file, name) {
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.replace(/^\s*export\s+/, '');
    const eq = line.indexOf('=');
    if (eq < 0 || line.slice(0, eq).trim() !== name) continue;
    return line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return null;
}

// Resolution order: NACE_API_KEY, legacy DREX_API_KEY, then a configured env file (e.g. another project's .env).
export function resolveDrexKey({ env = process.env, config = {} } = {}) {
  const candidates = [
    ['NACE_API_KEY', () => env.NACE_API_KEY],
    ['DREX_API_KEY', () => env.DREX_API_KEY],
  ];
  if (config.keyFile && config.keyVar) {
    candidates.push([`${config.keyVar} in configured key file`, () => readEnvVar(config.keyFile, config.keyVar)]);
  }
  for (const [source, read] of candidates) {
    let value;
    try {
      value = read();
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'EACCES') continue;
      throw error;
    }
    if (value && KEY_PATTERN.test(value)) return { key: value, source };
  }
  return { key: null, source: null };
}

function classify(status, body) {
  const code = body?.error?.code || body?.code || null;
  if (status === 401 || status === 403) return new DrexError('auth', 'Drex rejected the API key.', { status, code });
  if (status === 402) return new DrexError('budget', 'Drex account balance is insufficient.', { status, code });
  if (status === 409) return new DrexError('conflict', `Drex conflict (${code || 'unknown'}).`, { status, code });
  if (status === 422) return new DrexError(code === 'origin_blocked' ? 'policy' : 'invalid_request', `Drex refused the run (${code || 'invalid_request'}).`, { status, code });
  if (status === 429) return new DrexError(code === 'daily_spend_limit' ? 'budget' : 'rate_limited', `Drex limit reached (${code || 'rate_limited'}).`, { status, code, retryable: code === 'rate_limited' });
  if (status >= 500) return new DrexError('provider', `Drex server error ${status}.`, { status, code, retryable: true });
  return new DrexError('unexpected', `Unexpected Drex response ${status}.`, { status, code });
}

export function createDrexAdapter({ key, baseUrl = DREX_BASE_URL, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!key) throw new DrexError('auth', 'No Drex API key is configured.');

  async function request(method, path, body, timeoutMs = 20_000) {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new DrexError(timedOut ? 'timeout' : 'network', timedOut ? 'Drex request timed out.' : 'Could not reach Drex.', { retryable: true });
    }
    let parsed = null;
    const text = await response.text();
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new DrexError('unexpected', `Drex returned non-JSON (HTTP ${response.status}).`, { status: response.status });
      }
    }
    if (!response.ok) throw classify(response.status, parsed);
    return parsed;
  }

  async function health() {
    const models = await request('GET', '/v1/models');
    const list = Array.isArray(models?.models) ? models.models : Array.isArray(models?.data) ? models.data : [];
    const ids = list.map((m) => m.name || m.id).filter(Boolean);
    return { ok: true, models: ids };
  }

  function buildRun({ task, startUrl, allowedOrigins, answerSchema, maxCostUsd = 0.04, maxSeconds = 300, maxLlmCalls = 20, idempotencyKey }) {
    if (typeof task !== 'string' || !task.trim() || task.length > 4000) throw new DrexError('invalid_request', 'Task must be 1 to 4000 characters.');
    const start = new URL(startUrl);
    if (!['http:', 'https:'].includes(start.protocol)) throw new DrexError('invalid_request', 'start_url must be http or https.');
    const origins = [...new Set([start.origin, ...(allowedOrigins || []).map((o) => new URL(o).origin)])];
    if (origins.length > 20) throw new DrexError('invalid_request', 'At most 20 allowed origins.');
    if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0.01 || maxCostUsd > 1) throw new DrexError('invalid_request', 'max cost must be 0.01 to 1 USD.');
    const body = {
      task,
      start_url: start.href,
      allowed_origins: origins,
      limits: { max_cost_usd: maxCostUsd, max_seconds: maxSeconds, max_llm_calls: maxLlmCalls },
      artifacts: { screenshots: false, har: false },
      risky_actions: 'deny',
    };
    if (answerSchema) body.answer_schema = answerSchema;
    if (idempotencyKey) body.idempotency_key = idempotencyKey;
    return body;
  }

  async function start(options) {
    const run = await request('POST', '/v1/browser/runs', buildRun(options));
    if (!run?.id || !String(run.id).startsWith('brun_')) throw new DrexError('unexpected', 'Drex did not return a run id.');
    return run;
  }

  const get = (id) => request('GET', `/v1/browser/runs/${encodeURIComponent(id)}`);

  async function cancel(id) {
    try {
      return await request('POST', `/v1/browser/runs/${encodeURIComponent(id)}/cancel`, {});
    } catch (error) {
      if (error.category === 'conflict') return { id, status: 'finished' };
      throw error;
    }
  }

  async function wait(id, { timeoutMs = 600_000, pollMs = 3_000, shouldCancel = () => false, onProgress = () => {} } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastStatus = null;
    let transientFailures = 0;
    while (true) {
      if (shouldCancel()) {
        await cancel(id);
        return { id, status: 'cancelled', cancelledLocally: true };
      }
      let run;
      try {
        run = await get(id);
        transientFailures = 0;
      } catch (error) {
        if (!error.retryable || ++transientFailures > 3) throw error;
        await sleep(pollMs);
        continue;
      }
      if (run.status !== lastStatus) {
        lastStatus = run.status;
        onProgress(run.status);
      }
      if (FINAL.has(run.status)) return run;
      if (Date.now() >= deadline) {
        await cancel(id);
        throw new DrexError('timeout', 'Drex run exceeded the local wait limit and was cancelled.');
      }
      await sleep(pollMs);
    }
  }

  return { health, buildRun, start, get, cancel, wait };
}

function matchesSchema(value, schema) {
  if (!schema) return true;
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    for (const name of schema.required || []) if (!(name in value)) return false;
    return Object.entries(schema.properties || {}).every(([k, s]) => !(k in value) || matchesSchema(value[k], s));
  }
  if (schema.type === 'array') return Array.isArray(value) && (!schema.items || value.every((v) => matchesSchema(v, schema.items)));
  if (schema.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (schema.type === 'integer') return Number.isInteger(value);
  if (schema.type === 'string') return typeof value === 'string';
  if (schema.type === 'boolean') return typeof value === 'boolean';
  return true;
}

// Independent checks on a Drex result: the provider's "succeeded" status alone is never accepted as proof.
async function fetchReadback(url, fetchImpl) {
  const page = await fetchImpl(url, { signal: AbortSignal.timeout(15_000), redirect: 'follow' });
  return { status: page.status, text: page.ok ? await page.text() : '' };
}

export async function verifyDrexRun(run, { allowedOrigins = [], answerSchema, expectText, fetchImpl = fetch, readback } = {}) {
  const checks = [];
  const add = (name, passed, detail) => checks.push({ name, passed, detail });
  if (run.status === 'partial') {
    const kind = run.outcome?.kind || 'unknown';
    const blocked = ['blocked_login', 'blocked_captcha', 'risky_action_denied'].includes(kind);
    add('provider-status', false, `partial (${kind})`);
    return { verification: blocked ? 'BLOCKED' : 'PARTIALLY_VERIFIED', checks };
  }
  if (run.status !== 'succeeded') {
    add('provider-status', false, run.status);
    return { verification: 'NOT_VERIFIED', checks };
  }
  add('provider-status', true, run.outcome?.kind || 'succeeded');

  const answerText = run.answer !== undefined && run.answer !== null ? JSON.stringify(run.answer) : run.answer_text || '';
  add('answer-present', Boolean(answerText.trim()), answerText ? 'answer returned' : 'empty answer');
  if (answerSchema) add('answer-schema', matchesSchema(run.answer, answerSchema), 'local schema check');

  const origins = new Set(allowedOrigins.map((o) => new URL(o).origin));
  let finalUrl = null;
  try {
    finalUrl = run.final_url ? new URL(run.final_url) : null;
  } catch {}
  add('final-url-allowed', Boolean(finalUrl && origins.has(finalUrl.origin)), finalUrl ? finalUrl.origin : 'missing final_url');

  if (expectText) {
    const needle = expectText.toLowerCase();
    add('answer-contains-expected', answerText.toLowerCase().includes(needle), 'expected text in answer');
    if (finalUrl && origins.has(finalUrl.origin)) {
      try {
        const page = readback ? await readback(finalUrl.href) : await fetchReadback(finalUrl.href, fetchImpl);
        add('independent-readback', page.text.toLowerCase().includes(needle), `HTTP ${page.status} read-back of final URL`);
      } catch {
        add('independent-readback', false, 'read-back request failed');
      }
    }
  }

  const failed = checks.filter((c) => !c.passed);
  if (!failed.length) return { verification: 'VERIFIED', checks };
  const essential = failed.some((c) => ['answer-present', 'answer-schema', 'final-url-allowed', 'answer-contains-expected'].includes(c.name));
  return { verification: essential ? 'NOT_VERIFIED' : 'PARTIALLY_VERIFIED', checks };
}

export function runCostUsd(run) {
  const cost = run?.usage?.cost_usd;
  return Number.isFinite(cost) ? cost : null;
}
