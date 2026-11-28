import { z } from "zod";
import { invokeStructured } from "../llm/invoke.js";
import type { AgentImproveOverviewRequest, AgentImproveOverviewResponse } from "../types.js";

const OverviewSchema = z.object({ overview: z.string() });

const SYSTEM_PROMPT = [
  "You write the first page of a guide to one database, for a model that will write queries against it.",
  "From the table notes below, write at most 150 words: what the database is for, its main areas, which table to use for each core entity when two look alike, and the conventions that hold across tables (amounts in cents, dates as integers, test rows, status codes).",
  "Plain sentences, no headings or lists. State only what the notes support.",
].join("\n");

/** Writes the book's overview from the finished table pages. */
export async function improveOverview(
  request: AgentImproveOverviewRequest,
  signal?: AbortSignal,
): Promise<AgentImproveOverviewResponse> {
  const pages = request.knowledge.book?.tables ?? [];
  const userPrompt = [
    `Database: ${request.database.label} (${request.database.provider}), ${request.knowledge.tables.length} tables.`,
    ...pages.map((page) =>
      [
        `${page.schemaName ? `${page.schemaName}.` : ""}${page.name}: ${page.purpose}`,
        ...page.caveats.map((caveat) => `  caveat: ${caveat}`),
        ...page.relations.map((relation) => `  joins ${relation.sourceColumn} -> ${relation.targetTable}.${relation.targetColumn}`),
      ].join("\n"),
    ),
  ].join("\n");

  const { value, tokenUsage } = await invokeStructured({
    llm: request.llm,
    systemPrompt: SYSTEM_PROMPT,
    userPrompt,
    name: "improve_overview",
    temperature: 0,
    signal,
    schema: OverviewSchema,
  });
  return { overview: value.overview.trim(), tokenUsage };
}
