import { hc } from "hono/client";
import type { ApiRoutes } from "./routes/api";

export const hcWithType = (...args: Parameters<typeof hc>) =>
  hc<ApiRoutes>(...args);
