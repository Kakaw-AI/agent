import { describe, expect, it } from "vitest";
import { renderCatalogLine } from "../../src/database/catalog-render.js";
import { withBook } from "../../src/improver/book.js";
import type { DatabaseKnowledgeRuntime } from "../../src/types.js";

const column = (name: string) => ({ name, dataType: "integer", isNullable: true, isPrimaryKey: false, ordinalPosition: 1 });
const knowledge: DatabaseKnowledgeRuntime = {
  schemaFingerprint: "f",
  summary: "2 tables",
  tables: [
    { schemaName: "public", name: "ord_hdr", rowCount: 10, columns: [column("oh_id"), column("sts"), column("cst_ref")], foreignKeys: [] },
    { schemaName: "public", name: "tbl_cst", rowCount: 5, columns: [column("cst_id")], foreignKeys: [] },
  ],
};

describe("withBook", () => {
  it("leaves the catalog untouched without a book", () => {
    expect(withBook(knowledge)).toBe(knowledge);
  });

  it("adds notes, confirmed joins and the overview", () => {
    const merged = withBook({
      ...knowledge,
      book: {
        overview: "An order system.",
        tables: [
          {
            schemaName: "public",
            name: "ord_hdr",
            purpose: "One row per order.",
            caveats: ["is_tst = 1 marks test orders."],
            columns: [{ name: "sts", meaning: "90 = cancelled" }],
            relations: [{ sourceColumn: "cst_ref", targetSchema: "public", targetTable: "tbl_cst", targetColumn: "cst_id", matchRate: 1 }],
            exampleQuestions: [],
          },
        ],
      },
    });
    expect(merged.summary).toBe("2 tables\nAn order system.");
    const line = renderCatalogLine(merged.tables[0]);
    expect(line).toContain("sts (integer; 90 = cancelled)");
    expect(line).toContain("cst_ref -> tbl_cst.cst_id (not declared, confirmed in the data)");
    expect(line).toContain("About this table: One row per order. is_tst = 1 marks test orders.");
    expect(renderCatalogLine(merged.tables[1])).toBe(renderCatalogLine(knowledge.tables[1]));
  });

  it("keeps a wide book within budget and gives every table its note", () => {
    const columns = Array.from({ length: 30 }, (_, index) => column(`field_${index}`));
    const tables = Array.from({ length: 40 }, (_, index) => ({ schemaName: null, name: `c${index}`, rowCount: 1, columns, foreignKeys: [] }));
    const merged = withBook({
      schemaFingerprint: "f",
      summary: "",
      tables,
      book: {
        tables: tables.map((table) => ({
          schemaName: null,
          name: table.name,
          purpose: "One row per thing. ".repeat(20),
          caveats: [],
          columns: columns.map((item) => ({ name: item.name, meaning: "x".repeat(90) })),
          relations: [],
          exampleQuestions: [],
        })),
      },
    });
    const noteChars = merged.tables.reduce(
      (total, table) => total + (table.note?.length ?? 0) + table.columns.reduce((sum, item) => sum + (item.note?.length ?? 0), 0),
      0,
    );
    expect(noteChars).toBeLessThanOrEqual(24_000);
    expect(merged.tables.every((table) => table.note && table.note.length <= 240)).toBe(true);
    expect(merged.tables.every((table) => table.columns[0].note)).toBe(true);
  });
});
