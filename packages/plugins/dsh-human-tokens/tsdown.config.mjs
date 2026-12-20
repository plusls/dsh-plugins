import { defineConfig } from 'tsdown'

/** 本包在浏览器模块表里的注册 id，必须与 package.json 的 name 一致。 */
const PACKAGE_NAME = '@plusls/dsh-human-tokens'

// 两个入口：Host 半负责 SQLite 存储与两条路由，浏览器半负责采样与界面。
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
