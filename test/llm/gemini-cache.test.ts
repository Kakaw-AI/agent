import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { forgetGeminiCache, geminiCache } from "../../src/llm/gemini-cache.js";
import { invokeStructured } from "../../src/llm/invoke.js";
import { buildSystemMessage, PER_QUESTION_MARK, splitSystemPrompt } from "../../src/llm/langchain.js";
import type { LLMRuntime } from "../../src/llm/types.js";

const PREFIX = `Rules and catalog.\n${"orders(id, total_cents, status)\n".repeat(200)}`;
let keyCounter = 0;
// A fresh key per test keeps the module-level cache map from carrying over.
const gemini = (): LLMRuntime => ({ provider: "google", model: "gemini-test", apiKey: `key-${++keyCounter}` }) as LLMRuntime;

type Call = { url: string; body: Record<string, unknown> };

function fakeFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    const call = { url: String(url), body: JSON.parse(String(init?.body ?? "{}")) };
    calls.push(call);
    return handler(call);
  }));
  return calls;
}

const created = (expireTime = new Date(Date.now() + 600_000).toISOString()) =>
  new Response(JSON.stringify({ name: "cachedContents/abc", model: "models/gemini-test", expireTime }), { status: 200 });

afterEach(() => vi.unstubAllGlobals());

describe("splitSystemPrompt", () => {
  it("splits at the per-question line and keeps the line in the rest", () => {
    expect(splitSystemPrompt(`A\nB\n${PER_QUESTION_MARK}\nchart: none`)).toEqual({ prefix: "A\nB", rest: `${PER_QUESTION_MARK}\nchart: none` });
    expect(splitSystemPrompt("no mark")).toEqual({ prefix: "no mark", rest: "" });
  });

  it("gives Anthropic the prefix as its own cached block", () => {
    const message = buildSystemMessage("anthropic", `stable\n${PER_QUESTION_MARK}\nvolatile`);
    expect(message.content).toEqual([
      { type: "text", text: "stable", cache_control: { type: "ephemeral" } },
      { type: "text", text: `${PER_QUESTION_MARK}\nvolatile` },
    ]);
  });
});

describe("geminiCache", () => {
  it("creates one cache for concurrent calls and reuses it", async () => {
    const calls = fakeFetch(() => created());
    const llm = gemini();
    const [a, b] = await Promise.all([geminiCache(llm, PREFIX), geminiCache(llm, PREFIX)]);
    const c = await geminiCache(llm, PREFIX);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ model: "models/gemini-test", ttl: "600s", systemInstruction: { parts: [{ text: PREFIX }] } });
    expect([a?.name, b?.name, c?.name]).toEqual(["cachedContents/abc", "cachedContents/abc", "cachedContents/abc"]);
  });

  it("skips short prompts and other providers", async () => {
    const calls = fakeFetch(() => created());
    expect(await geminiCache(gemini(), "short")).toBeNull();
    expect(await geminiCache({ ...gemini(), provider: "openai" } as LLMRuntime, PREFIX)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("remembers a refusal instead of asking on every call", async () => {
    const calls = fakeFetch(() => new Response("too small", { status: 400 }));
    const llm = gemini();
    expect(await geminiCache(llm, PREFIX)).toBeNull();
    expect(await geminiCache(llm, PREFIX)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("makes a new cache when the old one is about to expire or was dropped", async () => {
    const calls = fakeFetch(() => created(new Date(Date.now() + 30_000).toISOString()));
    const llm = gemini();
    await geminiCache(llm, PREFIX);
    const second = await geminiCache(llm, PREFIX);
    expect(calls).toHaveLength(2);
    forgetGeminiCache(second!);
    await geminiCache(llm, PREFIX);
    expect(calls).toHaveLength(3);
  });
});

describe("invokeStructured on Gemini", () => {
  it("sends the cache name instead of the system prompt, with the per-question lines in the user turn", async () => {
    const calls = fakeFetch((call) =>
      call.url.includes("cachedContents")
        ? created()
        : new Response(JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: '{"ok":true}' }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 5, totalTokenCount: 5005, cachedContentTokenCount: 4800 },
          }), { status: 200, headers: { "content-type": "application/json" } }),
    );

    const { value, tokenUsage } = await invokeStructured({
      llm: gemini(),
      systemPrompt: `${PREFIX}\n${PER_QUESTION_MARK}\nNo chart.`,
      userPrompt: "How many orders?",
      name: "test",
      schema: z.object({ ok: z.boolean() }),
    });

    const request = calls.find((call) => call.url.includes(":generateContent"))!.body;
    expect(request.cachedContent).toBe("cachedContents/abc");
    expect(request.systemInstruction).toBeUndefined();
    expect(JSON.stringify(request.contents)).toContain(`${PER_QUESTION_MARK}\\nNo chart.\\n\\nHow many orders?`);
    expect(value).toEqual({ ok: true });
    expect(tokenUsage?.cacheReadTokens).toBe(4800);
  });
});
