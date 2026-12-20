import { defineConfig } from 'tsdown'

const PACKAGE_NAME = '@plusls/dsh-agent-claude-code'

// Host adapter 与浏览器设置页分别打包；SDK、DSH 与 React 保持外部引用。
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
      neverBundle: [
        /^@anthropic-ai\//,
        /^@modelcontextprotocol\//,
        /^@deepseek-ai\//,
        /^@plusls\/dsh-agent-hub$/,
        /^zod(?:\/|$)/,
      ],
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
      neverBundle: [new RegExp('^react(?:-dom)?(?:/|$)'), new RegExp('^@deepseek-ai/')],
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
])
