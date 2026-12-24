import eslint from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '.claude/**',
      '.agents/**',
      '.pharn/**',
      'node_modules/**',
      '**/node_modules/**',
      '**/.next/**',
      '**/next-env.d.ts',
      '**/dist/**',
      'coverage/**',
      'runs/**',
      'package-lock.json',
      '*.tsbuildinfo',
      '.tsbuildinfo',
      // A Next.js server chunk and its map as Turbopack writes them (CORE-550): build output, not source.
      'src/analyzer/fixtures/next-server/**',
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    files: ['**/*.{js,mjs,ts,mts,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: globals.node,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: globals.node,
    },
    rules: {
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // The agent is the zero-dependency core: Node core and its own files only. Nothing else in the
    // package may be imported from it, and nothing may be imported from node_modules.
    files: ['src/agent/**/*.ts'],
    ignores: ['src/agent/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!node:|\\.)',
              message: 'agent code may import only node: builtins and its own files.',
            },
            {
              regex:
                '(^|/)(collector|analyzer|dashboard|plugin-runner|otel|pharn|express|fastify|cli|shared)(/|$)',
              message: 'The agent must not import from other modules of this package.',
            },
          ],
        },
      ],
    },
  },
  {
    // The CLI is a thin executable over the public APIs: Node core, plus the collector, dashboard,
    // analyzer (error frame symbolization), otel (the opt-in OTLP export), pharn (the opt-in
    // pharn.dev link) and plugin-runner (`--rules`) through their entrypoints, and the helpers in
    // src/shared. Nothing imports it back.
    files: ['src/cli/**/*.ts'],
    ignores: ['src/cli/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!node:|\\.)',
              message: 'CLI code may import only node: builtins and this package.',
            },
            {
              regex:
                '^\\.\\./(?!(collector|dashboard|analyzer|otel|pharn|plugin-runner)/index\\.js$|shared/)',
              message:
                'The CLI may reach other modules only through the collector, dashboard, analyzer, otel, pharn and plugin-runner entrypoints, and src/shared.',
            },
          ],
        },
      ],
    },
  },
  {
    // The OTel adapter is opt-in and dependency-free: Node core and this package's own files only.
    files: ['src/otel/**/*.ts'],
    ignores: ['src/otel/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!node:|\\.)',
              message: "otel code may import only node: builtins and this package's own files.",
            },
          ],
        },
      ],
    },
  },
  {
    // The pharn.dev link is opt-in and dependency-free: Node core and this package's own files only
    // (it reuses the collector's request helpers and error signature). The agent never imports it.
    files: ['src/pharn/**/*.ts'],
    ignores: ['src/pharn/**/*.test.ts', 'src/pharn/fixtures/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!node:|\\.)',
              message: "pharn code may import only node: builtins and this package's own files.",
            },
          ],
        },
      ],
    },
  },
  {
    // A framework integration reaches the agent only. It must not import its framework, types
    // included: its published declarations would then need them.
    files: ['src/express/**/*.ts', 'src/fastify/**/*.ts'],
    ignores: ['src/express/**/*.test.ts', 'src/fastify/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              regex: '^(?!\\.\\./agent/)',
              message: 'framework integration code may import only agent files.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['**/*.{test,spec}.ts'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    // A real Next.js app with its own package.json, installed only by hand (its README): CI has no
    // `next` or `react` types for it, so it is linted without type information.
    files: ['examples/nextjs-app/serverless/**'],
    ...tseslint.configs.disableTypeChecked,
  },
  eslintConfigPrettier,
);
