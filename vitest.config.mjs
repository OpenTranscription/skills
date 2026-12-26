import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Blank, so a key exported in the developer's shell is never used by a test.
    env: { OT_API_KEY: '' },
  },
});
