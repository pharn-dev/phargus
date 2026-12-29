import { describe, expect, it } from 'vitest';
import { parseServeArgs, UsageError } from './args.js';

describe('pharn-node-diagnostics serve: token length', () => {
  it('rejects a short --token off loopback as a usage error without echoing the value', () => {
    let caught: unknown;
    try {
      parseServeArgs(['serve', '--host', '0.0.0.0', '--token', 'secret-short'], {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect((caught as UsageError).exitCode).toBe(2);
    expect((caught as Error).message).toContain('--token');
    expect((caught as Error).message).toContain('16 characters');
    expect((caught as Error).message).not.toContain('secret-short');
  });

  it('rejects a short PHARN_NODE_DIAGNOSTICS_TOKEN off loopback and names PHARN_NODE_DIAGNOSTICS_TOKEN, not --token', () => {
    let caught: unknown;
    try {
      parseServeArgs(['serve', '--host', '0.0.0.0'], {
        PHARN_NODE_DIAGNOSTICS_TOKEN: 'secret-short',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect((caught as UsageError).exitCode).toBe(2);
    expect((caught as Error).message).toContain('PHARN_NODE_DIAGNOSTICS_TOKEN');
    expect((caught as Error).message).not.toContain('--token');
    expect((caught as Error).message).toContain('16 characters');
    expect((caught as Error).message).not.toContain('secret-short');
  });

  it('rejects a short token with a non-loopback --allowed-host on a loopback bind', () => {
    let caught: unknown;
    try {
      parseServeArgs(['serve', '--allowed-host', 'dash.internal'], {
        PHARN_NODE_DIAGNOSTICS_TOKEN: 'secret-short',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect((caught as UsageError).exitCode).toBe(2);
    expect((caught as Error).message).toContain('PHARN_NODE_DIAGNOSTICS_TOKEN');
    expect((caught as Error).message).toContain('16 characters');
    expect((caught as Error).message).not.toContain('secret-short');
    expect(() =>
      parseServeArgs(['serve', '--allowed-host', 'dash.internal', '--token', 'a'.repeat(16)], {}),
    ).not.toThrow();
    expect(() =>
      parseServeArgs(['serve', '--allowed-host', 'localhost:8080', '--token', 'a'], {}),
    ).not.toThrow();
  });

  it('accepts a 16-character off-loopback token and a one-character loopback token', () => {
    expect(() =>
      parseServeArgs(['serve', '--host', '0.0.0.0', '--token', 'a'.repeat(16)], {}),
    ).not.toThrow();
    expect(() =>
      parseServeArgs(['serve', '--host', '127.0.0.1', '--token', 'a'], {}),
    ).not.toThrow();
  });
});
