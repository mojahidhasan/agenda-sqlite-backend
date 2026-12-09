import { describe, expect, it } from 'vitest';
import { redactMeta, sanitizeText } from '../src/redact.js';

describe('redactMeta', () => {
  it('converts BigInt values to strings', () => {
    expect(redactMeta({ count: 9007199254740993n })).toEqual({ count: '9007199254740993' });
  });

  it('keeps one character budget across all metadata fields', () => {
    const result = redactMeta({ first: 'x'.repeat(6000), second: 'y'.repeat(6000) }) as Record<string, unknown>;

    expect(result.first).toHaveLength(6000);
    expect(result.second).toHaveLength(4000);
    expect((result.first as string).length + (result.second as string).length).toBe(10000);
  });

  it('never spends the budget on truncation markers after a long field', () => {
    const result = redactMeta({ a: 'x'.repeat(6000), b: 'y'.repeat(6000), c: 'z', d: 'w' }) as Record<string, unknown>;
    const chars = Object.values(result).reduce((total: number, value: unknown) => total + String(value).length, 0);

    expect(chars).toBeLessThanOrEqual(10001);
  });

  it('keeps harmless keys containing auth visible', () => {
    expect(redactMeta({ author: 'alice', authorId: 'a1' })).toEqual({ author: 'alice', authorId: 'a1' });
    expect(redactMeta({ authToken: 'secret', authorizationHeader: 'Bearer abc' })).toEqual({
      authToken: '[REDACTED]',
      authorizationHeader: '[REDACTED]',
    });
  });

  it('caps a very large BigInt and non-string leaves', () => {
    const valueChars = (value: unknown): number => {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
        return String(value).length;
      if (Array.isArray(value)) return value.reduce((total: number, item: unknown) => total + valueChars(item), 0);
      if (value && typeof value === 'object')
        return Object.values(value).reduce((total: number, item: unknown) => total + valueChars(item), 0);
      return 0;
    };
    const result = redactMeta({
      big: 10n ** 50000n,
      dates: Array.from({ length: 100 }, () => new Date('2026-01-01T00:00:00.000Z')),
      password: 'hunter2',
      nums: Array.from({ length: 100 }, () => 123456789012345),
    });

    expect(valueChars(result)).toBeLessThanOrEqual(10001);
  });

  it('redacts uppercase sensitive keys', () => {
    expect(redactMeta({ TOKEN: 'abc', PASSWORD: 'pw', API_KEY: 'k', TOKEN_VALUE: 'v' })).toEqual({
      TOKEN: '[REDACTED]',
      PASSWORD: '[REDACTED]',
      API_KEY: '[REDACTED]',
      TOKEN_VALUE: '[REDACTED]',
    });
  });

  it('redacts the APIKey capitalization variant', () => {
    expect(redactMeta({ APIKey: 'x', apiKey: 'y', ApiKey: 'z' })).toEqual({
      APIKey: '[REDACTED]',
      apiKey: '[REDACTED]',
      ApiKey: '[REDACTED]',
    });
  });

  it('redacts secrets in compound key names', () => {
    expect(sanitizeText('DB_PASSWORD=hunter2 db_password=abc')).toBe('DB_PASSWORD=[REDACTED] db_password=[REDACTED]');
    expect(sanitizeText('mytoken=keep')).toBe('mytoken=keep');
  });

  it('redacts secrets in JSON-shaped text', () => {
    expect(sanitizeText('{"password":"hunter2","apiKey":"xyz"}')).toBe('{"password":[REDACTED],"apiKey":[REDACTED]}');
  });
});
