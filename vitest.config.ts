import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// Route-level tests run inside workerd against a real local D1, so SQL, HTMLRewriter and the
// Workers runtime behave as they do in production. Pure modules stay on node:test (npm run
// test:unit), which is faster and needs no runtime.
export default defineWorkersConfig({
  test: {
    include: ["test/worker/**/*.test.ts"],
    poolOptions: {
      workers: {
        singleWorker: true,
        miniflare: {
          compatibilityDate: "2024-11-01",
          compatibilityFlags: ["nodejs_compat"],
          d1Databases: ["DB"],
        },
      },
    },
  },
});
