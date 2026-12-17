import { defineConfig } from 'tsdown'

// Host-only adapter 插件；SDK 与 schemastery 作为运行时依赖保持外部引用。
export default defineConfig({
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
    neverBundle: [/^@anthropic-ai\//, /^@modelcontextprotocol\//, /^@deepseek-ai\//, /^@plusls\/dsh-agent-hub$/, /^zod(?:\/|$)/],
  },
})
