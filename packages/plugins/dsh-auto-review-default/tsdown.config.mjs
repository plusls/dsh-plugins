import { defineConfig } from 'tsdown'

// 插件包单独发布或通过 git 安装时必须自包含：只转译本包 src，不读取仓库根配置，也不做类型检查。
// tsconfig: false 让构建不依赖本包 tsconfig.json 的 extends 链，git 安装的 prepare 才能在脱离仓库的环境运行。
// 用 .mjs 而不是 .ts：pnpm 的 store 可能位于 node_modules 之下，Node 拒绝为那里的文件剥离类型，
// 会让 git 安装的 prepare 直接失败。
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
})
