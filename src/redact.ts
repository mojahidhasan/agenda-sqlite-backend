const MAX_TEXT_LENGTH = 10_000;
const MAX_META_DEPTH = 20;
const MAX_META_ITEMS = 100;
const MAX_META_CHARS = 10_000;

interface MetaBudget {
  remaining: number;
}
const SENSITIVE_KEY_PATTERN =
  /(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|credential|auth(?:entication|[_-]?(?:token|header|key|code)|$))(?:s?(?:$|[_-]|\d))/;

// All-caps concatenations have no separator before the next word (SECRETKEY, PWDHASH),
// so the next letter is the boundary. Written in lowercase space: [a-z] is an uppercase
// continuation, and the pattern only runs on keys that are entirely uppercase.
const SENSITIVE_UPPERCASE_KEY_PATTERN =
  /(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|credential|auth(?:entication|[_-]?(?:token|header|key|code)|$))(?:s?(?:$|[_-]|\d|[a-z]))/;

function isSensitiveKey(key: string): boolean {
  // A camelCase boundary is a separator too, so tokenValue matches like token_value.
  const lower = key.toLowerCase();
  const camelSplit = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  if (SENSITIVE_KEY_PATTERN.test(lower) || SENSITIVE_KEY_PATTERN.test(camelSplit)) return true;
  return key === key.toUpperCase() && SENSITIVE_UPPERCASE_KEY_PATTERN.test(lower);
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/(\bBearer\s+)[A-Za-z0-9._~+/=%-]+/gi, '$1[REDACTED]'],
  [/(\bauthorization\s*:\s*)(?:(?:basic|digest|token|bearer)\s+)?[A-Za-z0-9._~+/=%-]+/gi, '$1[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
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
  if (maxLength <= 0) return '';
  const redacted = redactSecrets(value);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength - 1)}…` : redacted;
}

function head<T>(items: Iterable<T>, limit: number): T[] {
  const result: T[] = [];
  const iterator = items[Symbol.iterator]();
  while (result.length < limit) {
    const next = iterator.next();
    if (next.done) break;
    result.push(next.value);
  }
  iterator.return?.();
  return result;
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

// Charge structural overhead (containers, keys) against the budget so that
// shared-reference graphs of empty containers cannot expand unboundedly.
function charge(amount: number, budget: MetaBudget): void {
  budget.remaining = Math.max(0, budget.remaining - amount);
}

export function redactMeta(value: unknown, depth = 0, budget: MetaBudget = { remaining: MAX_META_CHARS }): unknown {
  // A marker would itself exceed the budget once the cap is spent.
  if (depth > MAX_META_DEPTH || budget.remaining <= 0) return '';
  if (typeof value === 'bigint') return spend(value.toString(), budget);
  if (typeof value === 'string') return spend(sanitizeText(value) ?? '', budget);
  if (Array.isArray(value)) {
    charge(2, budget);
    const items = value.slice(0, MAX_META_ITEMS).map((item) => {
      charge(1, budget);
      return redactMeta(item, depth + 1, budget);
    });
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
  if (value instanceof Error) return redactMeta({ name: value.name, message: value.message }, depth, budget);
  if (value instanceof Map) {
    charge(2, budget);
    const entries = head(value.entries(), MAX_META_ITEMS + 1);
    const result: unknown[] = entries.slice(0, MAX_META_ITEMS).map(([key, item]) => {
      charge(2, budget);
      return [
        redactMeta(key, depth + 1, budget),
        typeof key === 'string' && isSensitiveKey(key)
          ? spend('[REDACTED]', budget)
          : redactMeta(item, depth + 1, budget),
      ];
    });
    if (entries.length > MAX_META_ITEMS && budget.remaining >= 11) {
      result.push('[Truncated]');
      budget.remaining -= 11;
    }
    return result;
  }
  if (value instanceof Set) return redactMeta(head(value, MAX_META_ITEMS + 1), depth, budget);

  charge(2, budget);
  const result: Record<string, unknown> = {};
  let processed = 0;
  let truncated = false;
  for (const key in value as Record<string, unknown>) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    processed++;
    if (processed > MAX_META_ITEMS) {
      truncated = true;
      break;
    }
    charge(key.length + 3, budget);
    const redactedValue = isSensitiveKey(key)
      ? spend('[REDACTED]', budget)
      : redactMeta((value as Record<string, unknown>)[key], depth + 1, budget);
    if (key === '__proto__') {
      Object.defineProperty(result, key, {
        value: redactedValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      result[key] = redactedValue;
    }
  }
  if (truncated && budget.remaining >= 4) {
    result.__truncated__ = true;
    budget.remaining -= 4;
  }
  return result;
}
