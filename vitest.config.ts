import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // The plugin's admin button imports hooks from Payload's UI, which isn't installed here. Tests mock them.
  resolve: { alias: { '@payloadcms/ui': fileURLToPath(new URL('./test/stubs/payload-ui.ts', import.meta.url)) } },
  test: { testTimeout: 60_000, hookTimeout: 120_000, fileParallelism: false },
})
