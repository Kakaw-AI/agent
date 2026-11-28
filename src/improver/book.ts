import type { BookTablePage, DatabaseCatalogTable, DatabaseKnowledgeRuntime } from "../types.js";

/**
 * Prompt budget for the book, on top of the catalog. A 37-collection MongoDB
 * book carried 666 column notes (63k characters) and tripled the prompt to
 * 39k tokens, which pushed a Gemini rewrite past the model timeout. Table
 * notes come first, then column notes one per table in turn, so every table
 * keeps its most important note before any table gets a second.
 */
const BOOK_BUDGET_CHARS = 24_000;
const MAX_TABLE_NOTE_CHARS = 240;
const MAX_COLUMN_NOTE_CHARS = 100;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
const keyOf = (schemaName: string | null | undefined, name: string) => `${schemaName ?? ""}.${name}`.toLowerCase();

/** Which notes fit the budget: table key -> table note, and table key -> column name -> note. */
function selectNotes(pages: BookTablePage[]) {
  let used = 0;
  const tableNotes = new Map<string, string>();
  for (const page of pages) {
    const note = clip([page.purpose, ...page.caveats].filter(Boolean).join(" "), MAX_TABLE_NOTE_CHARS);
    if (note && used + note.length <= BOOK_BUDGET_CHARS) {
      tableNotes.set(keyOf(page.schemaName, page.name), note);
      used += note.length;
    }
  }

  const columnNotes = new Map<string, Map<string, string>>();
  const queues = pages.map((page) => ({ key: keyOf(page.schemaName, page.name), columns: [...page.columns] }));
  let added = true;
  while (added) {
    added = false;
    for (const queue of queues) {
      const column = queue.columns.shift();
      if (!column) continue;
      const note = clip(column.meaning, MAX_COLUMN_NOTE_CHARS);
      if (used + note.length > BOOK_BUDGET_CHARS) continue;
      if (!columnNotes.has(queue.key)) columnNotes.set(queue.key, new Map());
      columnNotes.get(queue.key)!.set(column.name.toLowerCase(), note);
      used += note.length;
      added = true;
    }
  }
  return { tableNotes, columnNotes };
}

/**
 * Folds the knowledge book into the catalog every prompt already renders:
 * a note per table and column, within a budget, and the joins the Improver
 * confirmed as extra relationships. Done once at the start of a run, so the
 * SQL prompt, the reviewer, the schema index and the repairs all see the
 * same catalog.
 *
 * The result is the same for every question on a database, so the catalog
 * stays one cacheable prompt prefix.
 */
export function withBook(knowledge: DatabaseKnowledgeRuntime): DatabaseKnowledgeRuntime {
  const book = knowledge.book;
  if (!book || book.tables.length === 0) return knowledge;

  const pages = new Map(book.tables.map((page) => [keyOf(page.schemaName, page.name), page]));
  const { tableNotes, columnNotes } = selectNotes(
    knowledge.tables.map((table) => pages.get(keyOf(table.schemaName, table.name))).filter((page): page is BookTablePage => !!page),
  );

  const tables = knowledge.tables.map((table): DatabaseCatalogTable => {
    const key = keyOf(table.schemaName, table.name);
    const page = pages.get(key);
    if (!page) return table;
    const notes = columnNotes.get(key);
    const declared = new Set(table.foreignKeys.map((fk) => fk.sourceColumn.toLowerCase()));
    return {
      ...table,
      ...(tableNotes.has(key) ? { note: tableNotes.get(key) } : {}),
      columns: table.columns.map((column) => {
        const note = notes?.get(column.name.toLowerCase());
        return note ? { ...column, note } : column;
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
