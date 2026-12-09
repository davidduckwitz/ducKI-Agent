import { jsonrepair } from "jsonrepair";
import type { Logger } from "@ducki/logger";
import type { ToolCall } from "@ducki/shared";
import { extractFileContent } from "@ducki/tools";
import { isTruncatedJsonTail } from "../tools/tool-call-classification.js";

/**
 * Parses tool calls out of model text: the `[TOOL:name({...})]` JSON form, the heredoc block
 * form (`[TOOL:filesystem action=write path=x] ... [/TOOL]`), Hermes/ChatML markers and the many
 * loose/broken variants small models emit, plus native (structured) tool calls.
 *
 * Moved verbatim out of agent.ts. The only collaborator it needs from the Agent is tool-name
 * resolution (aliases, skill-as-tool redirects), injected as `resolveToolNameAndInput`.
 */
export interface ToolCallParserDeps {
  logger: Logger;
  resolveToolNameAndInput: (
    toolName: string,
    input: Record<string, unknown>
  ) => { toolName: string; input: Record<string, unknown> };
}

export class ToolCallParser {
  private readonly logger: Logger;

  constructor(private readonly deps: ToolCallParserDeps) {
    this.logger = deps.logger;
  }

  private resolveToolNameAndInput(
    toolName: string,
    input: Record<string, unknown>
  ): { toolName: string; input: Record<string, unknown> } {
    return this.deps.resolveToolNameAndInput(toolName, input);
  }

  normalizeToolCallText(value: string): string {
    return value
      // Decode Hermes quote markers
      .replaceAll('<|"|>', '"')
      .replaceAll("<|'|>", "'")
      // Normalize quoted keys back to quoted keys (for JSON compatibility)
      // Keep both quoted and unquoted as-is to support loose JSON parsing
      .trim();
  }

  /**
   * Escapes raw control characters (newline, carriage return, tab) that appear *inside*
   * double-quoted string literals, converting them to their JSON escape sequences
   * (`\n`, `\r`, `\t`). Control characters outside strings (formatting between tokens)
   * are left untouched. String state honours backslash escaping so an already-escaped
   * `\"` does not prematurely close a string and a literal `\\` is not misread.
   *
   * This exists because local models routinely put real line breaks into large string
   * values (typically a write_file `content`) instead of `\n`, which makes JSON.parse
   * reject the payload even when it is otherwise complete and balanced.
   */
  escapeControlCharsInStrings(text: string): string {
    let out = "";
    let inString = false;
    let pendingBackslash = false;
    // The only characters JSON allows directly after a backslash. Anything else - most
    // commonly a Windows path like "C:\projekte\..." emitted with un-escaped backslashes -
    // is invalid JSON that jsonrepair's own invalid-escape recovery silently DROPS (backslash
    // and all), corrupting the value instead of failing loudly. Doubling the backslash here
    // turns it into a valid `\\x` escape that decodes back to a literal backslash + x, so the
    // path (or any other backslash-heavy value) survives intact.
    const validEscapeChars = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);

    for (let i = 0; i < text.length; i++) {
      const char = text[i] ?? "";

      if (inString) {
        if (pendingBackslash) {
          pendingBackslash = false;
          out += validEscapeChars.has(char) ? `\\${char}` : `\\\\${char}`;
          continue;
        }
        if (char === "\\") {
          pendingBackslash = true;
          continue;
        }
        if (char === '"') {
          out += char;
          inString = false;
          continue;
        }
        if (char === "\n") { out += "\\n"; continue; }
        if (char === "\r") { out += "\\r"; continue; }
        if (char === "\t") { out += "\\t"; continue; }
        out += char;
        continue;
      }

      if (char === '"') {
        inString = true;
      }
      out += char;
    }

    // A lone trailing backslash (truncated mid-escape) - preserve it literally rather than
    // dropping it silently.
    if (pendingBackslash) out += "\\\\";

    return out;
  }

  parseHermesArgs(rawArgs: string): Record<string, unknown> | undefined {
    const source = rawArgs.trim();
    if (!source) return {};

    const out: Record<string, unknown> = {};
    let i = 0;

    const decodeTokenQuotes = (value: string): string =>
      value.replaceAll('<|"|>', '"').replaceAll("<|'|>", "'");

    const skipWs = () => {
      while (i < source.length && /\s/.test(source[i] ?? "")) i++;
    };

    const peekChar = (): string | undefined => source[i];

    const readKey = (): string | undefined => {
      skipWs();
      const start = i;
      // Support both quoted and unquoted keys
      if ((source[i] ?? "") === '"') {
        i++; // skip opening quote
        while (i < source.length && source[i] !== '"') {
          if (source[i] === "\\" && i + 1 < source.length) i++; // skip escape
          i++;
        }
        if (source[i] === '"') i++; // skip closing quote
        return source.slice(start + 1, i - 1);
      }

      // Unquoted key: alphanumeric, underscore, hyphen
      while (i < source.length && /[A-Za-z0-9_\-]/.test(source[i] ?? "")) i++;
      const key = source.slice(start, i).trim();
      return key.length > 0 ? key : undefined;
    };

    const readDelimitedValue = (delimiter: string): string | undefined => {
      if (!source.startsWith(delimiter, i)) return undefined;
      i += delimiter.length;

      let searchFrom = i;
      while (searchFrom < source.length) {
        const end = source.indexOf(delimiter, searchFrom);
        if (end < 0) return undefined;

        const remainder = source.slice(end + delimiter.length).trimStart();
        if (remainder.length === 0 || remainder.startsWith(",") || remainder.startsWith("}")) {
          const value = source.slice(i, end);
          i = end + delimiter.length;
          return decodeTokenQuotes(value);
        }

        searchFrom = end + delimiter.length;
      }

      return undefined;
    };

    const readValue = (): unknown => {
      skipWs();
      const ch = peekChar();

      // Try Hermes-encoded quotes first
      const hermesQuoted = readDelimitedValue('<|"|>');
      if (hermesQuoted !== undefined) return hermesQuoted;

      const singleHermesQuoted = readDelimitedValue("<|'|>");
      if (singleHermesQuoted !== undefined) return singleHermesQuoted;

      // An unescaped quote only really ends the value if what follows looks like the call
      // actually continuing (a separator or closer) - otherwise it's almost certainly a raw,
      // unescaped quote INSIDE the value itself. This matters enormously for a `content` field
      // holding HTML/JSX: `<meta charset="UTF-8">` is packed with literal `"..."` attribute
      // values the model never escapes as `\"` (it's writing markup, not authoring a JSON
      // string by hand). Stopping at the very first one truncated `content` after a few dozen
      // characters and left everything past it - dozens of subsequent HTML attributes - to be
      // misread as more top-level `key: value` pairs, silently destroying the call (including
      // the `action`/`path` keys that came before `content` in the object). Mirrors the same
      // lookahead `readDelimitedValue` above already uses for Hermes-token-quoted values.
      const looksLikeValueEnd = (afterQuote: number): boolean => {
        const remainder = source.slice(afterQuote).trimStart();
        return (
          remainder.length === 0 ||
          remainder.startsWith(",") ||
          remainder.startsWith("}") ||
          remainder.startsWith(")") ||
          remainder.startsWith("]")
        );
      };

      // Try regular double quotes
      if (ch === '"') {
        i++;
        let value = "";
        while (i < source.length) {
          const c = source[i] ?? "";
          if (c === '"') {
            if (!looksLikeValueEnd(i + 1)) {
              // A raw quote inside the value (e.g. an HTML attribute) - keep it literally.
              value += c;
              i++;
              continue;
            }
            i++;
            break;
          }
          if (c === "\\" && i + 1 < source.length) {
            // Translate JSON-style escapes to their real character - \", \', \\ keep the
            // literal next char (correct as-is), but \n \t \r were being handled the same
            // way, i.e. the backslash was just dropped and the bare letter "n"/"t"/"r" kept
            // literally instead of becoming an actual newline/tab/CR. That silently mangled
            // any multi-line content that fell through every other JSON.parse-based repair
            // attempt and only got salvaged by this last-resort hand-rolled parser.
            const next = source[i + 1] ?? "";
            value += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
            i += 2;
            continue;
          }
          value += c;
          i++;
        }
        return decodeTokenQuotes(value);
      }

      // Try single quotes
      if (ch === "'") {
        i++;
        let value = "";
        while (i < source.length) {
          const c = source[i] ?? "";
          if (c === "'") {
            if (!looksLikeValueEnd(i + 1)) {
              value += c;
              i++;
              continue;
            }
            i++;
            break;
          }
          if (c === "\\" && i + 1 < source.length) {
            // Translate JSON-style escapes to their real character - \", \', \\ keep the
            // literal next char (correct as-is), but \n \t \r were being handled the same
            // way, i.e. the backslash was just dropped and the bare letter "n"/"t"/"r" kept
            // literally instead of becoming an actual newline/tab/CR. That silently mangled
            // any multi-line content that fell through every other JSON.parse-based repair
            // attempt and only got salvaged by this last-resort hand-rolled parser.
            const next = source[i + 1] ?? "";
            value += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
            i += 2;
            continue;
          }
          value += c;
          i++;
        }
        return decodeTokenQuotes(value);
      }

      // Try boolean/null/number literals
      if (source.startsWith("true", i)) {
        i += 4;
        return true;
      }
      if (source.startsWith("false", i)) {
        i += 5;
        return false;
      }
      if (source.startsWith("null", i)) {
        i += 4;
        return null;
      }

      // Read unquoted value (number or bare string)
      const start = i;
      while (i < source.length && !/[,}]/.test(source[i] ?? "")) i++;
      const raw = source.slice(start, i).trim();

      if (raw.length === 0) return undefined;

      const asNum = Number(raw);
      if (!Number.isNaN(asNum) && /^-?\d+(\.\d+)?$/.test(raw)) return asNum;

      return decodeTokenQuotes(raw);
    };

    // Main parsing loop
    while (i < source.length) {
      skipWs();
      if (i >= source.length || peekChar() === "}") break;

      const key = readKey();
      if (!key) break;

      skipWs();
      const sep = peekChar();
      if (sep !== ":" && sep !== "=") break; // Allow both : and = as separators
      i++; // skip separator

      const value = readValue();
      out[key] = value;

      skipWs();
      if (peekChar() === ",") {
        i++;
      }
    }

    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** Check if braces/brackets/parens are balanced (not inside a string) in text.
   *  Used to decide if a newline in Hermes payload is truly a terminator or just prose.
   */
  isBracketBalanced(text: string): boolean {
    let depth = 0;
    let inString = false;

    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      const prevChar = i > 0 ? text[i - 1] : "";

      if (char === '"' && prevChar !== "\\") {
        inString = !inString;
      }

      if (!inString) {
        if (char === "{" || char === "[" || char === "(") depth++;
        if (char === "}" || char === "]" || char === ")") depth--;
      }
    }

    return depth === 0;
  }

  extractHermesCall(response: string): { toolName: string; args: string } | undefined {
    // Support multiple Hermes/ChatML markers: <|tool_call>call:, <|tool_call>, or variations
    const markers = ["<|tool_call>call:", "<|tool_call>", "<|im_function>"];
    let start = -1;
    let marker = "";

    for (const m of markers) {
      const idx = response.indexOf(m);
      if (idx >= 0 && (start < 0 || idx < start)) {
        start = idx;
        marker = m;
      }
    }

    if (start < 0) return undefined;

    const afterStart = response.slice(start + marker.length);

    // Find explicit end markers first
    const explicitEnds = ["<|tool_call|>", "<|/tool_call|>", "<tool_call/>"];
    let end = -1;
    for (const m of explicitEnds) {
      const idx = afterStart.indexOf(m);
      if (idx >= 0 && (end < 0 || idx < end)) end = idx;
    }

    // If no explicit marker, use newline only if brackets are balanced
    // (else a `\n` inside a JSON string cuts the payload early)
    if (end < 0) {
      const newlineIdx = afterStart.indexOf("\n");
      if (newlineIdx >= 0) {
        const upToNewline = afterStart.slice(0, newlineIdx);
        if (this.isBracketBalanced(upToNewline)) {
          end = newlineIdx;
        } else {
          // Brackets unbalanced at first \n, keep going
          end = afterStart.length;
        }
      } else {
        end = afterStart.length;
      }
    }

    const callBody = afterStart.slice(0, end).trim();

    // Match: toolName({"json": "value"}) or toolName{...}
    const parenMatch = callBody.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*\(([\s\S]*?)\)\s*$/);
    if (parenMatch?.[1]) {
      const toolName = parenMatch[1].trim();
      const rawArgs = (parenMatch[2] ?? "").trim();
      const args = rawArgs.startsWith("{") && rawArgs.endsWith("}")
        ? rawArgs.slice(1, -1)
        : rawArgs;
      return { toolName, args };
    }

    // Match: toolName{"json": "value"}
    const braceMatch = callBody.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*(\{[\s\S]*\})\s*$/);
    if (braceMatch?.[1]) {
      const toolName = braceMatch[1].trim();
      const rawJson = braceMatch[2] ?? "{}";
      const args = rawJson.startsWith("{") && rawJson.endsWith("}")
        ? rawJson.slice(1, -1)
        : rawJson;
      return { toolName, args };
    }

    // Fallback: extract the tool name (leading identifier before "(" or "{") and everything
    // from the first "{" onward as args. Works even when the brackets NEVER close - a
    // truncated tool call (token limit) still yields the partial args, which the downstream
    // repair (closeUnbalancedBrackets/parseLooseObject) can then salvage. Without this a
    // cut-off call was silently dropped.
    const firstBrace = callBody.indexOf("{");
    if (firstBrace < 0) return undefined;

    const nameMatch = callBody.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*[({]/);
    const toolName = (nameMatch?.[1] ?? callBody.slice(0, firstBrace).trim()).trim();
    if (!toolName || !/^[A-Za-z_][A-Za-z0-9_\-]*$/.test(toolName)) return undefined;

    const lastBrace = callBody.lastIndexOf("}");
    const args = lastBrace > firstBrace
      ? callBody.slice(firstBrace + 1, lastBrace)
      : callBody.slice(firstBrace + 1); // unclosed -> take the rest of the string
    return { toolName, args };
  }

  /** Models frequently wrap the real arguments in a single {"json": {...}} or {"args": {...}}
   *  envelope. jsonrepair happily returns that wrapper as a valid object, so unwrap it here -
   *  a one-key object whose only key is "json"/"args" and whose value is an object is always
   *  the envelope mistake, never a genuine argument set. */
  unwrapArgsWrapper(obj: Record<string, unknown>): Record<string, unknown> {
    const keys = Object.keys(obj);
    if (keys.length === 1 && (keys[0] === "json" || keys[0] === "args")) {
      const inner = obj[keys[0]];
      if (inner && typeof inner === "object" && !Array.isArray(inner)) {
        return inner as Record<string, unknown>;
      }
    }
    return obj;
  }

  /**
   * Parses tool-call arguments and marks the result when the RAW string is structurally
   * truncated (see isTruncatedJsonTail). The marker (`__argsTruncated`) is consumed by the
   * run loop's write guard, which refuses to persist a call whose arguments were cut off
   * mid-JSON - even when the provider's finish_reason fails to report the cut. The raw
   * string is scanned, not the repaired one: a repair that closed a dangling string is
   * exactly the case the marker must catch.
   */
  parseLooseObject(text: string): Record<string, unknown> | undefined {
    const parsed = this.parseLooseObjectRaw(text);
    if (parsed && isTruncatedJsonTail(text)) {
      parsed["__argsTruncated"] = true;
    }
    return parsed;
  }

  parseLooseObjectRaw(text: string): Record<string, unknown> | undefined {
    const normalized = this.normalizeToolCallText(text);
    if (!normalized || normalized.trim().length === 0) return {};

    // Local models frequently emit raw newlines/tabs inside string values (e.g. a
    // write_file `content` with real line breaks instead of `\n`). Standard JSON.parse
    // rejects unescaped control characters inside a string literal, so escape them
    // before any parse attempt - otherwise a perfectly complete, well-formed-looking
    // payload still fails to parse and the whole tool call is silently dropped.
    const escaped = this.escapeControlCharsInStrings(normalized);
    const candidate = escaped.startsWith("{") ? escaped : `{${escaped}}`;

    // First attempt: Try parsing as-is (might already be valid JSON)
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return this.unwrapArgsWrapper(parsed as Record<string, unknown>);
      }
    } catch {
      // Will try fixes below
    }

    // Primary repair: the jsonrepair library is purpose-built for broken/partial
    // JSON from LLMs — missing brackets, wrong terminators, unescaped control chars,
    // single quotes, unquoted keys, truncation. It handles the bulk of malformed
    // tool calls; the hand-rolled fixes below remain as a backup for anything it
    // can't salvage. Runs on the pre-control-char-escaped text so it never has to
    // guess about raw newlines inside string values.
    try {
      const parsed = JSON.parse(jsonrepair(candidate));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.logger.debug("[PARSER] Repaired tool call JSON via jsonrepair");
        return this.unwrapArgsWrapper(parsed as Record<string, unknown>);
      }
    } catch {
      // jsonrepair couldn't salvage it — fall through to the hand-rolled fixes.
    }

    // Recover `func({...}, "key": val)` where args after the object are loose pairs
    // (jsonrepair turns that into an array, which we reject). Merge them into the
    // object, then parse (jsonrepair handles any remaining minor breakage).
    const mergedPairs = this.mergeTrailingPairsIntoObject(candidate);
    if (mergedPairs) {
      for (const attempt of [mergedPairs, () => jsonrepair(mergedPairs)]) {
        try {
          const text = typeof attempt === "function" ? attempt() : attempt;
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            this.logger.debug("[PARSER] Merged loose trailing pairs into tool call object");
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Try the next form / fall through.
        }
      }
    }

    // Local models routinely truncate the JSON one character early - almost always the
    // final `}` right before the [TOOL:...] call's own closing `)]`, e.g.
    // {"command": "..."} emitted as {"command": "...". Close off exactly the brackets that
    // were actually left open before falling through to the looser fixes below - if that
    // still doesn't produce valid JSON (or the string itself was left unterminated, where
    // there's no safe way to guess where it was meant to end), this is a no-op.
    const repaired = this.closeUnbalancedBrackets(candidate);
    if (repaired !== candidate) {
      try {
        const parsed = JSON.parse(repaired);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Will try fixes below
      }
    }

    // Salvage a botched closing sequence. Local models (e.g. gemma) sometimes end
    // a write call with the wrong terminators — "]]" or ")]" instead of "})]" — so
    // the JSON object's own "}" is missing and a stray "]"/")" trails the last
    // string value. A JSON object can never legally end in "]" or ")", so trailing
    // ones (outside any string) are spurious: strip them, then let
    // closeUnbalancedBrackets add the real "}". This rescues large HTML/JS writes
    // whose content was otherwise complete and correctly quoted.
    const tailStripped = candidate.replace(/[\s\])]+$/, "");
    if (tailStripped !== candidate && tailStripped.length > 1) {
      const reclosed = this.closeUnbalancedBrackets(tailStripped);
      try {
        const parsed = JSON.parse(reclosed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          this.logger.debug("[PARSER] Salvaged tool call by stripping spurious trailing brackets");
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Fall through to the looser fixes below.
      }
    }

    // Second attempt: Fix common issues
    // 1. Convert unquoted keys to quoted keys: key: value => "key": value
    // 2. Handle Hermes quote marks
    // 3. Support = as separator in addition to :
    let fixed = candidate;

    // Fix unquoted keys at the start of objects/after commas
    fixed = fixed.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_\-]*)\s*([:=])/g, '$1"$2"$3');

    // Handle {"json": {...}} / {"args": {...}} wrapper case - unwrap to the inner object.
    // Anchored to the full string so the match consumes the wrapper's own braces exactly
    // once (an unanchored replace here would swallow the outer closing brace too and leave
    // a dangling duplicate, producing invalid JSON like `{{"action":"create"}}`).
    const jsonWrap = fixed.match(/^\{\s*"json":\s*([^]*)\}\s*$/);
    if (jsonWrap?.[1] !== undefined) {
      fixed = jsonWrap[1].trim();
    }
    const argsWrap = fixed.match(/^\{\s*"args":\s*([^]*)\}\s*$/);
    if (argsWrap?.[1] !== undefined) {
      fixed = argsWrap[1].trim();
    }

    try {
      const parsed = JSON.parse(fixed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Will try manual parsing below
    }

    // Third attempt: Manual key-value parsing (most lenient)
    // Falls back to Hermes args parser for last-resort parsing.
    // parseHermesArgs expects a bare "key: value, ..." body - callers pass text both with
    // and without the object's own wrapping braces (e.g. the [TOOL:name({...})] bracket
    // format keeps them, the <|tool_call> Hermes format strips them before calling here),
    // so strip them if still present or the manual parser can't read past the leading `{`.
    const innerBody = normalized.startsWith("{") && normalized.endsWith("}")
      ? normalized.slice(1, -1)
      : normalized;
    const manualResult = this.parseHermesArgs(innerBody);
    if (manualResult) {
      return manualResult;
    }

    // If no separators found, might be empty call like name()
    if (!innerBody.includes("=") && !innerBody.includes(":")) {
      return {};
    }

    return undefined;
  }

  /** Appends whatever closing braces/brackets a truncated JSON-ish string is missing, using
   *  the same string-aware scanning as scanBracketPayload (so brackets embedded in string
   *  values, like the parens in a shell command, are never miscounted). Returns the input
   *  unchanged if it is already balanced or still inside an unterminated string literal -
   *  guessing where an open string was meant to end would risk corrupting real content
   *  instead of fixing a merely-truncated wrapper. */
  closeUnbalancedBrackets(text: string): string {
    const openStack: string[] = [];
    let inString = false;

    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      const prevChar = i > 0 ? text[i - 1] : "";

      if (char === '"' && prevChar !== "\\") {
        inString = !inString;
        continue;
      }
      if (inString) continue;

      if (char === "{" || char === "[") {
        openStack.push(char);
      } else if (char === "}" || char === "]") {
        const expectedOpener = char === "}" ? "{" : "[";
        if (openStack[openStack.length - 1] === expectedOpener) {
          openStack.pop();
        }
      }
    }

    if (inString || openStack.length === 0) return text;

    const closers = openStack
      .reverse()
      .map((opener) => (opener === "{" ? "}" : "]"))
      .join("");
    return text + closers;
  }

  /**
   * Recover a tool call where the model passed the arguments as an object PLUS extra
   * loose key/value pairs — `func({...}, "offset": 100)` instead of putting `offset`
   * inside the object. The first object closes early and `, "offset": 100` trails it,
   * so JSON.parse fails and jsonrepair turns it into an array. Merge the trailing
   * pairs into the object (`{...}, "offset":100` → `{..., "offset":100}`). Returns
   * undefined when there's nothing to merge (object closes cleanly), leaving valid
   * input untouched.
   */
  mergeTrailingPairsIntoObject(text: string): string | undefined {
    const t = text.trim();
    if (!t.startsWith("{")) return undefined;
    let depth = 0;
    let inString = false;
    for (let i = 0; i < t.length; i++) {
      const char = t[i];
      const prevChar = i > 0 ? t[i - 1] : "";
      if (char === '"' && prevChar !== "\\") {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (char === "{") depth++;
      else if (char === "}") {
        depth--;
        if (depth === 0) {
          const rest = t.slice(i + 1).trim();
          // Something follows the closed object, separated by a comma → merge it in.
          return rest.startsWith(",") ? `${t.slice(0, i)}${t.slice(i + 1)}}` : undefined;
        }
      }
    }
    return undefined;
  }

  /** Scans from startPos to find a bracket-delimited payload by counting depth,
   *  correctly handling nested JSON with `]` inside strings/arrays.
   *  Returns the payload body (between [ and ]) and the index of the closing bracket,
   *  or undefined if no closing ] is found (fallback: rest of string).
   */
  scanBracketPayload(response: string, startPos: number): { body: string; endIndex: number } | undefined {
    if (startPos >= response.length) return undefined;

    let depth = 0;
    let inString = false;

    for (let i = startPos; i < response.length; i++) {
      const char = response[i];
      const prevChar = i > 0 ? response[i - 1] : "";

      // Handle string escaping: "..." where \" inside doesn't flip the flag
      if (char === '"' && prevChar !== "\\") {
        inString = !inString;
      }

      if (!inString) {
        if (char === "{" || char === "[" || char === "(") depth++;
        if (char === "}" || char === "]" || char === ")") {
          depth--;
          // Found closing bracket at depth 0 - accept ] or ) as valid terminators
          // ] for [TOOL:...] format, ) for call:...(...) format
          if (depth < 0 || (depth === 0 && (char === "]" || char === ")"))) {
            return {
              body: response.slice(startPos, i).trim(),
              endIndex: i
            };
          }
        }
      }
    }

    // Fallback: no depth-0 terminator was found, which means the payload is unterminated -
    // almost always because the model's output was truncated mid-call (token limit) before
    // it could emit the closing `})]`. In that case the entire remainder of the response
    // belongs to this one call, so return all of it and let the downstream repair logic
    // (closeUnbalancedBrackets / parseLooseObject) attempt a salvage. The previous version
    // cut the body at the first newline, which corrupted every multi-line payload (e.g. a
    // write_file `content` with real line breaks) by discarding everything after line one.
    return {
      body: response.slice(startPos).trim(),
      endIndex: response.length - 1
    };
  }

  extractToolCall(response: string): { toolName: string; input: Record<string, unknown> } | undefined {
    // Try new format first: <|tool_call>call:name({...})<tool_call|>
    // Extract by finding the opening <|tool_call>call: and looking for matching closing markers
    const newFormatStart = response.indexOf("<|tool_call>call:");
    if (newFormatStart >= 0) {
      const afterPrefix = response.slice(newFormatStart + "<|tool_call>call:".length);
      const toolNameMatch = afterPrefix.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*\(/);
      if (toolNameMatch?.[1]) {
        const toolName = toolNameMatch[1];
        const openParenPos = afterPrefix.indexOf("(");
        const closingMarker = ")<tool_call|>";
        const closingPos = afterPrefix.indexOf(closingMarker);

        if (openParenPos >= 0 && closingPos > openParenPos) {
          const jsonStr = afterPrefix.slice(openParenPos + 1, closingPos);
          const args = this.parseLooseObject(jsonStr);
          if (args) {
            return this.resolveToolNameAndInput(toolName, args);
          }
        }
      }
    }

    const markerIndex = response.indexOf("[TOOL:");
    const scanResult = markerIndex >= 0 ? this.scanBracketPayload(response, markerIndex + "[TOOL:".length) : undefined;
    const bracketBody = scanResult?.body;

    if (bracketBody) {
      const body = bracketBody;

      // Parse tool name and arguments using string-based extraction (handles large payloads)
      const toolNameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*(.*)$/);
      if (toolNameMatch?.[1]) {
        const toolName = toolNameMatch[1];
        const argsPart = toolNameMatch[2]?.trim() ?? "";

        // Variant A: name({...}) or name({...}) with whitespace
        if (argsPart.startsWith("(") && argsPart.endsWith(")")) {
          const jsonStr = argsPart.slice(1, -1);
          const args = this.parseLooseObject(jsonStr);
          if (args) {
            return this.resolveToolNameAndInput(toolName, args);
          }
        }

        // Variant B: name={...} or name = {...}
        if (argsPart.includes("=")) {
          const eqIdx = argsPart.indexOf("=");
          const jsonStr = argsPart.slice(eqIdx + 1).trim();
          if (jsonStr.startsWith("{") && jsonStr.endsWith("}")) {
            const args = this.parseLooseObject(jsonStr);
            if (args) {
              return this.resolveToolNameAndInput(toolName, args);
            }
          }
        }

        // Variant C: name{...} (compact without parens)
        if (argsPart.startsWith("{") && argsPart.endsWith("}")) {
          const args = this.parseLooseObject(argsPart);
          if (args) {
            return this.resolveToolNameAndInput(toolName, args);
          }
        }
      }

      // Variant D: fallback for malformed payloads like [TOOL:gateway({"a":1}) extra]
      const fallbackMatch = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*[:=\(\{](.*)$/);
      if (fallbackMatch?.[1]) {
        const toolName = fallbackMatch[1];
        let tail = fallbackMatch[2] ?? "";
        const firstBrace = tail.indexOf("{");
        const lastBrace = tail.lastIndexOf("}");
        if (firstBrace >= 0 && lastBrace > firstBrace) {
          const args = this.parseLooseObject(tail.slice(firstBrace, lastBrace + 1));
          if (args) {
            return this.resolveToolNameAndInput(toolName, args);
          }
        }
      }

      return undefined;
    }

    const hermesCall = this.extractHermesCall(response);
    if (hermesCall) {
      const args = this.parseHermesArgs(hermesCall.args) ?? this.parseLooseObject(hermesCall.args);
      if (args) {
        return this.resolveToolNameAndInput(hermesCall.toolName, args);
      }
    }

    return undefined;
  }

  /**
   * Extracts all [TOOL:...] bracket calls from a response using scanBracketPayload,
   * avoiding silent drops of payloads containing `]` (array values, strings with brackets).
   * Returns found calls plus unparsed markers for guardrail reporting.
   */
  /**
   * Check if a tool can safely be called with empty/default arguments.
   * Stateless tools (shell, filesystem, etc) can use fallback with empty args.
   * Stateful tools (browser, etc) require specific parameters and should fail.
   */
  canUseFallbackEmptyArgs(toolName: string): boolean {
    const statelessTools = new Set([
      "shell", "http", "task", "project", "memory", "workflow",
      "history", "git", "skill_manage", "plan"
    ]);
    return statelessTools.has(toolName.toLowerCase());
  }

  /**
   * Adapt provider-native structured tool calls into the same shape extractAllToolCalls
   * produces, so the whole downstream pipeline (dedup, execution graph, guardrails) is
   * identical regardless of how the call was obtained. The native `arguments` field is a
   * JSON string per the OpenAI spec, but we still route it through parseLooseObject so a
   * lenient local backend that emits slightly-off JSON is repaired rather than dropped.
   * The tool name is resolved through the same alias/skill mapping as the text path.
   */
  nativeToolCallsToExtractResult(nativeCalls: ToolCall[]): {
    calls: Array<{ toolName: string; input: Record<string, unknown> }>;
    markerCount: number;
    unparsed: string[];
  } {
    const calls: Array<{ toolName: string; input: Record<string, unknown> }> = [];
    const unparsed: string[] = [];
    for (const call of nativeCalls) {
      const rawName = call.function?.name ?? "";
      const rawArgs = call.function?.arguments ?? "";
      const parsedArgs = this.parseLooseObject(rawArgs) ?? {};
      if (!rawName) {
        unparsed.push(`<native:${JSON.stringify(call)}>`);
        continue;
      }
      // Native calls carry content in a structured, server-validated field - no tool-call
      // syntax can have leaked into it, so mark it trusted for the scoped filesystem tool.
      if (typeof parsedArgs["content"] === "string" || typeof parsedArgs["contents"] === "string") {
        parsedArgs["__contentTrusted"] = true;
      }
      const resolved = this.resolveToolNameAndInput(rawName, parsedArgs);
      calls.push(resolved);
    }
    return { calls, markerCount: nativeCalls.length, unparsed };
  }

  /**
   * Parse the `key=value` pairs on a heredoc header line. Supports bare values
   * (action=write), double- and single-quoted values (title="my file"). Values never
   * span the newline because the header regex stops the run at the closing `]`.
   */
  parseHeredocHeader(headerRest: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const pairRe = /([A-Za-z_][A-Za-z0-9_\-]*)\s*=\s*("([^"]*)"|'([^']*)'|(\S+))/g;
    let m: RegExpExecArray | null;
    while ((m = pairRe.exec(headerRest)) !== null) {
      const key = m[1];
      if (!key) continue;
      out[key] = m[3] ?? m[4] ?? m[5] ?? "";
    }
    return out;
  }

  /**
   * Extract heredoc-style tool calls:
   *
   *   [TOOL:filesystem action=write path=index.html]
   *   ...raw file content, no escaping needed...
   *   [/TOOL]
   *
   * The header carries scalar args as `key=value`; everything between the header's
   * newline and the closing `[/TOOL]` becomes the `content` field verbatim. The header
   * char class forbids `(` `{` so a normal JSON call `[TOOL:name({...})]` is never
   * mistaken for a heredoc. Returns the matched calls plus `remaining` (the input with
   * every heredoc block removed) so the caller's other scanners don't double-process.
   */
  extractHeredocCalls(response: string): {
    calls: Array<{ toolName: string; input: Record<string, unknown> }>;
    markerCount: number;
    unparsed: string[];
    remaining: string;
  } {
    const calls: Array<{ toolName: string; input: Record<string, unknown> }> = [];
    const unparsed: string[] = [];
    let markerCount = 0;
    // Header: [TOOL:name <key=value pairs>] on its own line (no ( { in the header), then a
    // newline. The body runs to the first boundary found by findHeredocBodyEnd - either a
    // real [/TOOL] terminator or a leaked next call - and may itself contain `[/TOOL]`/`[TOOL:`
    // text (a file documenting the tool syntax legitimately does), see the helper.
    //
    // This replaced a lazy regex that ran to the FIRST `[/TOOL]` anywhere below. Two failure
    // modes that produced silently truncated files with success:true:
    //   - a file whose content mentioned the terminator (e.g. docs about the block format)
    //     was cut at that mention: everything after it was dropped;
    //   - a body mentioning `[TOOL:` made the strict match fail at that position and the
    //     tolerant pass below cut the body at the mention, dropping the rest of the file.
    // The scanner below treats a marker inside the body as content unless it is a real
    // terminator / next call.
    const headerRe = /\[TOOL:([A-Za-z_][A-Za-z0-9_\-]*)([^\]\n(){}]*)\]\r?\n/g;
    const matchedBlocks: string[] = [];
    let consumedUntil = -1;
    let m: RegExpExecArray | null;
    while ((m = headerRe.exec(response)) !== null) {
      // A header inside an already-consumed block's body (e.g. a `[TOOL:` mention in the
      // file content) is not a real block of its own.
      if (m.index < consumedUntil) continue;
      const toolName = m[1];
      const headerRest = m[2] ?? "";
      // A header with no key=value pairs and an empty body is almost certainly not a real
      // heredoc write — skip it so we don't fabricate an empty content call.
      const headerArgs = this.parseHeredocHeader(headerRest);
      if (!toolName) {
        unparsed.push(m[0]);
        matchedBlocks.push(m[0]);
        continue;
      }
      const bodyStart = m.index + m[0].length;
      const { end, terminator } = this.findHeredocBodyEnd(response, bodyStart);
      if (!terminator) {
        // No [/TOOL] terminator: either a leaked call that must not become content, or an
        // unterminated block the tolerant pass below rescues. Leave it for that pass.
        continue;
      }
      // The terminator's preceding line break belongs to the closing, not the file (the old
      // regex's `\r?\n?` sat outside the captured body).
      const body = response.slice(bodyStart, end).replace(/\r?\n$/, "");
      markerCount++;
      const block = response.slice(m.index, end + "[/TOOL]".length);
      matchedBlocks.push(block);
      consumedUntil = end + "[/TOOL]".length;
      // __contentTrusted: the body was taken verbatim (never through a JSON string), so the
      // scoped filesystem tool can skip its leak-stripping heuristics on this content.
      const input: Record<string, unknown> = { ...headerArgs, content: body, __contentTrusted: true };
      const parsed = this.resolveToolNameAndInput(toolName, input);
      if (parsed) {
        calls.push(parsed);
      } else {
        unparsed.push(block);
      }
    }
    // Remove matched blocks from the text (indexOf/splice by exact substring keeps this
    // safe even if two blocks are identical).
    let remaining = response;
    for (const block of matchedBlocks) {
      const idx = remaining.indexOf(block);
      if (idx >= 0) {
        remaining = remaining.slice(0, idx) + remaining.slice(idx + block.length);
      }
    }

    // Second, tolerant pass over whatever the strict one did not claim.
    const hybrid = this.extractHybridHeredocCalls(remaining);
    return {
      calls: [...calls, ...hybrid.calls],
      markerCount: markerCount + hybrid.markerCount,
      unparsed,
      remaining: hybrid.remaining,
    };
  }

  /**
   * Finds where a heredoc write block's body ends, treating `[/TOOL]`/`[TOOL:` that appear
   * INSIDE the file content as content rather than as terminators. A file documenting the
   * tool format legitimately contains both markers; cutting at the first one silently
   * truncated the document at that sentence and the write reported success.
   *
   * Boundary rules, applied to markers after `from` in order:
   *   - A `[/TOOL]` is the real terminator when it is the LAST `[/TOOL]` of the response, or
   *     when it sits on its own line and is directly followed (after whitespace) by another
   *     tool-call marker (`[TOOL:` / `[/TOOL]`) - i.e. the model closed this block and went
   *     on to the next one. A `[/TOOL]` that is neither last nor followed by a marker is
   *     content (a mention in the file body), not the terminator.
   *   - A `[TOOL:` inside the body is a leaked NEXT CALL (a boundary) only when its closing
   *     `]` is followed by a line break, the end of the response, or another marker - the
   *     model started a new call there. A `[TOOL:` followed by prose on the same line ("…
   *     [TOOL:filesystem] um zu schreiben") is a mention and stays in the file.
   *
   * Returns the absolute end index of the body and whether that end is a real `[/TOOL]`
   * terminator (false = a leaked-call boundary or nothing was found).
   */
  findHeredocBodyEnd(response: string, from: number): { end: number; terminator: boolean } {
    // Collect every marker after `from`, sorted by position.
    const markers: Array<{ idx: number; isClose: boolean }> = [];
    const openRe = /\[TOOL:/g;
    const closeRe = /\[\/TOOL\]/g;
    openRe.lastIndex = from;
    closeRe.lastIndex = from;
    let mm: RegExpExecArray | null;
    while ((mm = openRe.exec(response)) !== null) markers.push({ idx: mm.index, isClose: false });
    while ((mm = closeRe.exec(response)) !== null) markers.push({ idx: mm.index, isClose: true });
    markers.sort((a, b) => a.idx - b.idx);
    if (markers.length === 0) return { end: -1, terminator: false };

    let lastClose = -1;
    for (const mk of markers) if (mk.isClose) lastClose = mk.idx;

    for (const mk of markers) {
      if (mk.isClose) {
        if (mk.idx === lastClose) return { end: mk.idx, terminator: true };
        if (!this.isOwnLineMarker(response, mk.idx)) continue;
        if (this.nextNonWs(response, mk.idx + "[/TOOL]".length).startsWith("[")) {
          return { end: mk.idx, terminator: true };
        }
        // Own-line but followed by prose and a real terminator exists later: a mention.
        continue;
      }
      if (this.isNextCallBoundary(response, mk.idx)) {
        return { end: mk.idx, terminator: false };
      }
    }
    return { end: -1, terminator: false };
  }

  /** True when the marker at `idx` starts on its own line (only whitespace around it). */
  isOwnLineMarker(text: string, idx: number): boolean {
    const before = idx === 0 ? "" : text[idx - 1]!;
    if (before !== "\n" && before !== "\r") return false;
    let i = idx + "[/TOOL]".length;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    return i >= text.length || text[i] === "\n" || text[i] === "\r";
  }

  /** Returns the next non-whitespace character after `from`, or "". */
  nextNonWs(text: string, from: number): string {
    let i = from;
    while (i < text.length && /[ \t\r\n]/.test(text[i]!)) i++;
    return i >= text.length ? "" : text[i]!;
  }

  /**
   * True when a `[TOOL:` marker at `idx` starts a real next call rather than being a mention
   * inside the file body. A real call's closing `]` is followed by a line break, the end of
   * the response, or another marker; a mention is followed by prose on the same line.
   */
  isNextCallBoundary(text: string, idx: number): boolean {
    const close = text.indexOf("]", idx);
    if (close === -1) return false;
    let i = close + 1;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
    if (i >= text.length) return true; // end of response
    if (text[i] === "\n" || text[i] === "\r") return true; // next line -> new call
    if (text[i] === "[") return true; // another marker on the same line
    return false; // prose on the same line -> mention, stays in the file
  }

  /**
   * Rescues the hybrid form: a bracket-syntax HEADER followed by a raw heredoc BODY.
   *
   *   [TOOL:filesystem(action="write", path="index.html")]
   *   <!DOCTYPE html>
   *   ...10 KB of HTML, no [/TOOL] terminator...
   *
   * Models mix the two documented shapes under load, and this particular mixture was silently
   * fatal. The strict heredoc matcher rejects it twice over - its header class forbids `(`
   * (deliberately, so a JSON call is never mistaken for a heredoc) and it requires a closing
   * `[/TOOL]`. The JSON scanner then took over, parsed `action="write", path="index.html"` into
   * the broken keys `action=` and `path=`, and left the 10 KB body lying in the response as
   * prose. The file was created empty while the whole document sat visible in the transcript.
   *
   * Acceptance is deliberately narrow, so a well-formed JSON call can never be swallowed:
   * the header must parse into an actual `write`/`append` action WITH a path and WITHOUT a
   * body, and there must be a non-empty body under it. A JSON header (`{"action":"write"}`)
   * yields no `key=value` pairs at all and is therefore never eligible.
   */
  extractHybridHeredocCalls(response: string): {
    calls: Array<{ toolName: string; input: Record<string, unknown> }>;
    markerCount: number;
    remaining: string;
  } {
    const calls: Array<{ toolName: string; input: Record<string, unknown> }> = [];
    let markerCount = 0;
    let remaining = response;

    // Header on its own line, followed by a newline. `(` is allowed here - that is the whole
    // point - so the body-shape checks below carry the burden of not over-matching.
    const headerRe = /\[TOOL:([A-Za-z_][A-Za-z0-9_\-]*)([^\]\n]*)\]\r?\n/g;
    const consumed: string[] = [];
    let m: RegExpExecArray | null;

    while ((m = headerRe.exec(response)) !== null) {
      const toolName = m[1];
      if (!toolName) continue;

      const headerArgs = this.parseHeredocHeader(this.unwrapHeaderParens(m[2] ?? ""));
      const action = String(headerArgs["action"] ?? "").toLowerCase();
      if (action !== "write" && action !== "append") continue;
      if (!headerArgs["path"]) continue;
      // A header that already carries the body is a normal call - not this failure mode.
      if (extractFileContent(headerArgs) !== undefined) continue;

      // Body runs to the first real boundary: an explicit [/TOOL] terminator, a leaked next
      // call, or the end of the response. Same rules as the strict pass, so a body that
      // mentions the tool syntax ([TOOL: / [/TOOL]) is not cut at the mention.
      const bodyStart = m.index + m[0].length;
      const { end, terminator } = this.findHeredocBodyEnd(response, bodyStart);
      const ranToResponseEnd = end === -1;
      const absEnd = ranToResponseEnd ? response.length : end;
      const body = response.slice(bodyStart, absEnd).replace(/\r?\n$/, "");
      if (body.trim().length === 0) continue;

      markerCount++;
      const input: Record<string, unknown> = {
        ...headerArgs,
        content: body,
        // Taken verbatim, never through a JSON string - the leak-stripping heuristics would
        // only risk damaging it.
        __contentTrusted: true,
      };
      // Missing `[/TOOL]` is deliberately NOT treated as truncation on its own - that is
      // exactly the case this rescue exists for (see the file header): a model that wrote a
      // complete file and simply forgot the closing marker before starting its NEXT call.
      // The "still stops the body at a leaked next call" test below is a complete document
      // that must keep writing successfully.
      //
      // The one case worth flagging is different: the body ran all the way to the END of the
      // response with NOTHING after it (no next call, no closing prose) AND it looks cut off
      // mid-token (see looksTruncatedTail). That combination - nothing follows, AND the last
      // thing on the page is an unterminated tag/attribute - cannot be a model that finished
      // and just forgot punctuation; it is the fingerprint of hitting the output limit
      // mid-write. Reuses `__argsTruncated` so the existing guard (which blocks persisting
      // calls regardless of how they were parsed) also covers this path.
      if (!terminator && ranToResponseEnd && this.looksTruncatedTail(body)) {
        input["__argsTruncated"] = true;
      }
      const parsed = this.resolveToolNameAndInput(toolName, input);
      if (parsed) {
        calls.push(parsed);
        consumed.push(response.slice(m.index, absEnd));
      }
    }

    for (const block of consumed) {
      const idx = remaining.indexOf(block);
      if (idx >= 0) remaining = remaining.slice(0, idx) + remaining.slice(idx + block.length);
    }

    return { calls, markerCount, remaining };
  }

  /**
   * True when the end of a heredoc body looks like generation stopped mid-token rather than
   * at a natural boundary - the plain-text equivalent of isTruncatedJsonTail, for content that
   * has no JSON structure to check. Deliberately narrow (markup-shaped signals only) so a
   * complete file in any other format is never misclassified - see the two checks' comments.
   */
  looksTruncatedTail(content: string): boolean {
    const tail = content.slice(-2000);
    const lastOpen = tail.lastIndexOf("<");
    const lastClose = tail.lastIndexOf(">");
    // A '<' with no matching '>' after it: the last thing written was the start of a tag
    // ("<div id=\"app") that never got to close, e.g. "<span id='brainPass'" with nothing more.
    if (lastOpen > lastClose) return true;
    // An attribute value opened after the last '>' whose quote is never closed before the end,
    // e.g. `style="color:green` with no closing quote anywhere after it.
    const afterLastClose = tail.slice(lastClose + 1);
    return /=\s*["'][^"'\n]*$/.test(afterLastClose);
  }

  /** Strips a wrapping `( ... )` from a header's argument list and drops separator commas, so
   *  `(action="write", path="x")` parses with the same key=value reader as ` action=write path=x`. */
  unwrapHeaderParens(headerRest: string): string {
    return headerRest.replace(/^\s*\(/, " ").replace(/\)\s*$/, " ").replace(/,/g, " ");
  }

  extractAllToolCalls(response: string): {
    calls: Array<{ toolName: string; input: Record<string, unknown> }>;
    markerCount: number;
    unparsed: string[];
  } {
    const calls: Array<{ toolName: string; input: Record<string, unknown> }> = [];
    const unparsed: string[] = [];
    let markerCount = 0;

    // Heredoc write format FIRST — this is the safest way for weak local models to write
    // a file: the body between the header and [/TOOL] is taken verbatim, so the model
    // never has to JSON-escape newlines/quotes or land the exact `"})]` terminator (the
    // #1 source of tool-call syntax leaking into written files). Matched blocks are cut
    // from the text so the JSON [TOOL:...] scanner below never re-parses the header line.
    const heredoc = this.extractHeredocCalls(response);
    for (const c of heredoc.calls) calls.push(c);
    markerCount += heredoc.markerCount;
    for (const u of heredoc.unparsed) unparsed.push(u);
    response = heredoc.remaining;

    // Extract [TOOL:...] format (legacy)
    let fromIndex = 0;
    while (true) {
      const markerIndex = response.indexOf("[TOOL:", fromIndex);
      if (markerIndex < 0) break;

      markerCount++;
      const scanResult = this.scanBracketPayload(response, markerIndex + "[TOOL:".length);
      if (!scanResult) {
        fromIndex = markerIndex + "[TOOL:".length;
        continue;
      }

      const body = scanResult.body;
      const parsed = this.parseBracketBody(body);
      if (parsed) {
        calls.push(parsed);
      } else {
        unparsed.push(`[TOOL:${body}]`);
      }

      fromIndex = scanResult.endIndex + 1;
    }

    // Extract <|tool_call>call:toolName(...)<tool_call|> format
    fromIndex = 0;
    while (true) {
      const markerIndex = response.indexOf("<|tool_call>call:", fromIndex);
      if (markerIndex < 0) break;

      markerCount++;
      const afterPrefix = response.slice(markerIndex + "<|tool_call>call:".length);
      const toolNameMatch = afterPrefix.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*\(/);
      if (!toolNameMatch?.[1]) {
        fromIndex = markerIndex + "<|tool_call>call:".length;
        continue;
      }

      const toolName = toolNameMatch[1];
      const openParenPos = afterPrefix.indexOf("(");
      const closingMarker = ")<tool_call|>";
      const closingPos = afterPrefix.indexOf(closingMarker);

      if (openParenPos >= 0 && closingPos > openParenPos) {
        const body = afterPrefix.slice(openParenPos + 1, closingPos);
        const args = this.parseLooseObject(body);
        if (args) {
          const parsed = this.resolveToolNameAndInput(toolName, args);
          if (parsed) {
            calls.push(parsed);
          }
        } else if (this.canUseFallbackEmptyArgs(toolName)) {
          // Fallback: try calling with empty args if parsing failed (only for stateless tools)
          const parsed = this.resolveToolNameAndInput(toolName, {});
          if (parsed) {
            this.logger.debug("[PARSER] Fallback: <|tool_call> format with empty args", { toolName, body });
            calls.push(parsed);
          } else {
            unparsed.push(`<|tool_call>call:${toolName}(${body})<tool_call|>`);
          }
        } else {
          // Don't fallback for stateful tools - incomplete args are too risky
          unparsed.push(`<|tool_call>call:${toolName}(${body})<tool_call|>`);
        }
        fromIndex = markerIndex + "<|tool_call>call:".length + closingPos + closingMarker.length;
      } else {
        fromIndex = markerIndex + "<|tool_call>call:".length;
      }
    }

    // Extract call:toolName(...) and call:toolName{...} formats (Claude 5 API)
    fromIndex = 0;
    while (true) {
      const callIndex = response.indexOf("call:", fromIndex);
      if (callIndex < 0) break;

      // Skip if this is part of <|tool_call>call: (already handled above)
      if (callIndex > 0 && response.slice(callIndex - 17, callIndex) === "<|tool_call>call:") {
        fromIndex = callIndex + "call:".length;
        continue;
      }

      markerCount++;
      const afterCall = response.slice(callIndex + "call:".length);

      // Try to match: call:toolName(...) with parens
      let callMatch = afterCall.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*\(/);
      let toolName = callMatch?.[1];
      let openParenPos = callMatch?.[0].length ? callMatch[0].length - 1 : -1;

      // If no parens, try: call:toolName{...} without parens (compact format)
      if (!toolName) {
        callMatch = afterCall.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*\{/);
        if (callMatch?.[1]) {
          toolName = callMatch[1];
          openParenPos = callMatch[0].length - 1; // Position of {
          // Handle as brace payload
          const braceResult = this.scanBracketPayload(afterCall, openParenPos + 1);
          if (braceResult) {
            const body = braceResult.body;
            const args = this.parseLooseObject(body);
            if (args) {
              const parsed = this.resolveToolNameAndInput(toolName, args);
              if (parsed) {
                calls.push(parsed);
              }
            } else {
              unparsed.push(`call:${toolName}{${body}}`);
            }
            fromIndex = callIndex + "call:".length + braceResult.endIndex + 1;
            continue;
          }
        }
        fromIndex = callIndex + "call:".length;
        continue;
      }

      const scanResult = this.scanBracketPayload(afterCall, openParenPos + 1);
      if (!scanResult) {
        fromIndex = callIndex + "call:".length;
        continue;
      }

      const body = scanResult.body;
      const args = this.parseLooseObject(body);
      if (args) {
        const parsed = this.resolveToolNameAndInput(toolName, args);
        if (parsed) {
          calls.push(parsed);
        }
      } else if (toolName && /^[A-Za-z_][A-Za-z0-9_\-]*$/.test(toolName) && this.canUseFallbackEmptyArgs(toolName)) {
        // Fallback: try calling with empty args if parsing failed (only for stateless tools)
        this.logger.debug("[PARSER] Fallback: call format with empty args", { toolName, body });
        const parsed = this.resolveToolNameAndInput(toolName, {});
        if (parsed) {
          calls.push(parsed);
        } else {
          unparsed.push(`call:${toolName}(${body})`);
        }
      } else {
        unparsed.push(`call:${toolName}(${body})`);
      }

      fromIndex = callIndex + "call:".length + scanResult.endIndex + 1;
    }

    return { calls, markerCount, unparsed };
  }

  /**
   * Parses a single [TOOL:...] bracket body into a tool call, using the same variant
   * matching as extractToolCall. Kept standalone (not shared code) so extractToolCall's
   * hardened malformed-input handling stays untouched - this only backs the additive
   * multi-call batch path in extractAllToolCalls above.
   */
  parseBracketBody(body: string): { toolName: string; input: Record<string, unknown> } | undefined {
    // name(...) form. The old regex `\(([^]*?)\)` matched lazily up to the *first* `)`,
    // which truncated any argument value containing parentheses (e.g. a document with
    // "(HTN)" or "(Agent Evolution)") mid-string and dropped the whole call. Extract the
    // argument span manually instead: everything after the first `(`, minus an optional
    // trailing `)`. Note scanBracketPayload accepts `)` as a depth-0 terminator, so `body`
    // usually already ends at the object's closing `}` with the call's `)` stripped - the
    // optional-strip handles both that case and a body that still carries the `)`.
    const parenNameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*\(/);
    if (parenNameMatch?.[1]) {
      let inner = body.slice(body.indexOf("(") + 1).trim();
      if (inner.endsWith(")")) inner = inner.slice(0, -1).trim();

      // A parenthesised argument list that is NOT a JSON object is a key=value list, e.g.
      // `filesystem(action="write", path="a.md", content="…")`. Handing that to the loose JSON
      // reader produced keys with the `=` still attached - `action=`, `path=` - so the call
      // carried no recognisable action, no path and no content, and the write silently did
      // nothing. There is already a correct key=value reader; it just ran too late to be
      // reached, because this branch "succeeded" with garbage first.
      //
      // The detection MUST be anchored to the call's own FIRST key, not a scan for "does `=`
      // appear anywhere in this text" - `content` for an HTML/JSX write is full of `attr="value"`
      // pairs, so an unanchored test was true for every such call regardless of what syntax the
      // call itself actually used. That misrouted a normal colon-style call
      // (`filesystem(action:"write", path:"index.html", content:"<meta charset=\"UTF-8\">...")`)
      // through this key=value reader, which scans the WHOLE blob (including the giant `content`
      // string) for `word=` pairs and reconstructs bogus top-level keys from the markup inside
      // it (`charset`, `viewBox`, `cx`, ...) while `action` - written with `:`, so never matched
      // by this reader's `=`-only pattern - silently disappears. This is why "every file but the
      // HTML one" kept failing: JS/CSS/JSON content rarely contains `word="value"` sequences
      // dense enough to trigger the false positive; markup always does.
      const firstKeySeparator = inner.match(/^\s*[A-Za-z_][A-Za-z0-9_\-]*\s*([:=])/)?.[1];
      if (!inner.startsWith("{") && firstKeySeparator === "=") {
        const pairArgs = this.parseHeredocHeader(this.unwrapHeaderParens(inner));
        if (Object.keys(pairArgs).length > 0) {
          return this.resolveToolNameAndInput(parenNameMatch[1], pairArgs);
        }
      }

      const args = this.parseLooseObject(inner || "{}");
      if (args) return this.resolveToolNameAndInput(parenNameMatch[1], args);
    }

    const equalsMatch = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*=\s*(\{[^]*\})/);
    if (equalsMatch?.[1]) {
      const args = this.parseLooseObject(equalsMatch[2] ?? "{}");
      if (args) return this.resolveToolNameAndInput(equalsMatch[1], args);
    }

    const compactObjectMatch = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*(\{[^]*\})/);
    if (compactObjectMatch?.[1]) {
      const args = this.parseLooseObject(compactObjectMatch[2] ?? "{}");
      if (args) return this.resolveToolNameAndInput(compactObjectMatch[1], args);
    }

    const fallbackMatch = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s*[:=\(\{](.*)$/);
    if (fallbackMatch?.[1]) {
      const toolName = fallbackMatch[1];
      const tail = fallbackMatch[2] ?? "";
      const firstBrace = tail.indexOf("{");
      const lastBrace = tail.lastIndexOf("}");
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        const args = this.parseLooseObject(tail.slice(firstBrace, lastBrace + 1));
        if (args) return this.resolveToolNameAndInput(toolName, args);
      }
    }

    // Variant E: space-separated key=value args on one line, e.g.
    //   filesystem action=write path=./report.md content="# Title\n- item (source) <url>"
    // Weaker models routinely emit this instead of JSON or the [/TOOL] heredoc. Every JSON/
    // brace variant above fails on it, so the whole call — usually a file write — was dropped
    // as unparsed and the file was never written (the checklist's "save report" step then
    // failed). Runs late so it never shadows a genuine JSON payload. Quote-aware so values may
    // contain '(', ')', '<', '>' and escaped newlines.
    const kvNameMatch = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)\s+([\s\S]+)$/);
    if (kvNameMatch?.[1] && kvNameMatch[2] && /^[A-Za-z_][A-Za-z0-9_\-]*\s*=/.test(kvNameMatch[2].trimStart())) {
      const args = this.parseSpaceSeparatedKeyValues(kvNameMatch[2]);
      if (Object.keys(args).length > 0) {
        return this.resolveToolNameAndInput(kvNameMatch[1], args);
      }
    }

    // Last resort: if we can extract just the tool name with no arguments
    // For stateless tools (shell, filesystem, etc), call with empty args
    // For stateful tools (browser, etc), better to fail than execute with incomplete state
    const toolNameOnly = body.match(/^([A-Za-z_][A-Za-z0-9_\-]*)(?:\s|$)/);
    if (toolNameOnly?.[1]) {
      const toolName = toolNameOnly[1];

      if (this.canUseFallbackEmptyArgs(toolName)) {
        this.logger.debug("[PARSER] Fallback: stateless tool with empty args", { toolName, body });
        return this.resolveToolNameAndInput(toolName, {});
      } else {
        this.logger.debug("[PARSER] Fallback rejected for stateful tool", { toolName, body, reason: "requires_specific_args" });
        // Don't use fallback for stateful tools like browser that need specific parameters
      }
    }

    return undefined;
  }

  /**
   * Parse space-separated `key=value` pairs from a one-line bracket tool call, where values
   * may be bare (`action=write`), double- or single-quoted, and quoted values may contain
   * spaces, parentheses, angle brackets and escaped characters. Quoted values are unescaped
   * (`\n`→newline, `\t`, `\r`, `\"`, `\\`) so a model that wrote `content="a\nb"` produces a
   * file with a real line break. Bare values are taken verbatim.
   */
  parseSpaceSeparatedKeyValues(rest: string): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    // Value alternatives: "double" | 'single' | bareword. The quoted forms allow escaped
    // characters (\\.) so an internal \" does not end the value early.
    const pairRe = /([A-Za-z_][A-Za-z0-9_\-]*)\s*=\s*("((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+))/g;
    let m: RegExpExecArray | null;
    while ((m = pairRe.exec(rest)) !== null) {
      const key = m[1];
      if (!key) continue;
      if (m[3] !== undefined) out[key] = this.unescapeInlineValue(m[3]);
      else if (m[4] !== undefined) out[key] = this.unescapeInlineValue(m[4]);
      else out[key] = m[5] ?? "";
    }
    return out;
  }

  /** Unescape the common backslash sequences a model uses inside a quoted tool-call value. */
  unescapeInlineValue(value: string): string {
    return value.replace(/\\(["'\\nrt])/g, (_match, ch: string) => {
      switch (ch) {
        case "n": return "\n";
        case "r": return "\r";
        case "t": return "\t";
        default: return ch; // \" \' \\
      }
    });
  }
}
