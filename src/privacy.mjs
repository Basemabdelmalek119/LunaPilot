export function redactSensitive(value) {
  return String(value)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret)\b(\s*[:=]\s*|\s+)[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[REDACTED]')
    .slice(0, 1000);
}

export function taskFingerprint(goal) {
  return createHash('sha256').update(String(goal)).digest('hex');
}

import { createHash } from 'node:crypto';
