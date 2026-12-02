const engines = [
  ['approved-api', 'approvedApi', 'A permitted connector can complete the task without an agent.'],
  ['deterministic-cli', 'deterministicCli', 'A verified local command or reusable workflow is available.'],
  ['playwright', 'playwrightWorkflow', 'A verified browser workflow is available.'],
  ['drex', 'drexCostBounded', 'Drex is configured and its task cost is bounded.'],
  ['codex-session', 'codexSession', 'Use the current Codex session; do not launch another Codex agent.'],
  ['codex-cli', 'codexCliCostBounded', 'A separate Codex CLI run is permitted and budgeted.'],
  ['claude-cli', 'claudeCliCostBounded', 'A Claude CLI run is permitted and budgeted.'],
];

export function routeTask({ sensitivity = 'personal', capabilities = {} } = {}) {
  if (!['public', 'personal', 'confidential'].includes(sensitivity)) {
    throw new TypeError('sensitivity must be public, personal, or confidential');
  }

  const allowed = sensitivity !== 'confidential';
  for (const [engine, capability, reason] of engines) {
    if (capabilities[capability] && (allowed || engine === 'codex-session')) {
      return {
        engine,
        reason,
        costClass: ['approved-api', 'deterministic-cli', 'playwright'].includes(engine)
          ? 'known-zero'
          : 'unknown',
      };
    }
  }

  return {
    engine: null,
    reason: sensitivity === 'confidential'
      ? 'No approved local executor is available for confidential data.'
      : 'No available executor meets the task and budget policy.',
    costClass: 'none',
  };
}

export function authorizeBudget({ budgetUsd, spentKnownUsd, nextCostUsd, costKnown }) {
  for (const amount of [budgetUsd, spentKnownUsd]) {
    if (!Number.isFinite(amount) || amount < 0) {
      throw new TypeError('Budget values must be finite non-negative numbers');
    }
  }
  if (!costKnown || !Number.isFinite(nextCostUsd) || nextCostUsd < 0) {
    return { allowed: false, reason: 'Execution cost is unknown; refusing another external call.' };
  }
  if (spentKnownUsd + nextCostUsd > budgetUsd + Number.EPSILON) {
    return { allowed: false, reason: 'The configured external-model budget would be exceeded.' };
  }
  return { allowed: true, reason: 'The execution fits within the configured budget.' };
}
