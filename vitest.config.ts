import { defineConfig } from 'vitest/config';
// @ts-expect-error plain .mjs helper
import { tlSrc } from './paths.mjs';

export default defineConfig({
  resolve: { alias: { '@': tlSrc } },
  test: { include: ['tests/**/*.test.ts'] },
});
