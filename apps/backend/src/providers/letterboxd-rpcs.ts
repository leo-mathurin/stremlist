import type { Database } from "@stremlist/shared/database";
import { limitConcurrency } from "../lib/concurrency";
import { postgres, sqlRead, sqlRpc } from "../lib/postgres";
import { supabase } from "../lib/supabase";

type Functions = Database["public"]["Functions"];
type Report = Functions["letterboxd_report"]["Args"];
type RecordArgs = Functions["letterboxd_record"]["Args"];

const withGateSlot = limitConcurrency(2);

export async function gateStatus(target: number, gate: string) {
  const sql = postgres;
  if (sql) {
    const rows = await withGateSlot(() =>
      sqlRead(
        sql<{ value: unknown }[]>`
        select public.letterboxd_gate_status(${target}::float8, ${gate}) as value
      `,
        "gate",
      ),
    );
    if (rows) return { data: rows[0].value, error: null };
  }
  const result: { data: unknown; error: Error | null } = await supabase.rpc(
    "letterboxd_gate_status",
    {
      p_target: target,
      p_gate: gate,
    },
  );
  return result;
}

export function takeTurn(
  target: number,
  lane: string,
  ticket: string | null,
  gate: string,
) {
  const sql = postgres;
  if (!sql)
    return supabase.rpc("letterboxd_take_turn", {
      p_target: target,
      p_priority: lane,
      p_ticket: ticket,
      p_gate: gate,
    });
  return withGateSlot(() =>
    sqlRpc(sql`
      select public.letterboxd_take_turn(
        ${target}::float8, ${lane}, ${ticket}::uuid, ${gate}
      ) as value
    `),
  );
}

export function reportOutcome(
  args: Report & { p_gate: string },
  record?: RecordArgs,
) {
  const sql = postgres;
  if (!sql)
    return record
      ? supabase.rpc("letterboxd_report_and_record", { ...args, ...record })
      : supabase.rpc("letterboxd_report", args);
  const { p_target, p_outcome, p_retry_after_ms, p_probe, p_gate } = args;
  return withGateSlot(() =>
    record
      ? sqlRpc(sql`
          select public.letterboxd_report_and_record(
            ${p_target}::float8, ${p_outcome}, ${p_retry_after_ms}::int,
            ${p_probe}, ${JSON.stringify(record.p_request)}::jsonb,
            ${record.p_keep}, ${p_gate}
          ) as value
        `)
      : sqlRpc(sql`
          select public.letterboxd_report(
            ${p_target}::float8, ${p_outcome}, ${p_retry_after_ms}::int,
            ${p_probe}, ${p_gate}
          ) as value
        `),
  );
}
