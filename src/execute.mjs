import { authorizeBudget } from './router.mjs';
import { createDrexAdapter, DrexError, runCostUsd, verifyDrexRun } from './drex.mjs';
import { readPage } from './playwright.mjs';

const MAX_DREX_ATTEMPTS = 2;

export function isPublicHost(url) {
  const { hostname } = new URL(url);
  if (/^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(hostname)) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':') || hostname.startsWith('[')) return false;
  return hostname.includes('.');
}

function stopIfCancelled(store, id) {
  return store.getTask(id).status === 'CANCELLED';
}

async function checkWithPlaywright(store, id, { startUrl, expectText, reader }) {
  store.addAttempt(id);
  store.addEvent(id, 'EXECUTING', 'Deterministic Playwright read of the start page.');
  const page = await reader(startUrl);
  const found = page.text.toLowerCase().includes(expectText.toLowerCase());
  const sameOrigin = new URL(page.finalUrl).origin === new URL(startUrl).origin;
  const httpOk = page.status !== null && page.status < 400;
  return {
    verified: found && sameOrigin && httpOk,
    checks: [{ name: 'dom-contains-expected', passed: found }, { name: 'same-origin', passed: sameOrigin }, { name: 'http-status', passed: httpOk, detail: page.status }],
  };
}

function recordPlaywright(store, id, check) {
  const verification = check.verified ? 'VERIFIED' : 'NOT_VERIFIED';
  const task = store.recordResult(id, {
    verification,
    summary: check.verified ? 'Expected text confirmed in rendered DOM.' : 'Expected text not found in rendered DOM.',
    evidenceKinds: check.checks.filter((c) => c.passed).map((c) => c.name),
    knownCostUsd: 0,
  });
  return { task, engine: 'playwright', verification, checks: check.checks };
}

async function runPlaywright(store, id, options) {
  const check = await checkWithPlaywright(store, id, options);
  if (stopIfCancelled(store, id)) return { task: store.getTask(id), engine: 'playwright', verification: null };
  return recordPlaywright(store, id, check);
}

/**
 * Runs a read-only web task: Drex (cost-capped) for public sites, Playwright for private/local hosts
 * or as the recovery engine when Drex is unavailable. Never claims success without independent checks.
 */
export async function runWebTask(store, {
  goal, startUrl, allowedOrigins = [], expectText, answerSchema,
  sensitivity = 'personal', budgetUsd = 0.04, maxSeconds = 180, engine = 'auto', preferDeterministic = true,
  drexKey = null, fetchImpl = fetch, reader = readPage, readback, sleep, pollMs = 3_000, onProgress = () => {},
}) {
  const task = store.createTask({ goal, sensitivity });
  const id = task.id;
  const log = (stage, message) => {
    store.addEvent(id, stage, message);
    onProgress(stage, message);
  };
  store.transition(id, 'PLANNING', { message: expectText ? 'Acceptance: expected text must be independently confirmed.' : 'Acceptance: non-empty answer from an allowed origin.' });
  store.transition(id, 'ROUTING', { message: 'Selecting the lowest-cost capable engine.' });

  if (!['auto', 'drex', 'playwright'].includes(engine)) throw new TypeError('engine must be auto, drex, or playwright');
  const publicTarget = isPublicHost(startUrl);
  const drexAllowed = engine !== 'playwright' && publicTarget && sensitivity !== 'confidential' && Boolean(drexKey);
  const canPlaywright = engine !== 'drex' && Boolean(expectText);
  let playwrightTried = false;

  if (!drexAllowed) {
    const reason = !publicTarget ? 'Target is not a public host; Drex cannot browse it.'
      : sensitivity === 'confidential' ? 'Confidential task; external providers are disabled.'
        : 'Drex is not configured.';
    if (!canPlaywright) {
      store.transition(id, 'BLOCKED', { message: `${reason} Provide --expect for a deterministic local read.` });
      return { task: store.getTask(id), engine: null, verification: 'BLOCKED' };
    }
    store.transition(id, 'EXECUTING', { engine: 'playwright', message: `${reason} Routed to Playwright.` });
    return runPlaywright(store, id, { startUrl, expectText, reader });
  }

  if (canPlaywright && engine === 'auto' && preferDeterministic) {
    // Cheapest capable engine first: a free deterministic check can settle the task without any model call.
    store.transition(id, 'EXECUTING', { engine: 'playwright', message: 'Trying free deterministic check before Drex.' });
    const check = await checkWithPlaywright(store, id, { startUrl, expectText, reader });
    playwrightTried = true;
    if (stopIfCancelled(store, id)) return { task: store.getTask(id), engine: 'playwright', verification: null };
    if (check.verified) return recordPlaywright(store, id, check);
    store.transition(id, 'RECOVERING', { message: 'Expected text not on the start page; escalating to Drex for navigation.' });
    store.transition(id, 'ROUTING', { message: 'Escalating to Drex.' });
  }

  const maxCostUsd = Math.min(budgetUsd, 1);
  const budget = authorizeBudget({ budgetUsd, spentKnownUsd: 0, nextCostUsd: maxCostUsd, costKnown: true });
  if (!budget.allowed || maxCostUsd < 0.01) {
    store.transition(id, 'BUDGET_EXHAUSTED', { message: budget.allowed ? 'Budget is below the Drex minimum of $0.01.' : budget.reason });
    return { task: store.getTask(id), engine: null, verification: 'NOT_VERIFIED' };
  }

  const drex = createDrexAdapter({ key: drexKey, fetchImpl, ...(sleep ? { sleep } : {}) });
  const origins = [...new Set([new URL(startUrl).origin, ...allowedOrigins.map((o) => new URL(o).origin)])];
  const idempotencyKey = `lunapilot-${id}`;
  store.transition(id, 'EXECUTING', { engine: 'drex', message: `Drex browser run, capped at $${maxCostUsd.toFixed(2)}, risky actions denied.` });

  let lastError = null;
  for (let attempt = 1; attempt <= MAX_DREX_ATTEMPTS; attempt += 1) {
    if (stopIfCancelled(store, id)) return { task: store.getTask(id), engine: 'drex', verification: null };
    store.addAttempt(id);
    try {
      const started = await drex.start({ task: goal, startUrl, allowedOrigins: origins, answerSchema, maxCostUsd, maxSeconds, idempotencyKey });
      store.setExternalRef(id, started.id);
      log('EXECUTING', `Drex run ${started.id} queued.`);
      const run = await drex.wait(started.id, {
        timeoutMs: (maxSeconds + 120) * 1000,
        pollMs,
        shouldCancel: () => stopIfCancelled(store, id),
        onProgress: (status) => log('EXECUTING', `Drex run status: ${status}.`),
      });
      if (run.cancelledLocally || stopIfCancelled(store, id)) {
        return { task: store.getTask(id), engine: 'drex', verification: null, runId: started.id };
      }
      const cost = runCostUsd(run);
      const { verification, checks } = await verifyDrexRun(run, { allowedOrigins: origins, answerSchema, expectText, fetchImpl, readback: readback ?? (reader === readPage ? readPage : undefined) });
      log('VERIFYING', `Independent checks: ${checks.map((c) => `${c.name}=${c.passed ? 'pass' : 'fail'}`).join(', ')}.`);

      if (verification === 'NOT_VERIFIED' && run.status === 'succeeded' && canPlaywright && !playwrightTried) {
        // Provider claimed success but evidence disagrees: re-check deterministically instead of re-running Drex.
        store.transition(id, 'RECOVERING', { message: 'Drex reported success but verification failed; switching to Playwright read-back.' });
        store.transition(id, 'EXECUTING', { engine: 'playwright', message: 'Recovery engine: Playwright.' });
        const result = await runPlaywright(store, id, { startUrl, expectText, reader });
        return { ...result, drexCostUsd: cost, runId: started.id, drexChecks: checks };
      }
      const final = store.recordResult(id, {
        verification,
        summary: `Drex ${run.status}${run.outcome?.kind ? ` (${run.outcome.kind})` : ''}; ${verification}.`,
        evidenceKinds: checks.filter((c) => c.passed).map((c) => c.name),
        knownCostUsd: cost,
      });
      return { task: final, engine: 'drex', verification, checks, runId: started.id, answer: run.answer ?? run.answer_text ?? null, costUsd: cost };
    } catch (error) {
      if (!(error instanceof DrexError)) throw error;
      lastError = error;
      log('EXECUTING', `Drex error: ${error.category}${error.code ? ` (${error.code})` : ''}.`);
      if (error.retryable && attempt < MAX_DREX_ATTEMPTS) {
        store.transition(id, 'RECOVERING', { message: 'Transient Drex failure; retrying with the same idempotency key (no duplicate run).' });
        store.transition(id, 'EXECUTING', { message: 'Retrying Drex.' });
        continue;
      }
      break;
    }
  }

  if (lastError.category === 'budget') {
    store.fail(id, 'BUDGET_EXHAUSTED', 'budget', lastError.message);
    return { task: store.getTask(id), engine: 'drex', verification: 'NOT_VERIFIED', error: lastError.category };
  }
  if (canPlaywright && !playwrightTried) {
    store.transition(id, 'RECOVERING', { message: `Drex unavailable (${lastError.category}); switching engine.` });
    store.transition(id, 'EXECUTING', { engine: 'playwright', message: 'Recovery engine: Playwright.' });
    const result = await runPlaywright(store, id, { startUrl, expectText, reader });
    return { ...result, recoveredFrom: lastError.category };
  }
  store.fail(id, lastError.category === 'auth' || lastError.category === 'policy' ? 'BLOCKED' : 'FAILED', lastError.category, lastError.message);
  return { task: store.getTask(id), engine: 'drex', verification: 'NOT_VERIFIED', error: lastError.category };
}
