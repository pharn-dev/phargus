import { describe, expect, it } from 'vitest';
import { isHttpsOrLoopback } from './https-or-loopback.js';

describe('isHttpsOrLoopback', () => {
  it.each([
    ['https://intake.example/api', true],
    ['https://127.0.0.1:8443/', true],
    ['http://localhost:4318/', true],
    ['http://127.0.0.1:4318/', true],
    ['http://[::1]:4318/', true],
    ['http://intake.example/', false],
    ['http://localhost.example/', false],
    ['http://127.0.0.1.example/', false],
    ['http://0.0.0.0:4318/', false],
    ['ftp://localhost/', false],
  ])('%s is %s', (url, expected) => {
    expect(isHttpsOrLoopback(new URL(url))).toBe(expected);
  });
});
