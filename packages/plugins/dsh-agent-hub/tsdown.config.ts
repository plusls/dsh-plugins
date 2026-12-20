import { defineConfig } from 'tsdown'

const PACKAGE_NAME = '@plusls/dsh-agent-hub'

const clientNeverBundle = [
  new RegExp('^react(?:-dom)?(?:/|$)'),
  new RegExp('^@deepseek-ai/(?!(?:dsh-official-bundles|dsh-brand)(?:/|$))'),
]

export default defineConfig([
  {
    entry: ['src/host/index.ts'],
    outDir: 'lib',
    format: 'esm',
    platform: 'node',
    target: 'es2024',
    dts: true,
    tsconfig: false,
    fixedExtension: false,
    clean: true,
  },
  {
    entry: ['src/client/index.tsx'],
    outDir: 'lib',
    format: 'cjs',
    platform: 'neutral',
    target: 'es2024',
    dts: false,
    tsconfig: false,
    fixedExtension: false,
    clean: false,
    deps: {
      alwaysBundle: ['@deepseek-ai/dsh-brand'],
      onlyBundle: ['@deepseek-ai/dsh-brand'],
      neverBundle: clientNeverBundle,
    },
    outputOptions: {
      entryFileNames: 'client.js',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      banner: () =>
        'window.__ModuleLoader__.load({ id: ' +
        JSON.stringify(PACKAGE_NAME) +
        ', factory: (require) => {',
      footer: 'return module.exports; } });',
    },
  },
  {
    entry: { client: 'src/client/index.tsx' },
    outDir: 'lib',
    format: 'es',
    platform: 'neutral',
    target: 'es2024',
    dts: { dtsOnly: true },
    deps: { neverBundle: clientNeverBundle },
    tsconfig: './tsconfig.client.json',
    clean: false,
  },
])
