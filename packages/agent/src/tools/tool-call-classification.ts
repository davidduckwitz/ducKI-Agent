/**
 * Pure classification helpers for tool calls (read-only? persists content? self-contained native
 * call? truncated arguments?). Moved out of agent.ts; re-exported from there for existing imports.
 */

/**
 * Read-only tool calls whose result is fully superseded by a later identical call.
 *
 * A coding run reads a file, edits it, and reads it again to check the edit - so the same file
 * lands in the context two or three times, and every later iteration pays for all of those
 * copies again. Only the newest one can possibly be accurate after an edit; the older ones are
 * pure cost AND a correctness hazard, because the model can quote a stale version of a file it
 * has already changed.
 *
 * Restricted to tools that only observe. A `write`, a shell command or an HTTP POST is an EVENT
 * - two identical calls are two things that happened, and collapsing them would rewrite history.
 */
const DEDUPABLE_READ_ONLY_CALLS: Record<string, ReadonlySet<string> | true> = {
  filesystem: new Set(["read", "list", "glob", "grep", "stat", "exists", "outline"]),
  git: new Set(["status", "diff", "log", "branch"]),
  diagnostics: true,
};

/** Metadata shared by synthetic user-role turns that steer the model, not the human-visible chat. */
export function internalPromptMetadata(
  kind: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { ...extra, internal: true, runtimeContext: true, kind };
}

/**
 * True for a call that only observes. Shares DEDUPABLE_READ_ONLY_CALLS with the context
 * de-duplicator on purpose: "safe to collapse an older copy of" and "safe to run while the
 * tool is considered unhealthy" are the same property - the call changes nothing.
 */
export function isReadOnlyToolCall(toolName: string, input: Record<string, unknown>): boolean {
  const allowed = DEDUPABLE_READ_ONLY_CALLS[toolName];
  if (!allowed) return false;
  if (allowed === true) return true;
  return allowed.has(String(input["action"] ?? "").toLowerCase());
}

/**
 * True for a call that would persist a payload the model authored - i.e. one where an
 * incomplete payload means an incomplete artefact on disk.
 *
 * Deliberately narrow: only the filesystem writes. A truncated `shell` command or `grep` is
 * either syntactically broken (and fails loudly) or harmless, whereas a truncated file body
 * lands as a plausible-looking file nobody can tell is cut off.
 */
export function callWouldPersistContent(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName !== "filesystem") return false;
  const action = String(input["action"] ?? "").toLowerCase();
  // "edit"/"edit_lines" persist a model-authored payload (newString / content) exactly like
  // write/append - a cut-off newString would splice a truncated fragment into an otherwise
  // real file just as invisibly as a cut-off write.
  return action === "write" || action === "append" || action === "edit" || action === "edit_lines";
}

/**
 * Exact replays of model-authored file mutations never add information. After the first
 * successful execution they either overwrite the same bytes, append them twice, or make an
 * edit fail because its old text is already gone. Read/test calls remain repeatable because
 * they are legitimate verification after a mutation.
 */
export function toolCallMayOnlySucceedOncePerRun(
  toolName: string,
  input: Record<string, unknown>
): boolean {
  return callWouldPersistContent(toolName, input);
}

/**
 * True when a native (structured) tool call is self-contained — i.e. it already carries
 * whatever content-bearing field its tool+action combination needs, so text extraction from
 * the response body is unnecessary.
 *
 * The canonical case: a native `filesystem(action:"write")` call with a `content` string
 * in its arguments is fully self-contained. The same call WITHOUT `content` (bare action/path)
 * means the model put the file body in a text heredoc instead, and text extraction must
 * pick it up.
 *
 * Tools that never need a content field (reads, lists, shell commands, etc.) are always
 * self-contained — the native arguments are the complete call.
 */
/**
 * Maps tool+action → the field names that carry the action's payload. A native call is
 * "self-contained" when at least one of its listed fields is a non-empty string.
 *
 * Tools not listed here (reads, lists, shell, etc.) are always self-contained because
 * they never need a content-bearing field — the native arguments are the complete call.
 */
const CONTENT_FIELD_MAP: Record<string, Record<string, readonly string[]>> = {
  filesystem: {
    write:      ["content", "contents"],
    append:     ["content", "contents"],
    edit:       ["content", "contents"],
    edit_lines: ["content", "contents"],
  },
  browser: {
    evaluate: ["script"],
  },
  http: {
    post:  ["body"],
    put:   ["body"],
    patch: ["body"],
  },
  memory: {
    add:     ["content"],
    replace: ["content"],
  },
};

export function isSelfContainedNativeCall(
  toolName: string,
  input: Record<string, unknown>
): boolean {
  const action = String(input["action"] ?? "").toLowerCase();
  const fields = CONTENT_FIELD_MAP[toolName]?.[action];
  if (!fields) return true; // not in the map → no content field needed → always self-contained
  return fields.some((field) => {
    const value = input[field];
    if (value == null) return false; // undefined or null
    if (typeof value === "string") return value !== ""; // non-empty string
    if (typeof value === "object") return true; // object (e.g. HTTP body) is always truthy
    if (typeof value === "number" || typeof value === "boolean") return true; // primitives
    return false;
  });
}

/**
 * True when a raw tool-call arguments string is structurally INCOMPLETE - i.e. it ends inside
 * an unterminated string literal or with brackets still open. That is the fingerprint of a
 * response cut off mid-call: the provider stopped emitting (output budget, dropped stream)
 * while the model was still writing the arguments. The repair layers below (jsonrepair etc.)
 * would happily CLOSE the dangling string and hand over whatever had arrived, so a truncated
 * `content` field would be written with success:true whenever the provider's finish_reason
 * doesn't report the cut (common with local backends).
 *
 * The check is deliberately structural, not syntactic: it must NOT fire on complete-but-loose
 * JSON (single quotes, unquoted keys, trailing commas, missing outer braces) - those are
 * repairs, not truncation. It fires only when a quote or a bracket is genuinely left open at
 * the end, which no complete output ever does.
 */
export function isTruncatedJsonTail(raw: string): boolean {
  const text = raw.trim();
  if (text.length === 0) return false;
  let inString = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      if (char === "\\") {
        // Escaped char: the next character is literal, skip it. A lone trailing backslash
        // leaves the string open (i = length), which the inString check below catches.
        i++;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
    }
  }
  return inString || depth > 0;
}

export function buildToolResultDedupeKey(
  toolName: string,
  input: Record<string, unknown>
): string | undefined {
  const allowed = DEDUPABLE_READ_ONLY_CALLS[toolName];
  if (!allowed) return undefined;

  if (allowed !== true) {
    const action = String(input["action"] ?? "").toLowerCase();
    if (!allowed.has(action)) return undefined;
  }

  // Key on the WHOLE input, key-sorted: a read of lines 1-100 and a read of lines 500-600 are
  // different information and must not collapse into one another. Only a byte-identical call
  // is treated as a repeat.
  const normalized = Object.keys(input)
    .filter((key) => input[key] !== undefined)
    .sort()
    .map((key) => `${key}=${JSON.stringify(input[key])}`)
    .join("&");

  return `${toolName}|${normalized}`;
}
