import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      "server-only": path.resolve(__dirname, "node_modules/server-only/empty.js"),
    },
  },
  // Importing db/client opens the database – never let tests touch data/finance.db.
  test: { include: ["tests/**/*.test.ts"], env: { DATABASE_FILE: ":memory:" } },
});
