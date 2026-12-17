import 'dotenv/config';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.spec.ts'],
    fileParallelism: false, // test files share one database
    testTimeout: 20000,
  },
});
