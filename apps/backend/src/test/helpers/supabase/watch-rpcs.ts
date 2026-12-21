import type { RpcHandler } from "./rpc";
import type { Row } from "./store";
import { db } from "./store";

function isDueAtOrBefore(value: unknown, nowMs: number) {
  if (value === null || value === undefined || value === "-infinity")
    return true;
  if (typeof value !== "string") return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function isRowDue(row: Row, nowMs: number) {
  return (
    typeof row.due_at === "string" &&
    Date.parse(row.due_at) <= nowMs &&
    isDueAtOrBefore(row.locked_until, nowMs)
  );
}

const watchCronPreflight: RpcHandler = () => {
  const nowMs = Date.now();
  const readsDue = db
    .getTable("watch_reads")
    .some((row) => isRowDue(row, nowMs));
  const writes = db.getTable("watch_writes");
  const writesDue = writes.some(
    (row) => row.provider !== "simkl" && isRowDue(row, nowMs),
  );
  const simklWritesDue = writes.some(
    (row) => row.provider === "simkl" && isRowDue(row, nowMs),
  );
  let oldestDueMs: number | null = null;
  for (const row of writes) {
    if (
      row.provider === "simkl" &&
      typeof row.due_at === "string" &&
      (row.attempts ?? 0) === 0
    ) {
      const dueMs = Date.parse(row.due_at);
      if (
        Number.isFinite(dueMs) &&
        dueMs <= nowMs &&
        (oldestDueMs === null || dueMs < oldestDueMs)
      ) {
        oldestDueMs = dueMs;
      }
    }
  }
  const simklBacklogSeconds =
    oldestDueMs === null ? 0 : (nowMs - oldestDueMs) / 1000;
  return {
    data: {
      reads_due: readsDue,
      writes_due: writesDue,
      simkl_writes_due: simklWritesDue,
      simkl_backlog_seconds: simklBacklogSeconds,
    },
    error: null,
  };
};

export const watchRpcs = {
  watch_cron_preflight: watchCronPreflight,
} satisfies Record<string, RpcHandler>;
