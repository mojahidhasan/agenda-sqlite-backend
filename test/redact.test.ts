import { describe, expect, it } from 'vitest';
import { redactMeta, sanitizeText } from '../src/redact.js';

describe('redactMeta', () => {
  it('converts BigInt values to strings', () => {
    expect(redactMeta({ count: 9007199254740993n })).toEqual({ count: '9007199254740993' });
  });

  it('keeps one character budget across all metadata fields', () => {
    const result = redactMeta({ first: 'x'.repeat(6000), second: 'y'.repeat(6000) }) as Record<string, unknown>;

    // Keys and container structure charge the budget too (19 chars here),
    // so leaf characters total 10000 minus that overhead.
    expect(result.first).toHaveLength(6000);
    expect(result.second).toHaveLength(3981);
    expect((result.first as string).length + (result.second as string).length).toBe(9981);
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

  it('redacts auth compounds and all-caps concatenations', () => {
    expect(redactMeta({ AUTH_KEY: 'a', authKey: 'b', authCode: 'c', SECRETKEY: 'd', PWDHASH: 'e' })).toEqual({
      AUTH_KEY: '[REDACTED]',
      authKey: '[REDACTED]',
      authCode: '[REDACTED]',
      SECRETKEY: '[REDACTED]',
      PWDHASH: '[REDACTED]',
    });
  });

  it('keeps harmless words around sensitive stems visible', () => {
    expect(redactMeta({ author: 'a', authors: 'b', authentic: 'c', secretary: 'd', authOrigin: 'e' })).toEqual({
      author: 'a',
      authors: 'b',
      authentic: 'c',
      secretary: 'd',
      authOrigin: 'e',
    });
  });

  it('redacts every casing of a sensitive key', () => {
    expect(redactMeta({ Token: 'a', TOKEN: 'b', tOkEn: 'c', author: 'keep' })).toEqual({
      Token: '[REDACTED]',
      TOKEN: '[REDACTED]',
      tOkEn: '[REDACTED]',
      author: 'keep',
    });
  });

  it('keeps Map, Set and Error metadata', () => {
    const result = redactMeta({
      map: new Map([['k', 'v']]),
      set: new Set([1]),
      err: new Error('boom token=abc'),
    }) as Record<string, unknown>;
    expect(result.map).toEqual([['k', 'v']]);
    expect(result.set).toEqual([1]);
    expect(result.err).toEqual({ name: 'Error', message: 'boom token=[REDACTED]' });
  });

  it('keeps harmless words that start with a sensitive stem', () => {
    expect(
      redactMeta({ authors: 'keep', auth0: 'keep', auth0Domain: 'keep', authentic: 'keep', secretary: 'keep' })
    ).toEqual({ authors: 'keep', auth0: 'keep', auth0Domain: 'keep', authentic: 'keep', secretary: 'keep' });
    expect(redactMeta({ Auth: 'x' })).toEqual({ Auth: '[REDACTED]' });
  });

  it('redacts values under sensitive Map keys', () => {
    expect(
      redactMeta(
        new Map([
          ['password', 'hunter2'],
          ['safe', 'visible'],
        ])
      )
    ).toEqual([
      ['password', '[REDACTED]'],
      ['safe', 'visible'],
    ]);
  });

  it('pulls Map and Set metadata lazily', () => {
    class CountingMap<K, V> extends Map<K, V> {
      pulled = 0;
      *entries(): IterableIterator<[K, V]> {
        for (const entry of super.entries()) {
          this.pulled++;
          yield entry;
        }
      }
    }
    class CountingSet<T> extends Set<T> {
      pulled = 0;
      *[Symbol.iterator](): IterableIterator<T> {
        for (const item of super[Symbol.iterator]()) {
          this.pulled++;
          yield item;
        }
      }
    }
    const map = new CountingMap<string, number>(Array.from({ length: 1000 }, (_, index) => [`k${index}`, index]));
    const set = new CountingSet<number>(Array.from({ length: 1000 }, (_, index) => index));

    redactMeta({ map, set });

    expect(map.pulled).toBeLessThanOrEqual(101);
    expect(set.pulled).toBeLessThanOrEqual(101);
  });

  it('bounds shared-reference DAG metadata by the budget', () => {
    let shared: unknown = {};
    for (let i = 0; i < 20; i++) shared = { a: shared, b: shared };

    const start = Date.now();
    const result = redactMeta(shared);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(500);
    expect(JSON.stringify(result).length).toBeLessThan(20000);
  });

  it('pulls plain-object metadata lazily', () => {
    let pulls = 0;
    const value: Record<string, unknown> = {};
    for (let i = 0; i < 5000; i++) {
      Object.defineProperty(value, `k${i}`, {
        enumerable: true,
        get() {
          pulls++;
          return i;
        },
      });
    }

    const result = redactMeta(value) as Record<string, unknown>;

    expect(pulls).toBeLessThanOrEqual(101);
    expect(Object.keys(result)).toHaveLength(101);
    expect(result.__truncated__).toBe(true);
  });

  it('keeps __proto__ keys as own properties without polluting prototypes', () => {
    const meta = JSON.parse('{"__proto__":{"polluted":1,"password":"hunter2"},"ok":2}') as unknown;
    const result = redactMeta(meta);
    const json = JSON.stringify(result);
    const parsed = JSON.parse(json) as Record<string, unknown>;

    expect(Object.prototype.hasOwnProperty.call(result, '__proto__')).toBe(true);
    expect(json).toContain('"__proto__"');
    expect(parsed.ok).toBe(2);
    expect(parsed['__proto__']).toEqual({ polluted: 1, password: '[REDACTED]' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('redacts plural sensitive keys', () => {
    expect(redactMeta({ TOKENS: 'a', SECRETS: 'b', CREDENTIALS: 'c', PASSWORDS: 'd', API_KEYS: 'e' })).toEqual({
      TOKENS: '[REDACTED]',
      SECRETS: '[REDACTED]',
      CREDENTIALS: '[REDACTED]',
      PASSWORDS: '[REDACTED]',
      API_KEYS: '[REDACTED]',
    });
  });

  it('redacts secrets in compound key names', () => {
    expect(sanitizeText('DB_PASSWORD=hunter2 db_password=abc')).toBe('DB_PASSWORD=[REDACTED] db_password=[REDACTED]');
    expect(sanitizeText('mytoken=keep')).toBe('mytoken=keep');
  });

  it('redacts secrets in JSON-shaped text', () => {
    expect(sanitizeText('{"password":"hunter2","apiKey":"xyz"}')).toBe('{"password":[REDACTED],"apiKey":[REDACTED]}');
  });

  it('redacts a standalone JWT after token', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.signaturepart123';
    expect(sanitizeText(`auth failed token ${jwt}`)).toBe('auth failed token [REDACTED]');
  });

  it('keeps ordinary eyJ words that are not a full JWT shape', () => {
    expect(sanitizeText('eyJhbGci is just a word')).toBe('eyJhbGci is just a word');
    expect(sanitizeText('eyJ.only.two')).toBe('eyJ.only.two');
  });

  it('redacts an AWS-style access key in a sentence', () => {
    expect(sanitizeText('the key AKIAIOSFODNN7EXAMPLE leaked')).toBe('the key [REDACTED] leaked');
  });

  it('fully redacts a Bearer token containing %', () => {
    const result = sanitizeText('Bearer abc%def%ghi123');

    expect(result).toBe('Bearer [REDACTED]');
    expect(result).not.toContain('def');
    expect(result).not.toContain('ghi123');
    expect(sanitizeText('Authorization: abc%def%ghi123')).toBe('Authorization: [REDACTED]');
  });

  it('never exceeds the text cap', () => {
    expect(sanitizeText('x'.repeat(20000))!.length).toBe(10000);
    expect(sanitizeText('x', 0)).toBe('');
    expect(sanitizeText('xx', 1)).toHaveLength(1);
  });
});
