import { z } from "zod";
import { executeReadOnlyQuery } from "../database/query.js";
import { invokeStructured } from "../llm/invoke.js";
import type {
  AgentImproveTableRequest,
  AgentImproveTableResponse,
  BookRelation,
  DatabaseCatalogTable,
} from "../types.js";
import { profileTable, qualifiedName, type TableProfile } from "./profile.js";
import { matchRate, MIN_MATCH_RATE } from "./verify.js";

// Flat and fully required, like the agent's other schemas (see llm/schemas.ts).
const TablePageSchema = z.object({
  purpose: z.string(),
  columns: z.array(z.object({ name: z.string(), meaning: z.string() })),
  relations: z.array(z.object({ column: z.string(), targetTable: z.string(), targetColumn: z.string() })),
  caveats: z.array(z.string()),
  exampleQuestions: z.array(z.string()),
});

const SYSTEM_PROMPT = [
  "You document one table of a database so that another model can write correct queries against it later.",
  "You see the table's columns, statistics over a random sample of its rows, some sample rows, the other tables in the database, and the full contents of its small reference tables.",
  "purpose: one sentence on what one row is and what the table is for.",
  "columns: at most 8, only the columns a query writer would get wrong without a note: codes, flags, units, encodings and misleading names. A short meaning each (under 100 characters). Say what codes and flags stand for (\"90 = cancelled, see ref_sts\"), the unit of amounts (\"price in cents\"), and how dates are encoded (\"order date as a yyyymmdd integer\"). Leave out every column whose name already says what it holds.",
  "relations: columns that hold the key of another table, even when no foreign key is declared. Name the target table and column exactly as listed. Only propose a join the names and values support; each one is checked against the data.",
  "caveats: rows or tables a query must treat specially, for example test rows to exclude, soft-deleted rows, or a table that is a stale copy of another. At most two, one sentence each. Empty when there are none.",
  "exampleQuestions: two or three questions a user could ask that this table answers.",
  "State only what the data shows. When a meaning is a guess, say \"probably\".",
].join("\n");

const MAX_OTHER_TABLES = 300;
const MAX_LISTED_COLUMNS = 25;
const REFERENCE_MAX_ROWS = 100;
const REFERENCE_MAX_COLUMNS = 6;
const REFERENCE_BUDGET_CHARS = 4_000;

const keyOf = (table: Pick<DatabaseCatalogTable, "schemaName" | "name">) =>
  `${table.schemaName ? `${table.schemaName}.` : ""}${table.name}`;

function describeOtherTables(tables: DatabaseCatalogTable[], current: DatabaseCatalogTable): string {
  return tables
    .filter((table) => table !== current)
    .slice(0, MAX_OTHER_TABLES)
    .map((table) => {
      const columns = table.columns
        .slice(0, MAX_LISTED_COLUMNS)
        .map((column) => `${column.name}${column.isPrimaryKey ? " PK" : ""}`)
        .join(", ");
      return `${keyOf(table)} (${table.rowCount ?? "?"} rows): ${columns}`;
    })
    .join("\n");
}

/**
 * Code tables such as a status or region list explain the numbers stored
 * elsewhere, so their rows go to the model whole, up to a size budget.
 */
async function describeReferenceTables(request: AgentImproveTableRequest, current: DatabaseCatalogTable): Promise<string> {
  const small = request.knowledge.tables.filter(
    (table) =>
      table !== current &&
      (table.rowCount ?? Infinity) <= REFERENCE_MAX_ROWS &&
      table.columns.length > 0 &&
      table.columns.length <= REFERENCE_MAX_COLUMNS,
  );
  const parts: string[] = [];
  let used = 0;
  for (const table of small.sort((a, b) => (a.rowCount ?? 0) - (b.rowCount ?? 0))) {
    let rows;
    try {
      const query =
        request.database.provider === "mongodb"
          ? JSON.stringify({ collection: table.name, pipeline: [{ $project: { _id: 0 } }] })
          : `SELECT * FROM ${qualifiedName(request.database, table)} LIMIT ${REFERENCE_MAX_ROWS}`;
      rows = (await executeReadOnlyQuery(request.database, query)).rows;
    } catch {
      continue;
    }
    const text = `${keyOf(table)}:\n${rows.map((row) => JSON.stringify(row)).join("\n")}`;
    if (used + text.length > REFERENCE_BUDGET_CHARS) continue;
    parts.push(text);
    used += text.length;
  }
  return parts.join("\n\n");
}

function describeProfile(table: DatabaseCatalogTable, profile: TableProfile): string {
  const columns = profile.columns.map((column) => {
    const facts = [
      column.dataType,
      table.columns.find((item) => item.name === column.name)?.isPrimaryKey ? "primary key" : null,
      `${column.nullPercent}% empty`,
      `${column.distinct} distinct in sample`,
      column.min !== undefined ? `range ${column.min} to ${column.max}` : null,
      column.topValues ? `most common: ${column.topValues.map((top) => `${top.value} (${top.count})`).join(", ")}` : null,
      column.comment ? `comment: ${column.comment}` : null,
    ].filter(Boolean);
    return `- ${column.name}: ${facts.join("; ")}`;
  });
  return [
    `Table ${keyOf(table)}, ${table.rowCount ?? "unknown"} rows. Statistics over a random sample of ${profile.sampleSize} rows.`,
    profile.tableComment ? `Table comment: ${profile.tableComment}` : null,
    "Columns:",
    ...columns,
    table.foreignKeys.length > 0
      ? `Declared foreign keys: ${table.foreignKeys.map((fk) => `${fk.sourceColumn} -> ${fk.targetTable}.${fk.targetColumn}`).join("; ")}`
      : "No foreign keys are declared.",
    "Sample rows:",
    ...profile.sampleRows.map((row) => JSON.stringify(row)),
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

function findTable(tables: DatabaseCatalogTable[], name: string) {
  const wanted = name.toLowerCase();
  return tables.find((table) => keyOf(table).toLowerCase() === wanted || table.name.toLowerCase() === wanted);
}

/** Reads one table and writes its page of the knowledge book. */
export async function improveTable(
  request: AgentImproveTableRequest,
  signal?: AbortSignal,
): Promise<AgentImproveTableResponse> {
  const table = request.knowledge.tables.find(
    (item) => item.name === request.table.name && (item.schemaName ?? null) === (request.table.schemaName ?? null),
  );
  if (!table) throw new Error(`Table ${request.table.name} is not in the synced catalog.`);

  const [profile, references] = await Promise.all([
    profileTable(request.database, table),
    describeReferenceTables(request, table),
  ]);

  const userPrompt = [
    `Database: ${request.database.label} (${request.database.provider}).`,
    describeProfile(table, profile),
    "Other tables in the database:",
    describeOtherTables(request.knowledge.tables, table) || "none",
    references ? `Small reference tables, all rows:\n${references}` : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  const { value, tokenUsage } = await invokeStructured({
    llm: request.llm,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    name: "improve_table",
    temperature: 0,
    signal,
    schema: TablePageSchema,
  });

  const columnNames = new Set(table.columns.map((column) => column.name));
  const relations: BookRelation[] = [];
  for (const proposal of value.relations) {
    const target = findTable(request.knowledge.tables, proposal.targetTable);
    if (!target || target === table || !columnNames.has(proposal.column)) continue;
    if (!target.columns.some((column) => column.name === proposal.targetColumn)) continue;
    if (relations.some((relation) => relation.sourceColumn === proposal.column)) continue;
    try {
      const rate = await matchRate(request.database, profile.sampleValues.get(proposal.column) ?? [], target, proposal.targetColumn);
      if (rate >= MIN_MATCH_RATE) {
        relations.push({
          sourceColumn: proposal.column,
          targetSchema: target.schemaName ?? null,
          targetTable: target.name,
          targetColumn: proposal.targetColumn,
          matchRate: Math.round(rate * 100) / 100,
        });
      }
    } catch {
      // An unverifiable join is left out, never trusted.
    }
  }

  return {
    page: {
      schemaName: table.schemaName ?? null,
      name: table.name,
      purpose: value.purpose.trim(),
      caveats: value.caveats.map((caveat) => caveat.trim()).filter(Boolean),
      columns: value.columns
        .filter((column) => columnNames.has(column.name) && column.meaning.trim())
        .map((column) => ({ name: column.name, meaning: column.meaning.trim() })),
      relations,
      exampleQuestions: value.exampleQuestions.map((question) => question.trim()).filter(Boolean).slice(0, 3),
    },
    tokenUsage,
  };
}
