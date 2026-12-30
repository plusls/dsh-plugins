import { defineConfig } from 'tsdown'

const common = {
  outDir: 'lib',
  target: 'es2024',
  dts: false,
  tsconfig: false,
  fixedExtension: false,
} as const

export default defineConfig([
  { ...common, entry: ['src/index.ts'], format: 'esm', platform: 'node', clean: true },
  {
    ...common,
    entry: ['src/client/index.ts'],
    format: 'cjs',
    platform: 'neutral',
    clean: false,
    deps: { alwaysBundle: ['zod/mini'], onlyBundle: ['zod'] },
    outputOptions: {
      entryFileNames: 'client.js',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      banner: 'window.__ModuleLoader__.load({ id: "@plusls/dsh-compaction-meter", factory: () => {',
      footer: 'return module.exports; } });',
    },
  },
])
