import { describe, expect, it } from 'vitest';
import { isPharnHost } from './pharn-host.js';

describe('isPharnHost', () => {
  it.each([
    ['https://pharn.dev/x', true],
    ['https://eu.pharn.dev/', true],
    ['https://a.b.pharn.dev:8443/', true],
    ['https://PHARN.dev./', true],
    ['https://notpharn.dev/', false],
    ['https://pharn.dev.example.com/', false],
    ['http://127.0.0.1:4318/', false],
  ])('%s is %s', (url, expected) => {
    expect(isPharnHost(new URL(url).hostname)).toBe(expected);
  });
});
