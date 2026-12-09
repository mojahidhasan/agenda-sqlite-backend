const MAX_TEXT_LENGTH = 10_000;
const MAX_META_DEPTH = 20;
const MAX_META_ITEMS = 100;
const MAX_META_CHARS = 10_000;

interface MetaBudget {
  remaining: number;
}
const SENSITIVE_KEY_PATTERN =
  /(?:[Pp]assword|PASSWORD|[Pp]asswd|PASSWD|[Pp]wd|PWD|[Ss]ecret|SECRET|[Tt]oken|TOKEN|[Aa]pi[_-]?[Kk]ey|API[_-]?KEY|APIKey|[Aa]uthorization|AUTHORIZATION|[Cc]redential|CREDENTIAL|[Aa]uth(?:[Ee]ntication|[_-]?(?:[Tt]oken|[Hh]eader))?|AUTH(?:ENTICATION|[_-]?(?:TOKEN|HEADER))?)(?:$|[A-Z0-9_-])/;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [/(\bauthorization\s*:\s*)(?:(?:basic|digest|token|bearer)\s+)?[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]'],
  [
    /((?<![A-Za-z0-9])(?:password|passwd|pwd|secret|token|api[_-]?key|authorization)\b"?\s*[:=]\s*(?:Bearer\s+)?)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
    '$1[REDACTED]',
  ],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+@/gi, '$1[REDACTED]@'],
];

export function redactSecrets(value: string): string {
  let result = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

export function sanitizeText(value: string | undefined, maxLength = MAX_TEXT_LENGTH): string | undefined {
  if (value === undefined) return undefined;
  const redacted = redactSecrets(value);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}

function spend(text: string, budget: MetaBudget): string {
  if (budget.remaining <= 0) return '';
  if (text.length <= budget.remaining) {
    budget.remaining -= text.length;
    return text;
  }
  const marker = '…';
  if (budget.remaining > marker.length) {
    const kept = text.slice(0, budget.remaining - marker.length);
    budget.remaining = 0;
    return kept + marker;
  }
  const kept = text.slice(0, budget.remaining);
  budget.remaining = 0;
  return kept;
}

export function redactMeta(value: unknown, depth = 0, budget: MetaBudget = { remaining: MAX_META_CHARS }): unknown {
  // A marker would itself exceed the budget once the cap is spent.
  if (depth > MAX_META_DEPTH || budget.remaining <= 0) return '';
  if (typeof value === 'bigint') return spend(value.toString(), budget);
  if (typeof value === 'string') return spend(sanitizeText(value) ?? '', budget);
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_META_ITEMS).map((item) => redactMeta(item, depth + 1, budget));
    if (value.length > MAX_META_ITEMS && budget.remaining >= 11) {
      items.push('[Truncated]');
      budget.remaining -= 11;
    }
    return items;
  }
  if (value === null || typeof value !== 'object') {
    budget.remaining -= Math.min(budget.remaining, String(value).length);
    return value;
  }
  if (value instanceof Date) return spend(value.toISOString(), budget);

  const entries = Object.entries(value);
  const result: Record<string, unknown> = {};
  for (const [key, item] of entries.slice(0, MAX_META_ITEMS)) {
    result[key] = SENSITIVE_KEY_PATTERN.test(key) ? spend('[REDACTED]', budget) : redactMeta(item, depth + 1, budget);
  }
  if (entries.length > MAX_META_ITEMS && budget.remaining >= 4) {
    result.__truncated__ = true;
    budget.remaining -= 4;
  }
  return result;
}
