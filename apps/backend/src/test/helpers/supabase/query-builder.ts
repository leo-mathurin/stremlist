import type { InMemoryDB, Row } from "./store";
import { uniqueError, uniqueKeys, withoutUndefined } from "./store";

interface ForeignJoin {
  column: string;
  target: string;
  targetColumn: string;
  shared?: string[];
  many?: boolean;
}

const FOREIGN_JOINS = new Map<string, Map<string, ForeignJoin>>([
  [
    "list_sync_status",
    new Map([
      ["lists", { column: "list_id", target: "lists", targetColumn: "id" }],
    ]),
  ],
  [
    "accounts",
    new Map([
      [
        "connections",
        {
          column: "id",
          target: "connections",
          targetColumn: "account_id",
          many: true,
        },
      ],
      [
        "stremio_connections",
        {
          column: "id",
          target: "stremio_connections",
          targetColumn: "account_id",
        },
      ],
      [
        "lists",
        {
          column: "id",
          target: "lists",
          targetColumn: "account_id",
          many: true,
        },
      ],
      [
        "watch_tracking",
        { column: "id", target: "watch_tracking", targetColumn: "account_id" },
      ],
    ]),
  ],
  [
    "watch_tracking",
    new Map([
      [
        "watch_destinations",
        {
          column: "account_id",
          target: "watch_destinations",
          targetColumn: "account_id",
          many: true,
        },
      ],
    ]),
  ],
  [
    "watch_destinations",
    new Map([
      [
        "watch_writes",
        {
          column: "account_id",
          target: "watch_writes",
          targetColumn: "account_id",
          shared: ["provider"],
          many: true,
        },
      ],
    ]),
  ],
  [
    "lists",
    new Map(
      ["list_sync_status", "list_read_queue"].map((target) => [
        target,
        { column: "id", target, targetColumn: "list_id", many: true },
      ]),
    ),
  ],
]);

interface EmbeddedJoin {
  relation: string;
  inner: boolean;
  select: string;
  fk: ForeignJoin;
}

function splitSelectTerms(select: string) {
  const terms: string[] = [];
  let current = "";
  let depth = 0;
  for (const char of select) {
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      if (current.trim()) terms.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) terms.push(current.trim());
  return terms;
}

function parseSelect(table: string, select: string | null) {
  if (!select || select === "*") return { cols: null, joins: [] };
  const cols: string[] = [];
  const joins: EmbeddedJoin[] = [];
  for (const term of splitSelectTerms(select)) {
    const match = /^([a-z_]+)(!inner)?\((.+)\)$/s.exec(term);
    if (!match) {
      cols.push(term);
      continue;
    }
    const [, relation, inner, innerCols] = match;
    const fk = FOREIGN_JOINS.get(table)?.get(relation);
    if (!fk) {
      throw new Error(
        `mock-supabase: unsupported embedded relation ${table} -> ${relation}`,
      );
    }
    joins.push({
      relation,
      inner: Boolean(inner),
      select: innerCols,
      fk,
    });
  }
  return { cols, joins };
}

const embeddedTables: (table: string, select: string | null) => string[] = (
  table,
  select,
) =>
  parseSelect(table, select).joins.flatMap(({ fk, select: inner }) => [
    fk.target,
    ...embeddedTables(fk.target, inner),
  ]);

function joinMatches(fk: ForeignJoin, row: Row, candidate: Row) {
  return (
    candidate[fk.targetColumn] === row[fk.column] &&
    (fk.shared ?? []).every((column) => candidate[column] === row[column])
  );
}

function compareValues(a: unknown, b: unknown) {
  if (
    (typeof a === "number" && typeof b === "number") ||
    (typeof a === "string" && typeof b === "string")
  ) {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return 0;
}

type OrderBy = [column: string, options: { ascending: boolean }];

function byColumns(orders: OrderBy[]) {
  return (a: Row, b: Row) => {
    for (const [col, opts] of orders) {
      const cmp = compareValues(a[col], b[col]);
      if (cmp !== 0) return opts.ascending ? cmp : -cmp;
    }
    return 0;
  };
}

/**
 * The chained PostgREST query patterns used throughout the backend (select,
 * insert, upsert, update, delete with eq/is/in/not/gte/order/limit/range/single,
 * `.select()` after a write), run against the in-memory tables.
 */
export class MockQueryBuilder {
  private db: InMemoryDB;
  private tableName: string;
  private op: "select" | "insert" | "upsert" | "update" | "delete" = "select";
  private filters: ((row: Row) => boolean)[] = [];
  private orderBys: OrderBy[] = [];
  private embeddedOrders = new Map<string, OrderBy[]>();
  private limitN: number | null = null;
  private rangeFrom = 0;
  private isSingle = false;
  private isMaybeSingle = false;
  private selectCols: string | null = null;
  private wantReturn = false;
  private rows: Row[] = [];
  private changes: Row = {};
  private ignoreDuplicates = false;
  private conflictCol: string | null = null;
  private countMode: string | null = null;
  private headOnly = false;

  constructor(db: InMemoryDB, table: string) {
    this.db = db;
    this.tableName = table;
  }

  select(cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === "select") {
      this.selectCols = cols ?? "*";
    } else {
      this.wantReturn = true;
      this.selectCols = cols ?? "*";
    }
    if (opts?.count) this.countMode = opts.count;
    if (opts?.head) this.headOnly = true;
    return this;
  }

  insert(data: Row | Row[]) {
    this.op = "insert";
    this.rows = Array.isArray(data) ? data : [data];
    return this;
  }

  upsert(
    data: Row | Row[],
    opts?: { onConflict?: string; ignoreDuplicates?: boolean },
  ) {
    this.op = "upsert";
    this.rows = Array.isArray(data) ? data : [data];
    this.ignoreDuplicates = opts?.ignoreDuplicates ?? false;
    this.conflictCol = opts?.onConflict ?? "id";
    return this;
  }

  update(data: Row) {
    this.op = "update";
    this.changes = data;
    return this;
  }

  delete() {
    this.op = "delete";
    return this;
  }

  eq(col: string, val: unknown) {
    this.filters.push((row) => row[col] === val);
    return this;
  }

  is(col: string, val: null | boolean) {
    this.filters.push((row) => (row[col] ?? null) === val);
    return this;
  }

  in(col: string, vals: unknown[]) {
    this.filters.push((row) => vals.includes(row[col]));
    return this;
  }

  /** PostgREST `not`: supports the "is" operator. */
  not(col: string, operator: string, val: unknown) {
    if (operator !== "is") {
      throw new Error(`mock-supabase: unsupported not(${operator})`);
    }
    this.filters.push((row) => (row[col] ?? null) !== val);
    return this;
  }

  order(col: string, opts?: { ascending: boolean }) {
    this.orderBys.push([col, opts ?? { ascending: true }]);
    return this;
  }

  /** Sorts the rows of an embedded relation, as `relation.order` does. */
  orderEmbedded(relation: string, col: string, opts: { ascending: boolean }) {
    const orders = this.embeddedOrders.get(relation) ?? [];
    this.embeddedOrders.set(relation, [...orders, [col, opts]]);
    return this;
  }

  limit(n: number) {
    this.limitN = n;
    return this;
  }

  /** Rows from `from` to `to`, both included, as PostgREST pages them. */
  range(from: number, to: number) {
    this.rangeFrom = from;
    this.limitN = to - from + 1;
    return this;
  }

  /** A filter that the in-memory PostgREST parsed from a request. */
  where(filter: (row: Row) => boolean) {
    this.filters.push(filter);
    return this;
  }

  gte(col: string, val: unknown) {
    this.filters.push(
      (row) =>
        typeof row[col] === typeof val && compareValues(row[col], val) >= 0,
    );
    return this;
  }

  single() {
    this.isSingle = true;
    return this;
  }

  maybeSingle() {
    this.isSingle = true;
    this.isMaybeSingle = true;
    return this;
  }

  private matchesFilters(row: Row) {
    return this.filters.every((filter) => filter(row));
  }

  private pickColumns(row: Row, cols: string[] | null, joins: EmbeddedJoin[]) {
    const result: Row = {};
    if (!cols || cols.includes("*")) {
      Object.assign(result, row);
    } else {
      for (const col of cols) {
        if (col in row) result[col] = row[col];
      }
    }
    for (const join of joins) {
      const nested = parseSelect(join.fk.target, join.select);
      const joined = this.db
        .getTable(join.fk.target)
        .filter((candidate) => joinMatches(join.fk, row, candidate))
        .sort(byColumns(this.embeddedOrders.get(join.relation) ?? []))
        .flatMap(
          (found) => this.pickColumns(found, nested.cols, nested.joins) ?? [],
        );
      if (join.inner && joined.length === 0) return null;
      result[join.relation] = join.fk.many ? joined : (joined[0] ?? null);
    }
    return result;
  }

  private respond(rows: Row[]) {
    const { cols, joins } = parseSelect(this.tableName, this.selectCols);
    const mapped = rows.flatMap((r) => {
      const picked = this.pickColumns(r, cols, joins);
      return picked === null ? [] : [picked];
    });
    if (!this.isSingle) return { data: mapped, error: null };
    if (mapped.length === 0) {
      return {
        data: null,
        error: this.isMaybeSingle
          ? null
          : { message: "Row not found", code: "PGRST116" },
      };
    }
    if (mapped.length > 1) {
      return {
        data: null,
        error: { message: "Multiple rows returned", code: "PGRST116" },
      };
    }
    return { data: mapped[0], error: null };
  }

  private written(rows: Row[]) {
    return this.wantReturn ? this.respond(rows) : { data: null, error: null };
  }

  private execute() {
    const outage = [
      this.tableName,
      ...embeddedTables(this.tableName, this.selectCols),
    ]
      .map((table) => this.db.outageError(table))
      .find((error) => error !== null);
    if (outage) return { data: null, error: outage };
    const table = this.db.getTable(this.tableName);

    switch (this.op) {
      case "select": {
        const { joins } = parseSelect(this.tableName, this.selectCols);
        const innerJoins = joins.filter((join) => join.inner);
        const matchesJoins = (row: Row) =>
          innerJoins.every((join) =>
            this.db
              .getTable(join.fk.target)
              .some((candidate) => joinMatches(join.fk, row, candidate)),
          );

        if (this.headOnly && this.countMode) {
          const count = table.filter(
            (r) => this.matchesFilters(r) && matchesJoins(r),
          ).length;
          return { data: null, error: null, count };
        }

        let rows = table.filter(
          (r) => this.matchesFilters(r) && matchesJoins(r),
        );

        if (this.orderBys.length > 0) {
          rows.sort(byColumns(this.orderBys));
        }

        if (this.limitN !== null)
          rows = rows.slice(this.rangeFrom, this.rangeFrom + this.limitN);

        return this.respond(rows);
      }

      case "insert": {
        const rows = this.rows.map((item) =>
          this.db.withDefaults(this.tableName, item),
        );
        for (const [index, row] of rows.entries()) {
          const conflict =
            this.db.uniqueViolation(this.tableName, row) ??
            (rows
              .slice(0, index)
              .some((earlier) =>
                uniqueKeys(this.tableName).some((columns) =>
                  columns.every(
                    (column) =>
                      row[column] != null && earlier[column] === row[column],
                  ),
                ),
              )
              ? this.tableName
              : null);
          if (conflict) return { data: null, error: uniqueError(conflict) };
        }
        table.push(...rows);
        return this.written(rows.map((row) => ({ ...row })));
      }

      case "upsert": {
        const items = this.rows;
        const cols = (this.conflictCol ?? "id").split(",").map((c) => c.trim());

        const batchKeys = new Set<string>();
        for (const item of items) {
          const key = cols.map((c) => String(item[c])).join("\u0000");
          if (batchKeys.has(key) && !this.ignoreDuplicates) {
            return {
              data: null,
              error: {
                message:
                  "ON CONFLICT DO UPDATE command cannot affect row a second time",
                code: "21000",
              },
            };
          }
          batchKeys.add(key);
        }

        const before = table.slice();
        const rollBack = (constraint: string) => {
          table.splice(0, table.length, ...before);
          return { data: null, error: uniqueError(constraint) };
        };
        const results: Row[] = [];
        for (const record of items) {
          const idx = table.findIndex((r) =>
            cols.every((col) => r[col] === record[col]),
          );
          if (idx >= 0) {
            if (this.ignoreDuplicates) continue;
            const next = { ...table[idx], ...withoutUndefined(record) };
            const conflict = this.db.uniqueViolation(
              this.tableName,
              next,
              table[idx],
            );
            if (conflict) return rollBack(conflict);
            table[idx] = next;
            results.push({ ...next });
          } else {
            const row = this.db.withDefaults(this.tableName, record);
            const conflict = this.db.uniqueViolation(this.tableName, row);
            if (conflict) return rollBack(conflict);
            table.push(row);
            results.push({ ...row });
          }
        }
        return this.written(results);
      }

      case "update": {
        const updated: Row[] = [];
        for (let i = 0; i < table.length; i++) {
          if (this.matchesFilters(table[i])) {
            table[i] = {
              ...table[i],
              ...withoutUndefined(this.changes),
            };
            updated.push({ ...table[i] });
          }
        }
        return this.written(updated);
      }

      case "delete":
        return this.written(
          this.db.delete(this.tableName, (r) => this.matchesFilters(r)),
        );
    }
  }

  /** Runs the query now, for the in-memory PostgREST. */
  run() {
    return Promise.resolve(this.execute());
  }
}
