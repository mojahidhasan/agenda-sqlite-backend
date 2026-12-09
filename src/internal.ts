export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Parse stored JSON text. SQL NULL and (without a context) malformed JSON
 * return `fallback`; with a context, malformed JSON throws naming the row.
 */
export function parseJson(value: string | null, context?: string, fallback: unknown = null): unknown {
  if (value === null) return fallback;
  try {
    return JSON.parse(value);
  } catch (error) {
    if (context) {
      throw new Error(`Invalid stored JSON in ${context}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    return fallback;
  }
}
