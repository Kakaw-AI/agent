import { executeReadOnlyQuery } from "../database/query.js";
import type { AgentDatabaseRuntime, DatabaseCatalogTable } from "../types.js";

/**
 * What the Improver reads from one table before asking the model about it: a
 * random sample of up to 200 rows (the read-only query limit), statistics
 * over that sample, and Postgres column comments.
 *
 * ponytail: statistics come from the sample, not the whole table, so a rare
 * code can be missing from `topValues`. Add per-column GROUP BY queries if the
 * book misreads columns whose rare values matter.
 */

export type ColumnProfile = {
  name: string;
  dataType: string;
  nullPercent: number;
  /** Distinct values within the sample. */
  distinct: number;
  /** Most common sampled values with their counts, when there are few distinct ones. */
  topValues?: Array<{ value: string; count: number }>;
  min?: string;
  max?: string;
  comment?: string;
};

export type TableProfile = {
  sampleSize: number;
  columns: ColumnProfile[];
  /** Rows shown to the model as examples. */
  sampleRows: Array<Record<string, unknown>>;
  sampleValues: Map<string, unknown[]>;
  tableComment?: string;
};

const SAMPLE_ROWS_FOR_MODEL = 20;
const WIDE_TABLE_COLUMNS = 40;
const MAX_VALUE_CHARS = 200;
const TOP_VALUES = 10;
const FEW_DISTINCT = 30;

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

export function qualifiedName(database: AgentDatabaseRuntime, table: Pick<DatabaseCatalogTable, "schemaName" | "name">) {
  return database.provider === "postgresql" && table.schemaName
    ? `${quote(table.schemaName)}.${quote(table.name)}`
    : quote(table.name);
}

function sampleQuery(database: AgentDatabaseRuntime, table: DatabaseCatalogTable): string {
  if (database.provider === "mongodb") {
    return JSON.stringify({ collection: table.name, pipeline: [{ $sample: { size: 200 } }] });
  }
  const from = qualifiedName(database, table);
  // TABLESAMPLE reads a fraction of the pages instead of sorting the whole
  // table; below ~50k rows a full random sort is cheap and exact.
  if (database.provider === "postgresql" && (table.rowCount ?? 0) > 50_000) {
    const percent = Math.min(100, Math.max(0.01, (2_000 / (table.rowCount ?? 1)) * 100));
    return `SELECT * FROM ${from} TABLESAMPLE SYSTEM (${percent.toFixed(4)}) LIMIT 200`;
  }
  return `SELECT * FROM ${from} ORDER BY random() LIMIT 200`;
}

async function readComments(database: AgentDatabaseRuntime, table: DatabaseCatalogTable) {
  if (database.provider !== "postgresql") return { columns: new Map<string, string>() };
  const literal = `'${qualifiedName(database, table).replace(/'/g, "''")}'`;
  try {
    const result = await executeReadOnlyQuery(
      database,
      `SELECT a.attname AS name, col_description(a.attrelid, a.attnum) AS comment, obj_description(a.attrelid, 'pg_class') AS table_comment FROM pg_attribute a WHERE a.attrelid = ${literal}::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
    );
    const columns = new Map<string, string>();
    for (const row of result.rows) if (row.comment) columns.set(String(row.name), String(row.comment));
    const tableComment = result.rows.find((row) => row.table_comment)?.table_comment;
    return { columns, table: tableComment ? String(tableComment) : undefined };
  } catch {
    return { columns: new Map<string, string>() };
  }
}

function display(value: unknown): string {
  const text = typeof value === "object" && value !== null && !(value instanceof Date) ? JSON.stringify(value) : String(value);
  return text.length > MAX_VALUE_CHARS ? `${text.slice(0, MAX_VALUE_CHARS)}...` : text;
}

function comparable(value: unknown): number | string | null {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  if (typeof value === "string") return value;
  return null;
}

export async function profileTable(database: AgentDatabaseRuntime, table: DatabaseCatalogTable): Promise<TableProfile> {
  const [sample, comments] = await Promise.all([
    executeReadOnlyQuery(database, sampleQuery(database, table)),
    readComments(database, table),
  ]);
  const rows = sample.rows;
  const names = table.columns.length > 0 ? table.columns.map((column) => column.name) : sample.columns;
  const sampleValues = new Map<string, unknown[]>();

  const columns = names.map((name): ColumnProfile => {
    const values = rows.map((row) => row[name]);
    const present = values.filter((value) => value !== null && value !== undefined);
    sampleValues.set(name, present);
    const counts = new Map<string, number>();
    for (const value of present) counts.set(display(value), (counts.get(display(value)) ?? 0) + 1);
    const ordered = present.map(comparable).filter((value): value is number | string => value !== null);
    const numeric = ordered.length > 0 && ordered.every((value) => typeof value === "number");
    const sorted = numeric
      ? (ordered as number[]).sort((a, b) => a - b)
      : (ordered as Array<number | string>).map(String).sort();
    return {
      name,
      dataType: table.columns.find((column) => column.name === name)?.dataType ?? "unknown",
      nullPercent: rows.length ? Math.round(((rows.length - present.length) / rows.length) * 100) : 0,
      distinct: counts.size,
      ...(counts.size > 0 && counts.size <= FEW_DISTINCT
        ? {
            topValues: [...counts.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, TOP_VALUES)
              .map(([value, count]) => ({ value, count })),
          }
        : {}),
      ...(sorted.length > 0 ? { min: display(sorted[0]), max: display(sorted[sorted.length - 1]) } : {}),
      ...(comments.columns.get(name) ? { comment: comments.columns.get(name) } : {}),
    };
  });

  const shown = names.length > WIDE_TABLE_COLUMNS ? SAMPLE_ROWS_FOR_MODEL / 2 : SAMPLE_ROWS_FOR_MODEL;
  return {
    sampleSize: rows.length,
    columns,
    sampleRows: rows
      .slice(0, shown)
      .map((row) => Object.fromEntries(names.map((name) => [name, row[name] === undefined ? null : display(row[name])]))),
    sampleValues,
    tableComment: comments.table,
  };
}
