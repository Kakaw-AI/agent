import { executeReadOnlyQuery } from "../database/query.js";
import type { AgentDatabaseRuntime, DatabaseCatalogTable } from "../types.js";
import { qualifiedName } from "./profile.js";

/** A join the model proposed is kept only when this share of sampled values exists in the target. */
export const MIN_MATCH_RATE = 0.8;
const MAX_CHECKED_VALUES = 100;

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
const literal = (value: unknown) =>
  typeof value === "number" ? String(value) : `'${String(value).replace(/'/g, "''")}'`;

/**
 * The share of the source column's distinct sampled values that exist in the
 * target column, from 0 to 1. Without this check the model would invent joins
 * from names alone, which is exactly the mistake the book is meant to prevent.
 */
export async function matchRate(
  database: AgentDatabaseRuntime,
  values: unknown[],
  target: DatabaseCatalogTable,
  targetColumn: string,
): Promise<number> {
  const distinct = [...new Set(values.filter((value) => value !== null && value !== undefined && typeof value !== "object").map(String))].slice(
    0,
    MAX_CHECKED_VALUES,
  );
  if (distinct.length === 0) return 0;

  let matched: number;
  if (database.provider === "mongodb") {
    // An id column may hold ObjectIds or plain strings; match either form.
    const candidates = distinct.flatMap((value) => {
      const forms: unknown[] = [value];
      if (/^[0-9a-f]{24}$/i.test(value)) forms.push({ $oid: value });
      if (Number.isFinite(Number(value))) forms.push(Number(value));
      return forms;
    });
    const result = await executeReadOnlyQuery(
      database,
      JSON.stringify({
        collection: target.name,
        pipeline: [{ $match: { [targetColumn]: { $in: candidates } } }, { $group: { _id: `$${targetColumn}` } }, { $count: "matched" }],
      }),
    );
    matched = Number(result.rows[0]?.matched ?? 0);
  } else {
    // Compared as text so an int column can match a varchar one.
    const result = await executeReadOnlyQuery(
      database,
      `SELECT COUNT(DISTINCT CAST(${quote(targetColumn)} AS TEXT)) AS matched FROM ${qualifiedName(database, target)} WHERE CAST(${quote(targetColumn)} AS TEXT) IN (${distinct.map(literal).join(", ")})`,
    );
    matched = Number(result.rows[0]?.matched ?? 0);
  }
  return Math.min(1, matched / distinct.length);
}
