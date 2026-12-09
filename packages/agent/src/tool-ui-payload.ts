/**
 * Small, size-bounded copies of a tool call's input and result for live UI rows (voice tool
 * chips, the sidebar's Shell tab, file chips). The full input/result is deliberately never put
 * on the event bus - file contents, page HTML or screenshots would flood the socket - so this
 * keeps only primitive fields, truncates strings and drops anything that looks like a blob.
 */

const MAX_KEYS = 24;
const SHORT_LIMIT = 400;
const LONG_LIMIT = 4000;

/** Input fields whose value is file/script content: only their length is forwarded. */
const CONTENT_INPUT_KEYS = new Set(["content", "code", "script", "body", "data", "patch", "newText", "new_string", "old_string", "oldText", "replacement"]);

/** Result fields that carry terminal output: keep the tail, up to LONG_LIMIT. */
const OUTPUT_RESULT_KEYS = new Set(["stdout", "stderr", "output", "combined", "log"]);

function looksLikeBlob(value: string): boolean {
  return value.length > 2000 && !/\s/.test(value.slice(0, 2000));
}

function truncate(value: string, limit: number, keepTail = false): string {
  if (value.length <= limit) return value;
  return keepTail ? `…${value.slice(-limit)}` : `${value.slice(0, limit)}…`;
}

function compactValue(value: unknown, limit: number, keepTail: boolean): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  // Terminal output (keepTail) is never treated as a blob - a long single-token log line is
  // still worth showing; elsewhere a huge whitespace-free string is base64/minified data.
  if (typeof value === "string") return !keepTail && looksLikeBlob(value) ? undefined : truncate(value, limit, keepTail);
  if (Array.isArray(value)) {
    const items = value.slice(0, 10).filter((item) => item === null || ["string", "number", "boolean"].includes(typeof item));
    if (items.length !== Math.min(value.length, 10)) return undefined;
    return items.map((item) => (typeof item === "string" ? truncate(item, 120) : item));
  }
  return undefined;
}

export function compactToolInput(input: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input || typeof input !== "object") return out;
  for (const [key, value] of Object.entries(input)) {
    if (Object.keys(out).length >= MAX_KEYS) break;
    if (CONTENT_INPUT_KEYS.has(key)) {
      if (typeof value === "string") out[`${key}Length`] = value.length;
      continue;
    }
    const compact = compactValue(value, SHORT_LIMIT, false);
    if (compact !== undefined) out[key] = compact;
  }
  return out;
}

export function compactToolResult(data: unknown): Record<string, unknown> | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_KEYS) break;
    const isOutput = OUTPUT_RESULT_KEYS.has(key);
    const compact = compactValue(value, isOutput ? LONG_LIMIT : SHORT_LIMIT, isOutput);
    if (compact !== undefined) out[key] = compact;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
