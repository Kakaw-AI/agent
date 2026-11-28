import type { DatabaseCatalogTable, DatabaseKnowledgeRuntime } from "../types.js";

const MAX_NOTE_CHARS = 160;
const clip = (text: string) => (text.length > MAX_NOTE_CHARS ? `${text.slice(0, MAX_NOTE_CHARS - 3)}...` : text);
const keyOf = (schemaName: string | null | undefined, name: string) => `${schemaName ?? ""}.${name}`.toLowerCase();

/**
 * Folds the knowledge book into the catalog every prompt already renders:
 * a note per table and column, and the joins the Improver confirmed as extra
 * relationships. Done once at the start of a run, so the SQL prompt, the
 * reviewer, the schema index and the repairs all see the same catalog.
 *
 * The result is the same for every question on a database, so the catalog
 * stays one cacheable prompt prefix.
 */
export function withBook(knowledge: DatabaseKnowledgeRuntime): DatabaseKnowledgeRuntime {
  const book = knowledge.book;
  if (!book || book.tables.length === 0) return knowledge;

  const pages = new Map(book.tables.map((page) => [keyOf(page.schemaName, page.name), page]));
  const tables = knowledge.tables.map((table): DatabaseCatalogTable => {
    const page = pages.get(keyOf(table.schemaName, table.name));
    if (!page) return table;
    const meanings = new Map(page.columns.map((column) => [column.name.toLowerCase(), column.meaning]));
    const declared = new Set(table.foreignKeys.map((fk) => fk.sourceColumn.toLowerCase()));
    return {
      ...table,
      note: [page.purpose, ...page.caveats].filter(Boolean).join(" "),
      columns: table.columns.map((column) => {
        const meaning = meanings.get(column.name.toLowerCase());
        return meaning ? { ...column, note: clip(meaning) } : column;
      }),
      foreignKeys: [
        ...table.foreignKeys,
        ...page.relations
          .filter((relation) => !declared.has(relation.sourceColumn.toLowerCase()))
          .map((relation) => ({
            sourceColumn: relation.sourceColumn,
            targetSchema: relation.targetSchema ?? null,
            targetTable: relation.targetTable,
            targetColumn: relation.targetColumn,
            inferred: true,
          })),
      ],
    };
  });

  const summary = [knowledge.summary, book.overview].filter(Boolean).join("\n");
  return { ...knowledge, summary, tables };
}
