// What Pharn Node Diagnostics says about itself in the requests it sends (`src/otel`, `src/pharn`).

/** The name Pharn Node Diagnostics gives itself. A valid HTTP product token, unlike the npm name. */
export const SDK_NAME = 'pharn-node-diagnostics';

/**
 * This package's version. `scripts/build.mjs` writes the one in `package.json` over this placeholder
 * in `dist/`, so nothing is read at run time (a bundled copy has no `package.json` to read) and a
 * release edits only `package.json`. Run from source, it stays `0.0.0`.
 */
export const SDK_VERSION: string = '0.0.0';

/** The `user-agent` of the OTLP and pharn.dev requests: these two versions and nothing else. */
export const USER_AGENT = `${SDK_NAME}/${SDK_VERSION} node/${process.versions.node}`;
