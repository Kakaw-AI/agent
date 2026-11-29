import { createHash } from "node:crypto";
import type { LLMRuntime } from "./types.js";

/**
 * Gemini's explicit prompt cache. Its implicit cache is best effort: two
 * questions five minutes apart on the same catalog both read 0 cached tokens.
 * An explicit cache always hits and bills the cached prefix at a fraction of
 * new input, plus storage per hour while it lives.
 *
 * One cache per (API key, model, prompt prefix), kept TTL_SECONDS and made
 * again on the first call after that. A prefix Gemini refuses (under the
 * model's minimum size, or a model without caching) is remembered for a while
 * and sent the normal way.
 */
const API = "https://generativelanguage.googleapis.com/v1beta";
const TTL_SECONDS = 600;
/** Remake a cache this close to expiry, so a call never lands on a dead one. */
const RENEW_MARGIN_MS = 60_000;
/** Below about 1,000 tokens no Gemini model caches. */
const MIN_PREFIX_CHARS = 4_000;
const REFUSED_MS = 60 * 60_000;
const UNAVAILABLE_MS = 60_000;
const MAX_ENTRIES = 64;

export type GeminiCache = { key: string; name: string; model: string };
type Entry = { name: string; model: string; expiresAt: number } | { retryAt: number };

const entries = new Map<string, Promise<Entry>>();

const isLive = (entry: Entry, now: number) =>
  "name" in entry ? entry.expiresAt - RENEW_MARGIN_MS > now : entry.retryAt > now;

async function create(llm: LLMRuntime, prefix: string): Promise<Entry> {
  const model = llm.model.startsWith("models/") ? llm.model : `models/${llm.model}`;
  try {
    const response = await fetch(`${API}/cachedContents`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": llm.apiKey ?? "" },
      body: JSON.stringify({ model, systemInstruction: { parts: [{ text: prefix }] }, ttl: `${TTL_SECONDS}s` }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 200);
      console.warn(`[llm] Gemini did not cache the prompt (${response.status}): ${detail}`);
      // 4xx is about this prefix or model and will not change; 429 and 5xx pass.
      const lasting = response.status >= 400 && response.status < 500 && response.status !== 429;
      return { retryAt: Date.now() + (lasting ? REFUSED_MS : UNAVAILABLE_MS) };
    }
    const body = (await response.json()) as { name: string; model: string; expireTime?: string };
    const expiresAt = body.expireTime ? Date.parse(body.expireTime) : Date.now() + TTL_SECONDS * 1000;
    return { name: body.name, model: body.model, expiresAt };
  } catch (error) {
    console.warn(`[llm] Gemini cache request failed: ${(error as Error).message}`);
    return { retryAt: Date.now() + UNAVAILABLE_MS };
  }
}

/** The cache for this system-prompt prefix, made on first use; null to send the prompt normally. */
export async function geminiCache(llm: LLMRuntime, prefix: string): Promise<GeminiCache | null> {
  if (llm.provider !== "google" || !llm.apiKey || prefix.length < MIN_PREFIX_CHARS) return null;

  const key = createHash("sha256").update(`${llm.apiKey}\0${llm.model}\0${prefix}`).digest("hex");
  const pending = entries.get(key);
  let entry = pending ? await pending : null;
  if (!entry || !isLive(entry, Date.now())) {
    // Concurrent calls share one creation.
    const created = entries.get(key) === pending ? create(llm, prefix) : entries.get(key)!;
    entries.delete(key);
    entries.set(key, created);
    while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    entry = await created;
  }
  return "name" in entry ? { key, name: entry.name, model: entry.model } : null;
}

/** Drops a cache Gemini no longer serves (deleted or expired early). */
export function forgetGeminiCache(cache: GeminiCache) {
  entries.delete(cache.key);
}
