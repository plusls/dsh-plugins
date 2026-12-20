import { defineConfig } from 'tsdown'

/** 本包在浏览器模块表里的注册 id，必须与 package.json 的 name 一致。 */
const PACKAGE_NAME = '@plusls/dsh-hidden-plugins'

// 两个入口：Host 半只有空插件入口，浏览器半注册插件页的标签页。
// 用 .mjs 而不是 .ts：pnpm 的 store 可能位于 node_modules 之下，Node 拒绝为那里的文件剥离类型。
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
      // official-bundles 是纯数据包，浏览器模块表里没有它，按 DSH 的做法内联；其余 DSH 包留给运行时。
      neverBundle: [/^react(?:-dom)?(?:\/|$)/, /^@deepseek-ai\/(?!dsh-official-bundles(?:\/|$))/],
      onlyBundle: ['@deepseek-ai/dsh-official-bundles'],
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
