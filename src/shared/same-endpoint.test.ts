import { describe, expect, it } from 'vitest';
import { isSameEndpoint } from './same-endpoint.js';

describe('isSameEndpoint', () => {
  it.each([
    ['https://a.example/x', 'https://a.example/x/', true],
    ['https://a.example/x', 'https://A.example:443/x?y=1#z', true],
    ['https://a.example/x', 'https://a.example/y', false],
    ['https://a.example/x', 'https://b.example/x', false],
    ['http://127.0.0.1:1/x', 'http://127.0.0.1:2/x', false],
  ])('%s and %s: %s', (a, b, expected) => {
    expect(isSameEndpoint(new URL(a), new URL(b))).toBe(expected);
    expect(isSameEndpoint(new URL(b), new URL(a))).toBe(expected);
  });
});
