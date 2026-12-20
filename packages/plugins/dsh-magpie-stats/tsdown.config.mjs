import { defineConfig } from 'tsdown'

/** 本包在浏览器模块表里的注册 id，必须与 package.json 的 name 一致。 */
const PACKAGE_NAME = '@plusls/dsh-magpie-stats'

// Host 输出 ESM 供 Loader import；Client 输出 CJS，再包成模块加载器要求的
// window.__ModuleLoader__.load({ id, factory }) 形式。
export default defineConfig([
  {
    entry: ['src/index.ts'],
    outDir: 'lib',
    format: 'esm',
    platform: 'node',
    target: 'es2024',
    dts: false,
    tsconfig: false,
    fixedExtension: false,
    clean: true,
    deps: {
      neverBundle: [/^@deepseek-ai\/schemastery(?:\/|$)/],
    },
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
      neverBundle: [/^react(?:-dom)?(?:\/|$)/, /^@deepseek-ai\//],
    },
    outputOptions: {
      entryFileNames: 'client.js',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
      banner: () =>
        `window.__ModuleLoader__.load({ id: ${JSON.stringify(PACKAGE_NAME)}, factory: (require) => {`,
      footer: 'return module.exports; } });',
    },
  },
])
