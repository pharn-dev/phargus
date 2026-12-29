---
name: Bug report
about: Pharn Node Diagnostics behaves incorrectly, crashes, or slows down the monitored process
title: '[bug] '
labels: bug
assignees: ''
---

## What happened

A clear description of the bug.

## Which part of Pharn Node Diagnostics

- **Module**: <!-- agent | collector | analyzer | dashboard | plugin-runner | examples -->
- **Pharn Node Diagnostics version** (`npm ls pharn-node-diagnostics`, or the commit SHA if built from source):
- **How it is loaded**: <!-- require('pharn-node-diagnostics/agent') | import 'pharn-node-diagnostics/agent' | node --require pharn-node-diagnostics/agent -->

## Steps to reproduce

1.
2.
3.

A minimal reproduction (a small script or repo) helps most.

## Expected behavior

What you expected to happen.

## Actual behavior

What actually happened. Paste relevant output, and **redact tokens, URLs with credentials, and any
other sensitive data** — Pharn Node Diagnostics output can contain request paths, headers and heap contents.

## Overhead report (only if the bug is "Pharn Node Diagnostics slows my app down")

- Measured with agent on vs. off? <!-- how: autocannon, k6, production metrics, ... -->
- Throughput / latency difference:
- Workload (requests/s, payload size, async depth):

## Environment

- Node.js version (`node --version`):
- OS and architecture:
- Run mode: <!-- bare process | container | Worker Threads | cluster -->
- Node flags in use: <!-- e.g. --trace-gc, --permission -->
- Module system: <!-- ESM | CJS -->

## Additional context

Anything else that helps — your `pharn-node-diagnostics.config.*`, relevant env vars (values redacted), or logs.
