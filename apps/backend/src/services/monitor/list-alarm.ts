import type { ProviderId } from "@stremlist/shared/providers";
import {
  isProviderId,
  listTypeOf,
  sourceRequiresConnection,
} from "@stremlist/shared/providers";
import { supabase } from "../../lib/supabase";

const ALARM_MIN_FAILING = 3;
const ALARM_MIN_FAILING_SHARE = 0.1;
const ALARM_MIN_FAILING_IN_SHARE = 2;
const ALARM_MIN_SHARE = 0.5;
/**
 * Only Source lists refreshed in this time count: a List that nobody reads
 * any more keeps its last failure forever.
 */
export const ALARM_ACTIVE_MS = 24 * 60 * 60_000;
const ALARM_FAILURE_MS = 60 * 60_000;

const PAGE_SIZE = 1000;

/** The sync status of one Source list of one List. */
export interface StatusRow {
  provider: string;
  source_ref: string;
  failure_reason: string | null;
  last_attempt_at: string;
  account_id: string;
}

/** A list type whose Lists fail because of Stremlist or its Provider. */
export type ListAlarm = {
  type: string;
  provider: ProviderId;
  /** Source lists of the type that fail as "unavailable". */
  failing: number;
  /** Source lists of the type that were refreshed recently. */
  total: number;
};

function meetsThreshold(failing: number, total: number) {
  return (
    (failing >= ALARM_MIN_FAILING &&
      failing >= total * ALARM_MIN_FAILING_SHARE) ||
    (failing >= ALARM_MIN_FAILING_IN_SHARE &&
      failing >= total * ALARM_MIN_SHARE)
  );
}

function sourceKey(row: StatusRow, index: number) {
  return isProviderId(row.provider) &&
    sourceRequiresConnection(row.provider, row.source_ref)
    ? `row:${index}`
    : `${row.provider}:${row.source_ref}`;
}

function deduplicateSources(rows: readonly StatusRow[], now: number) {
  const sources = new Map<
    string,
    { latest: StatusRow; failingAccounts: Set<string> }
  >();
  const chronological = rows
    .map((row) => ({ row, at: Date.parse(row.last_attempt_at) }))
    .sort(
      (a, b) =>
        a.at - b.at ||
        Number(a.row.failure_reason === null) -
          Number(b.row.failure_reason === null),
    );
  for (const [index, { row, at }] of chronological.entries()) {
    const key = sourceKey(row, index);
    const failingAccounts =
      sources.get(key)?.failingAccounts ?? new Set<string>();
    if (row.failure_reason === null) failingAccounts.clear();
    if (row.failure_reason === "unavailable" && at >= now - ALARM_FAILURE_MS)
      failingAccounts.add(row.account_id);
    sources.set(key, { latest: row, failingAccounts });
  }
  return sources;
}

/**
 * The list types to alarm on. Count only "unavailable" failures in the
 * last hour against all Source lists and Accounts active in the last day.
 * Both failing Source lists and failing Accounts must reach the threshold.
 * This excludes a single Account with several failing Lists and a single
 * broken public Source list in several Lists. A public Source list counts
 * once, with its last refresh. Reads through a Connection count per List.
 */
export function listAlarms(rows: readonly StatusRow[], now = Date.now()) {
  const byType = new Map<
    string,
    {
      type: string;
      provider: ProviderId;
      failing: number;
      total: number;
      failingAccounts: Set<string>;
      totalAccounts: Set<string>;
    }
  >();
  const groupOf = (provider: ProviderId, sourceRef: string) => {
    const type = listTypeOf(provider, sourceRef);
    let counts = byType.get(type);
    if (!counts) {
      counts = {
        type,
        provider,
        failing: 0,
        total: 0,
        failingAccounts: new Set(),
        totalAccounts: new Set(),
      };
      byType.set(type, counts);
    }
    return counts;
  };

  for (const row of rows) {
    if (!isProviderId(row.provider)) continue;
    groupOf(row.provider, row.source_ref).totalAccounts.add(row.account_id);
  }
  for (const { latest, failingAccounts } of deduplicateSources(
    rows,
    now,
  ).values()) {
    if (!isProviderId(latest.provider)) continue;
    const counts = groupOf(latest.provider, latest.source_ref);
    counts.total += 1;
    if (latest.failure_reason === "unavailable" && failingAccounts.size > 0) {
      counts.failing += 1;
      for (const accountId of failingAccounts) {
        counts.failingAccounts.add(accountId);
      }
    }
  }
  return [...byType.values()]
    .filter(
      ({ failing, total, failingAccounts, totalAccounts }) =>
        meetsThreshold(failing, total) &&
        meetsThreshold(failingAccounts.size, totalAccounts.size),
    )
    .map(
      ({ type, provider, failing, total }) =>
        ({
          type,
          provider,
          failing,
          total,
        }) satisfies ListAlarm,
    );
}

async function recentStatusRows(
  now: number,
  filter: { failureReason?: string; providers?: ProviderId[] } = {},
) {
  const windowMs = filter.failureReason ? ALARM_FAILURE_MS : ALARM_ACTIVE_MS;
  const since = new Date(now - windowMs).toISOString();
  const rows: StatusRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = supabase
      .from("list_sync_status")
      .select(
        "provider, source_ref, failure_reason, last_attempt_at, lists!inner(account_id)",
      )
      .gte("last_attempt_at", since);
    if (filter.failureReason !== undefined) {
      query = query.eq("failure_reason", filter.failureReason);
    }
    if (filter.providers !== undefined) {
      query = query.in("provider", filter.providers);
    }
    const { data, error } = await query
      .order("list_id")
      .order("provider")
      .order("source_ref")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    for (const { lists, ...row } of data) {
      rows.push({ ...row, account_id: lists.account_id });
    }
    if (data.length < PAGE_SIZE) return rows;
  }
}

function candidateProviders(failingRows: readonly StatusRow[], now: number) {
  const byType = new Map<
    string,
    { provider: ProviderId; failing: number; accounts: Set<string> }
  >();
  for (const { latest, failingAccounts } of deduplicateSources(
    failingRows,
    now,
  ).values()) {
    if (!isProviderId(latest.provider)) continue;
    const type = listTypeOf(latest.provider, latest.source_ref);
    const counts = byType.get(type) ?? {
      provider: latest.provider,
      failing: 0,
      accounts: new Set<string>(),
    };
    counts.failing += 1;
    for (const accountId of failingAccounts) counts.accounts.add(accountId);
    byType.set(type, counts);
  }
  const providers = new Set<ProviderId>();
  for (const { provider, failing, accounts } of byType.values()) {
    if (
      failing >= ALARM_MIN_FAILING_IN_SHARE &&
      accounts.size >= ALARM_MIN_FAILING_IN_SHARE
    )
      providers.add(provider);
  }
  return [...providers];
}

type ListAlarmRead = { alarms: ListAlarm[] } | { error: string };

/** The list types to alarm on now, or the reason they cannot be read. */
export async function readListAlarms(now = Date.now()) {
  try {
    const failing = await recentStatusRows(now, {
      failureReason: "unavailable",
    });
    const providers = candidateProviders(failing, now);
    if (providers.length === 0) {
      const read: ListAlarmRead = { alarms: [] };
      return read;
    }
    const read: ListAlarmRead = {
      alarms: listAlarms(await recentStatusRows(now, { providers }), now),
    };
    return read;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Could not read the sync statuses for the alarm:", message);
    const read: ListAlarmRead = { error: message };
    return read;
  }
}
