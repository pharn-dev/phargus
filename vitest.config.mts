import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'bench/**/*.test.mjs'],
    // Builds dist/ once per run when it is older than src/, package.json or scripts/build.mjs
    // (integration tests spawn the build).
    globalSetup: ['test/global-setup.ts'],
    // Empty counts as unset: the developer's shell must not decide how the OTLP tests send bodies,
    // nor the machine's own OpenTelemetry variables reach a test or a process it spawns, or make a
    // spawned `pharn-node-diagnostics serve` export.
    env: {
      OTEL_EXPORTER_OTLP_COMPRESSION: '',
      OTEL_EXPORTER_OTLP_ENDPOINT: '',
      OTEL_EXPORTER_OTLP_HEADERS: '',
      OTEL_SERVICE_NAME: '',
      OTEL_RESOURCE_ATTRIBUTES: '',
    },
  },
});
