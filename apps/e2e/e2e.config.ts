import type { E2EConfig } from "e2e";
import { chatgpt } from "e2e/oauth/chatgpt";
import { web } from "@e2e-dev/web";
import { replayOnlyModel } from "./replay-only-model";

const replayOnly = !!process.env.CI;

export default {
  projectId: "stremlist-ui",
  tests: "toolkit/**/*.e2e.ts",
  /**
   * Each test has its own browser context and answers its own API requests,
   * so tests can run in parallel. Four workers overload a 4-core CI runner.
   */
  workers: 2,
  retries: 0,
  timeout: 180_000,
  agents: {
    default: {
      model: replayOnly ? replayOnlyModel : chatgpt("gpt-6-luna"),
      maxModelCalls: 12,
      maxSteps: 18,
    },
  },
  cache: {
    dir: ".e2e/cache",
    mode: replayOnly ? "read-only" : "read-write",
    strict: replayOnly,
  },
  trace: "retain-on-failure",
  reporters: ["list", "markdown", "junit"],
  targets: [
    {
      name: "chromium",
      engine: web(),
      app: {
        url: "http://127.0.0.1:4311",
        environment: "test",
        command: {
          executable: "bun",
          args: [
            "run",
            "preview:toolkit",
            "--host",
            "127.0.0.1",
            "--port",
            "4311",
            "--strictPort",
          ],
          cwd: "../frontend",
          startupTimeout: 60_000,
          env: { VITE_BACKEND_URL: "http://127.0.0.1:4314" },
        },
      },
    },
  ],
} satisfies E2EConfig;
