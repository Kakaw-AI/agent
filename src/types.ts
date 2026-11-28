/**
 * SQL this data source has already used to answer this exact question,
 * resolved by the backend from query memory. Reusing it skips generation; the
 * agent still re-executes so the data is fresh.
 */
export type AgentExactPlan = {
  memoryId: string;
  sql: string;
};

/** A past question on this source, with the SQL that answered it. */
export type AgentQueryExample = {
  question: string;
  sql: string;
};

/** Everything the backend retrieved for this turn. */
export type AgentRetrievalContext = {
  exactPlan?: AgentExactPlan;
  /**
   * Verified question/SQL pairs from this database's own history, injected as
   * few-shot examples. They live in the user message, never the system prompt,
   * so the cacheable schema-catalog prefix stays byte-identical.
   */
  examples?: AgentQueryExample[];
};

export type DatabaseCatalogColumn = {
  name: string;
  dataType: string;
  isNullable: boolean;
  isPrimaryKey: boolean;
  ordinalPosition: number;
  sampleValues?: unknown[];
  /** What the column means, from the knowledge book. Set by `withBook`, never stored. */
  note?: string;
};

export type DatabaseCatalogIndex = {
  name: string;
  columns: string[];
  isUnique: boolean;
  isPrimary: boolean;
};

export type DatabaseCatalogForeignKey = {
  constraintName?: string | null;
  sourceColumn: string;
  targetTable: string;
  targetSchema?: string | null;
  targetColumn: string;
  onUpdate?: string | null;
  onDelete?: string | null;
  /** Found by the Improver and checked against the data, not declared in the schema. */
  inferred?: boolean;
};

export type DatabaseCatalogTable = {
  schemaName?: string | null;
  name: string;
  rowCount?: number | null;
  columns: DatabaseCatalogColumn[];
  /**
   * Set by introspection and folded into the schema fingerprint. The backend
   * does not store indexes, so tables arriving on a run request have none.
   */
  indexes?: DatabaseCatalogIndex[];
  foreignKeys: DatabaseCatalogForeignKey[];
  /** What the table holds and what to watch for, from the knowledge book. Set by `withBook`. */
  note?: string;
};

/** A join the Improver proposed and a query confirmed. */
export type BookRelation = {
  sourceColumn: string;
  targetSchema?: string | null;
  targetTable: string;
  targetColumn: string;
  /** Share of sampled source values found in the target, 0 to 1. */
  matchRate: number;
};

/** One table's page in the knowledge book. */
export type BookTablePage = {
  schemaName?: string | null;
  name: string;
  purpose: string;
  caveats: string[];
  columns: Array<{ name: string; meaning: string }>;
  relations: BookRelation[];
  exampleQuestions: string[];
};

/** What the Improver learned about a database, sent with every run once it exists. */
export type DatabaseBook = {
  overview?: string;
  tables: BookTablePage[];
};

export type DatabaseKnowledgeRuntime = {
  schemaFingerprint: string | null;
  summary: string;
  tables: DatabaseCatalogTable[];
  book?: DatabaseBook;
};

export type AgentDatabaseRuntime = {
  sourceId: string;
  provider: "postgresql" | "sqlite" | "mongodb";
  label: string;
  schemaFingerprint?: string;
  connectionString?: string;
  // R2 object key (stable per upload) used to cache the materialized file, plus
  // a short-lived presigned GET URL the agent downloads from on a cache miss.
  sqliteObjectKey?: string;
  sqliteDownloadUrl?: string;
  sqliteOriginalFilename?: string;
};

export type AgentHistoryMessage = {
  role: "user" | "assistant" | "system";
  content: string;
  rows?: Array<Record<string, unknown>>;
  columns?: string[];
  /** The SQL behind an assistant turn, so follow-ups build on the real query. */
  sql?: string;
};

export type AgentLlmRuntime = {
  connectionId: string;
  provider: "openai" | "openrouter" | "anthropic" | "google" | "ollama" | "lm-studio";
  model: string;
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  /** User turned thinking off in the chat bar; the SQL draft then thinks briefly too. */
  disableThinking?: boolean;
};

export type AgentRunRequest = {
  requestId: string;
  conversationId: string;
  userId: string;
  messageId: string;
  message: string;
  history: AgentHistoryMessage[];
  database: AgentDatabaseRuntime;
  knowledge: DatabaseKnowledgeRuntime;
  llm: AgentLlmRuntime;
  retrieval?: AgentRetrievalContext;
  /** The conversation still has its placeholder title; name it from this message. */
  generateTitle?: boolean;
};

export type AgentSyncRequest = {
  requestId: string;
  userId: string;
  database: AgentDatabaseRuntime;
};

export type AgentSyncResponse = {
  sourceId: string;
  status: "READY" | "FAILED";
  schemaFingerprint: string;
  syncedAt: string;
  syncMetadata: Record<string, unknown>;
  catalog: {
    tables: DatabaseCatalogTable[];
  };
  error?: string;
};

export type AgentImproveTableRequest = {
  requestId: string;
  database: AgentDatabaseRuntime;
  llm: AgentLlmRuntime;
  /** The synced catalog: the table to read, and the others it may join. */
  knowledge: DatabaseKnowledgeRuntime;
  table: { schemaName?: string | null; name: string };
};

export type AgentImproveTableResponse = {
  page: BookTablePage;
  tokenUsage: TokenUsage | null;
};

export type AgentImproveOverviewRequest = {
  requestId: string;
  database: AgentDatabaseRuntime;
  llm: AgentLlmRuntime;
  /** Carries the finished table pages in `book.tables`. */
  knowledge: DatabaseKnowledgeRuntime;
};

export type AgentImproveOverviewResponse = {
  overview: string;
  tokenUsage: TokenUsage | null;
};

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /**
   * Prompt-cache accounting. Without these, cache effectiveness is invisible
   * and there is no way to tell whether the cacheable system prefix is actually
   * being reused.
   */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Hidden thinking, already counted in outputTokens. */
  reasoningTokens?: number;
};

export type VisualizationRequest = {
  categoryFields: string[];
  metricField: string | null;
  seriesField: string | null;
  groupField: string | null;
  networkViewRequested: boolean;
};

export type VisualizationRequestInput = {
  categoryFields?: Array<unknown> | string | null;
  metricField?: string | null;
  seriesField?: string | null;
  groupField?: string | null;
  networkViewRequested?: boolean;
};

export type VisualizationCapabilityKind =
  | "simple_xy_chart"
  | "grouped_bar"
  | "stacked_bar"
  | "network_graph"
  | "unsupported_needs_narrowing";

export type VisualizationCapabilityDecision = {
  kind: VisualizationCapabilityKind;
  supported: boolean;
  reason: string | null;
  requestedCategoryFields: string[];
  metricField: string | null;
  seriesField: string | null;
  groupField: string | null;
  networkViewRequested: boolean;
};

export type VisualizationValidationStatus = "pending" | "valid" | "invalid" | "narrowed";

export type VisualizationValidationResult = {
  status: VisualizationValidationStatus;
  errors: string[];
  narrowedFrom: string[];
  droppedFields: string[];
};

export type VisualizationOutcome = {
  request: VisualizationRequest;
  capabilityDecision: VisualizationCapabilityDecision | null;
  validation: VisualizationValidationResult | null;
  narrowingReason: string | null;
};

export type TraceAnalyticsOutcome =
  | "failed"
  | "no_rows"
  | "narrowed"
  | "chart_rendered"
  | "completed_text"
  /** The agent asked the user to choose between readings instead of guessing. */
  | "clarification";

export type VisualizationChartSpecBase = {
  kind: "bar" | "line" | "pie" | "scatter" | "histogram" | "hbar" | "bubble" | "combo" | "heatmap" | "network";
  title?: string;
  xField: string;
  yField: string;
  xLabel: string;
  yLabel: string;
  data: Array<Record<string, unknown>>;
  seriesField?: string | null;
  stacked?: boolean;
  legendLabel?: string | null;
  validation?: VisualizationValidationResult | null;
  visualization?: VisualizationOutcome | null;
};

export type VisualizationChartSpec = VisualizationChartSpecBase & Record<string, unknown>;

export type AgentStreamEvent =
  | { type: "message_started"; data: { messageId: string } }
  | { type: "agent_step"; data: { text: string; at?: string } }
  /**
   * Incremental answer text. The backend accumulates these into the assistant
   * message and the frontend renders them as they arrive.
   */
  | { type: "message_delta"; data: { messageId: string; delta: string } }
  | { type: "sql_generated"; data: { sql: string } }
  | {
      type: "sql_result";
      data: {
        rowCount: number;
        columns: string[];
        rows: Array<Record<string, unknown>>;
      };
    }
  | {
      type: "chart_generated";
      data: {
        chartType: string;
        title?: string;
        spec: VisualizationChartSpec;
        visualizationOutcome?: VisualizationOutcome | null;
      };
    }
  | {
      type: "message_completed";
      data: {
        messageId: string;
        content: string;
        tokenUsage?: TokenUsage;
        visualizationOutcome?: VisualizationOutcome | null;
        analyticsOutcome?: TraceAnalyticsOutcome;
      };
    }
  | {
      type: "suggestions_generated";
      data: { messageId: string; suggestions: string[] };
    }
  | { type: "title_generated"; data: { title: string } }
  | { type: "web_sources"; data: { sources: Array<{ title: string; url: string }> } }
  | {
      type: "agent_trace";
      data: {
        steps: Array<{ text: string; at: string }>;
        toolCalls: Array<Record<string, unknown>>;
      repairHistory: Array<Record<string, unknown>>;
      cacheKey?: string;
      cacheHit?: boolean;
      chartSpec?: VisualizationChartSpec | null;
      visualizationOutcome?: VisualizationOutcome | null;
      analyticsOutcome?: TraceAnalyticsOutcome;
      rowCount?: number;
      /**
       * The question actually answered. Differs from the user's text for a
       * follow-up, and is what query memory should be keyed on.
       */
      standaloneQuestion?: string;
    };
  }
  | {
      type: "message_failed";
      data: {
        messageId: string;
        error: string;
        errorInfo?: Record<string, unknown>;
      };
    };
