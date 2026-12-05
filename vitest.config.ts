import { defineConfig } from 'vitest/config'

// 运行所有插件包 tests 目录下的测试；vitest 由仓库根工具链提供。
export default defineConfig({
  test: {
    include: ['packages/plugins/*/tests/**/*.test.ts'],
  },
})
