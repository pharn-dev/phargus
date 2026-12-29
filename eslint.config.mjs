import eslint from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '.claude/**',
      '.agents/**',
      // The skills' generated copies of agent-skills/runtime, and its scratch folders.
      'plugins/**',
      'agent-skills/.cache/**',
      'agent-skills/dist/**',
      'agent-skills/evals/results/**',
      '.pharn/**',
      'node_modules/**',
      '**/node_modules/**',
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
                '(^|/)(collector|analyzer|dashboard|plugin-runner|otel|express|fastify|hono|nestjs|nextjs|cli|shared)(/|$)',
              message: 'The agent must not import from other modules of this package.',
            },
          ],
        },
      ],
    },
  },
  {
    // The CLI is a thin executable over the public APIs: Node core, plus the collector, dashboard,
    // analyzer (error frame symbolization), otel (the opt-in OTLP export) and plugin-runner
    // (`--rules`) through their entrypoints, and the helpers in src/shared. Nothing imports it back.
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
                '^\\.\\./(?!(collector|dashboard|analyzer|otel|plugin-runner)/index\\.js$|shared/)',
              message:
                'The CLI may reach other modules only through the collector, dashboard, analyzer, otel and plugin-runner entrypoints, and src/shared.',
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
    // A framework integration reaches the agent only. It must not import its framework, types
    // included: its published declarations would then need them.
    files: ['src/{express,fastify,hono,nestjs,nextjs}/**/*.ts'],
    ignores: ['src/**/*.test.ts'],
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
  eslintConfigPrettier,
);
