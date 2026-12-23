import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["__tests__/**/*.vitest.ts"],
    testTimeout: 20_000,
    reporters: ["default", ["junit", { outputFile: "junit.xml" }]],
  },
});
