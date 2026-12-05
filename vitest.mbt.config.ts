import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["tests/mbt/**/*.test.ts"],
  },
});
