import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // claude-plugin/ has its own runner (`claude plugin test`); test/integration runs inside VS Code.
    include: ['test/unit/**/*.test.ts'],
  },
})
