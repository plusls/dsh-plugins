import { defineConfig } from 'tsdown'

/** 本包在浏览器模块表里的注册 id，必须与 package.json 的 name 一致。 */
const PACKAGE_NAME = '@plusls/dsh-auto-review-model'

// 两个入口分别对应 Host 与浏览器。Host 输出普通 ESM 供 Loader import；浏览器入口输出 CommonJS，
// 再用 banner/footer 包成模块加载器要求的 window.__ModuleLoader__.load({ id, factory }) 形式。
// tsconfig: false 让 git 安装的 prepare 不依赖仓库根 tsconfig 的 extends 链。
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
    deps: {
      neverBundle: [/^@deepseek-ai\/schemastery(?:\/|$)/],
    },
  },
  {
    entry: ['src/client/index.tsx'],
    outDir: 'lib',
    format: 'cjs',
    // cjs 格式下 tsdown 会忽略 platform: 'browser'，用 neutral 表达这段代码只跑在浏览器模块表里。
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
