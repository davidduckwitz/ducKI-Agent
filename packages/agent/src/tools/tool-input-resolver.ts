import type { LLMProvider } from "@ducki/providers";
import type { LLMMessage, ToolResult } from "@ducki/shared";
import { extractFileContent, EMPTY_CONTENT_ERROR, isIntentionalEmptyWrite } from "@ducki/tools";
import type { AgentRuntimeControls } from "../config/interfaces_types.js";
import { resolveToolAlias, resolveToolAction, resolveCanonicalAction, TOOL_ACTION_ALIAS_MAP } from "./tool-aliases.js";
import { isToolActive } from "./tool-registry.js";
import type { Logger } from "@ducki/logger";
import type { Executor } from "../executor/executor.js";
import type { InputNormalizerPipeline } from "./input-normalizer.js";
import type { ToolExecutorRegistry, ToolManifestEntry } from "./tool-registry.js";

/**
 * Turns what the model asked for into a call the executor can run: resolves tool-name aliases
 * and skill-as-tool redirects, normalizes parameter shapes and defaults per tool (preflight),
 * derives recovery hints from tool errors and attempts mechanical or LLM-based self-repair of
 * a malformed input.
 *
 * Moved verbatim out of agent.ts. The Agent state it reads is injected through getters so a
 * value the Agent replaces later (e.g. the active skill set of the current run) is always
 * read fresh.
 */
export interface ToolInputResolverDeps {
  logger: Logger;
  provider: LLMProvider;
  executor: Executor;
  inputNormalizer: InputNormalizerPipeline;
  getToolRegistry: () => ToolExecutorRegistry;
  getToolManifests: () => ToolManifestEntry[];
  getActiveSkillSlugs: () => Set<string>;
}

export class ToolInputResolver {
  constructor(private readonly deps: ToolInputResolverDeps) {}

  private get logger(): Logger {
    return this.deps.logger;
  }

  private get provider(): LLMProvider {
    return this.deps.provider;
  }

  private get executor(): Executor {
    return this.deps.executor;
  }

  private get inputNormalizer(): InputNormalizerPipeline {
    return this.deps.inputNormalizer;
  }

  private get toolRegistry(): ToolExecutorRegistry {
    return this.deps.getToolRegistry();
  }

  private get activeSkillSlugsForRun(): Set<string> {
    return this.deps.getActiveSkillSlugs();
  }

  private getToolManifests(): ToolManifestEntry[] {
    return this.deps.getToolManifests();
  }

  resolveToolNameAndInput(
    toolName: string,
    input: Record<string, unknown>
  ): { toolName: string; input: Record<string, unknown> } {
    const normalized = toolName.trim().toLowerCase();
    const normalizedInput: Record<string, unknown> = {
      ...input,
    };

    // Unified parameter aliasing: map old names to canonical names
    const PARAM_ALIASES: ReadonlyArray<readonly [from: string, to: string]> = [
      ["project_id", "projectId"],
      ["workflow_id", "id"],
      ["file_path", "path"],
      ["filepath", "path"],
      ["filename", "path"],
      ["old_string", "oldString"],
      ["old_str", "oldString"],
      ["oldStr", "oldString"],
      ["old_text", "oldString"],
      ["oldText", "oldString"],
      ["new_string", "newString"],
      ["new_str", "newString"],
      ["newStr", "newString"],
      ["new_text", "newString"],
      ["newText", "newString"],
      ["replace_all", "replaceAll"],
      ["base_path", "basePath"],
      ["dry_run", "dryRun"],
    ];

    for (const [from, to] of PARAM_ALIASES) {
      if (normalizedInput[from] !== undefined) {
        // Copy to the canonical key only when it isn't already set (canonical wins), then
        // drop the alias key so tools never receive both old_string AND oldString.
        if (normalizedInput[to] === undefined) {
          normalizedInput[to] = normalizedInput[from];
        }
        delete normalizedInput[from];
      }
    }

    const aliasToolName = this.toolRegistry.resolveAlias(normalized);
    const aliasAction = resolveToolAction(aliasToolName, normalized);

    if (aliasToolName === "filesystem" && aliasAction) {
      return {
        toolName: "filesystem",
        input: {
          ...normalizedInput,
          action: aliasAction,
          path: normalizedInput["path"] ?? normalizedInput["file_path"],
        },
      };
    }

    if (normalizedInput["command"] !== undefined && normalizedInput["action"] === undefined && normalized === "skill_manage") {
      normalizedInput["action"] = normalizedInput["command"];
    }

    const filesystemAliases = new Set(["read", "write", "append", "edit", "delete", "list", "mkdir", "exists", "stat", "move", "copy"]);

    if (filesystemAliases.has(normalized)) {
      const path = normalizedInput["path"] ?? normalizedInput["file_path"];
      return {
        toolName: "filesystem",
        input: {
          ...normalizedInput,
          action: normalized,
          path,
        },
      };
    }

    if (normalized === "http_get") {
      return {
        toolName: "http",
        input: {
          ...normalizedInput,
          action: "get",
        },
      };
    }

    if (normalized === "http_post" || normalized === "http_put" || normalized === "http_patch" || normalized === "http_delete") {
      const actionAliases: Record<string, string> = {
        http_post: "post",
        http_put: "put",
        http_patch: "patch",
        http_delete: "delete",
      };
      return {
        toolName: "http",
        input: {
          ...normalizedInput,
          action: actionAliases[normalized],
        },
      };
    }

    if (normalized === "bash" || normalized === "sh" || normalized === "zsh" || normalized === "pwsh" || normalized === "powershell" || normalized === "ps") {
      return {
        toolName: "shell",
        input: normalizedInput,
      };
    }

    if (normalized === "skill" || normalized === "skills") {
      if (normalizedInput["command"] !== undefined && normalizedInput["action"] === undefined) {
        normalizedInput["action"] = normalizedInput["command"];
      }
      return {
        toolName: "skill_manage",
        input: normalizedInput,
      };
    }

    if (normalized === "chat_history" || normalized === "conversation_history" || normalized === "history_search" || normalized === "chat-history" || normalized === "conversation-history") {
      return {
        toolName: "history",
        input: normalizedInput,
      };
    }

    if (normalized === "project") {
      if (normalizedInput["name"] === undefined) {
        const nameAlias = normalizedInput["project_name"] ?? normalizedInput["projectName"] ?? normalizedInput["title"];
        if (nameAlias !== undefined) {
          normalizedInput["name"] = nameAlias;
        }
      }

      // The project tool's own id field is "id", not "projectId" - but "projectId" is the
      // name an LLM naturally reaches for (it's what the "task" tool uses to reference a
      // parent project), so without this fallback project({action:"get", projectId:5})
      // silently fails with "id is required".
      if (normalizedInput["id"] === undefined && normalizedInput["projectId"] !== undefined) {
        normalizedInput["id"] = normalizedInput["projectId"];
      }

      if (normalizedInput["action"] !== undefined) {
        normalizedInput["action"] = resolveCanonicalAction("project", normalizedInput["action"]);
      } else {
        const hasUpdateFields = normalizedInput["name"] !== undefined
          || normalizedInput["description"] !== undefined
          || normalizedInput["folder"] !== undefined;
        if (normalizedInput["id"] !== undefined && hasUpdateFields) {
          // id + a mutable field with no explicit action reads as "update" - checking id
          // presence first (as this used to) silently dropped the update and just
          // returned the unchanged project instead.
          normalizedInput["action"] = "update";
        } else if (normalizedInput["id"] !== undefined) {
          normalizedInput["action"] = "get";
        } else if (normalizedInput["name"] !== undefined) {
          normalizedInput["action"] = "create";
        } else {
          normalizedInput["action"] = "list";
        }
      }
    }

    if (normalized === "task" && normalizedInput["action"] === undefined) {
      const hasUpdateSignalFields = normalizedInput["status"] !== undefined ||
        normalizedInput["priority"] !== undefined ||
        normalizedInput["result"] !== undefined ||
        normalizedInput["projectId"] !== undefined ||
        normalizedInput["project_id"] !== undefined ||
        normalizedInput["subtasks"] !== undefined;
      const hasMutableFields = hasUpdateSignalFields
        || normalizedInput["title"] !== undefined
        || normalizedInput["description"] !== undefined;

      if (normalizedInput["id"] !== undefined && hasMutableFields) {
        // id + any mutable field with no explicit action reads as "update" - checking id
        // presence first (as this used to) silently dropped the change and just
        // returned the task unchanged instead.
        normalizedInput["action"] = "update";
      } else if (normalizedInput["id"] !== undefined) {
        normalizedInput["action"] = "get";
      } else if (normalizedInput["title"] !== undefined || normalizedInput["description"] !== undefined) {
        normalizedInput["action"] = "create";
      } else if (hasUpdateSignalFields) {
        normalizedInput["action"] = "update";
      } else {
        normalizedInput["action"] = "list";
      }
    }

    if (normalized === "task" && normalizedInput["action"] !== undefined) {
      normalizedInput["action"] = resolveCanonicalAction("task", normalizedInput["action"]);

      const normalizedAction = String(normalizedInput["action"] ?? "").toLowerCase();
      if (normalizedAction === "get") {
        const status = String(normalizedInput["status"] ?? "").toLowerCase();
        const hasUpdateFields = ["status", "priority", "result", "subtasks", "title", "description", "projectId", "project_id"].some(
          (key) => normalizedInput[key] !== undefined
        );
        if (hasUpdateFields) {
          if (status === "completed") {
            normalizedInput["action"] = "complete";
          } else if (status === "failed") {
            normalizedInput["action"] = "fail";
          } else if (status === "running") {
            normalizedInput["action"] = "start";
          } else {
            normalizedInput["action"] = "update";
          }
        }
      }

      const legacyTaskId = String(normalizedInput["id"] ?? "").trim().match(/^task_(\d+)$/i);
      if (legacyTaskId?.[1]) {
        normalizedInput["id"] = Number(legacyTaskId[1]);
      }
    }

    if (normalized === "workflow" && normalizedInput["action"] === undefined) {
      if (normalizedInput["id"] !== undefined) {
        normalizedInput["action"] = "get";
      } else if (normalizedInput["name"] !== undefined) {
        normalizedInput["action"] = "create";
      } else {
        normalizedInput["action"] = "list";
      }
    }

    if (normalized === "gateway") {
      // Field-name aliasing: models routinely call this tool with natural field names
      // instead of its exact schema — most notably "content" (Discord's OWN API field),
      // plus "text"/"body" for the message and "channel"/"to"/"target" for the destination.
      // Without this, a perfectly-intended send fails as "missing message/target". Map the
      // common variants onto the canonical fields BEFORE action inference below.
      const g = normalizedInput;
      const firstFilled = (...keys: string[]): unknown =>
        keys.map((k) => g[k]).find((v) => v !== undefined && v !== null && String(v).trim() !== "");
      if (g["message"] === undefined || String(g["message"] ?? "").trim() === "") {
        const m = firstFilled("content", "text", "body", "msg", "messageContent");
        if (m !== undefined) g["message"] = m;
      }
      if (
        (g["channelId"] === undefined || String(g["channelId"] ?? "").trim() === "") &&
        (g["externalConversationId"] === undefined || String(g["externalConversationId"] ?? "").trim() === "")
      ) {
        const c = firstFilled("channel", "channelName", "channel_id", "to", "target", "recipient", "chatId", "chat_id");
        if (c !== undefined) g["channelId"] = c;
      }
      if (g["portal"] === undefined || String(g["portal"] ?? "").trim() === "") {
        const p = firstFilled("platform", "service", "provider");
        if (p !== undefined) g["portal"] = p;
      }
    }

    if (normalized === "gateway" && normalizedInput["action"] === undefined) {
      if (normalizedInput["message"] !== undefined) {
        normalizedInput["action"] = "send";
      } else {
        normalizedInput["action"] = "list_configs";
      }
    }

    if (normalized === "plan" && normalizedInput["action"] === undefined) {
      normalizedInput["action"] = normalizedInput["feedback"] !== undefined ? "refine" : "create";
    }

    // A model can still emit a loaded skill's slug as if it were a tool
    // ([TOOL:datum-uhrzeit-tag()]). Skills are guidance, not commands: never try to execute
    // them. The guarded fallback only re-reads the already-loaded documentation, preserving a
    // useful recovery path for older prompts/models without producing an execution error.
    // Guarded against real tool names ("plan" and "memory" exist as both a tool and a skill
    // slug) so this never hijacks a genuine tool call for one of those.
    if (
      this.activeSkillSlugsForRun.has(normalized) &&
      !this.executor.listTools().some((tool) => tool.name === normalized)
    ) {
      return {
        toolName: "skill_manage",
        input: { action: "view", name: normalized },
      };
    }

    // Legacy prompts sometimes explicitly ask for skill_manage(action:"execute"). An active
    // skill is already present in the system context and is normally documentation-only, so
    // downgrade that request to a harmless lookup rather than failing because it has no script.
    if (
      normalized === "skill_manage" &&
      String(normalizedInput["action"] ?? "").toLowerCase() === "execute" &&
      this.activeSkillSlugsForRun.has(String(normalizedInput["name"] ?? normalizedInput["skillName"] ?? "").trim().toLowerCase())
    ) {
      normalizedInput["action"] = "view";
      delete normalizedInput["input"];
      delete normalizedInput["context"];
      delete normalizedInput["script_file"];
    }

    // Generic tool-name alias resolution (e.g. browser_control -> browser, task_split -> task)
    // applied at EXTRACTION time so batch execution never receives an unknown tool name. The
    // per-tool action is canonicalized too (e.g. browser navigate -> goto), which the earlier
    // tool-specific branches only did for project/task. Only names that are NOT already a real
    // registered tool are alias-resolved, so a genuine tool call is never remapped.
    const isRealTool = this.executor.listTools().some((tool) => tool.name === normalized);
    const targetTool = isRealTool ? normalized : resolveToolAlias(normalized);

    if (typeof normalizedInput["action"] === "string" && TOOL_ACTION_ALIAS_MAP[targetTool]) {
      normalizedInput["action"] = resolveCanonicalAction(targetTool, normalizedInput["action"]);
    }

    return { toolName: targetTool, input: normalizedInput };
  }

  async preflightToolInput(
    toolName: string,
    input: Record<string, unknown>,
    controls: AgentRuntimeControls
  ): Promise<{ ok: true; input: Record<string, unknown> } | { ok: false; error: string }> {
    // Resolve tool aliases FIRST (e.g., "task_split" -> "task")
    const resolvedToolName = resolveToolAlias(toolName);
    const normalizedName = resolvedToolName.trim().toLowerCase();
    let normalizedInput: Record<string, unknown> = { ...input };

    // Phase 2: Apply input normalization pipeline
    const normResult = await this.inputNormalizer.normalize(normalizedName, normalizedInput);
    if (normResult.transformations.length > 0) {
      normalizedInput = normResult.normalized;
      this.logger.debug("Input normalized", {
        toolName: normalizedName,
        transformations: normResult.transformations.map((t) => `${t.field}: ${t.via}`),
      });
    }
    if (normResult.warnings.length > 0) {
      this.logger.warn("Input normalization warnings", { toolName: normalizedName, warnings: normResult.warnings });
    }

    if (normalizedName === "shell" && normalizedInput["timeout"] === undefined) {
      normalizedInput["timeout"] = controls.shellToolTimeoutMs;
    }
    if (normalizedName === "http" && normalizedInput["timeout"] === undefined) {
      normalizedInput["timeout"] = controls.httpToolTimeoutMs;
    }
    if (normalizedName === "git" && normalizedInput["timeout"] === undefined) {
      normalizedInput["timeout"] = controls.gitToolTimeoutMs;
    }
    if (normalizedName === "browser") {
      if (normalizedInput["timeout"] === undefined) {
        normalizedInput["timeout"] = controls.browserToolTimeoutMs;
      }
      if (normalizedInput["timeoutMs"] === undefined) {
        normalizedInput["timeoutMs"] = controls.browserToolTimeoutMs;
      }

      const browserAction = String(normalizedInput["action"] ?? "").trim().toLowerCase();
      // screenshot_url and stream_start can ALSO launch (or reuse) a session, via the same
      // resolveOrLaunchSession() path as "launch" itself - without these settings injected
      // here too, a macro call that ends up creating a fresh browser would silently ignore
      // BROWSER_HEADLESS_MODE and the other launch-time settings that "launch" honors.
      if (browserAction === "launch" || browserAction === "screenshot_url" || browserAction === "stream_start") {
        // Only applies the global reuse PREFERENCE when the caller left both newSession AND
        // sessionId unset - an explicit sessionId is a request for a dedicated, NAMED session
        // (see resolveOrLaunchSession in browser.ts), and BROWSER_REUSE_SESSION:false would
        // otherwise inject newSession:true here on every single call, which forces that named
        // session to be closed and relaunched from scratch each time (losing all navigation/
        // interaction state) - silently defeating the entire point of naming it in the first
        // place. A caller that names its own session already opted into keeping it across
        // calls; the global "always start fresh" preference is for callers with no session
        // identity of their own to protect.
        if (normalizedInput["newSession"] === undefined && normalizedInput["sessionId"] === undefined) {
          normalizedInput["newSession"] = !controls.browserReuseSession;
        }
        if (normalizedInput["headless"] === undefined) {
          normalizedInput["headless"] = controls.browserHeadless;
        }
        if (normalizedInput["viewport"] === undefined) {
          normalizedInput["viewport"] = { width: controls.browserViewportWidth, height: controls.browserViewportHeight };
        }
        if (normalizedInput["executablePath"] === undefined && controls.browserExecutablePath) {
          normalizedInput["executablePath"] = controls.browserExecutablePath;
        }
        if (normalizedInput["userAgent"] === undefined && controls.browserUserAgent) {
          normalizedInput["userAgent"] = controls.browserUserAgent;
        }
        if (normalizedInput["disableImages"] === undefined) {
          normalizedInput["disableImages"] = controls.browserDisableImages;
        }
        if (normalizedInput["blockResources"] === undefined) {
          normalizedInput["blockResources"] = controls.browserBlockResources;
        }
        if (normalizedInput["hideAutomation"] === undefined) {
          normalizedInput["hideAutomation"] = controls.browserHideAutomation;
        }
        if (normalizedInput["cookieDetection"] === undefined) {
          normalizedInput["cookieDetection"] = controls.browserCookieDetection;
        }
        if (normalizedInput["proxyUrl"] === undefined && controls.browserProxyUrl) {
          normalizedInput["proxyUrl"] = controls.browserProxyUrl;
        }
      }
      if (browserAction === "screenshot") {
        // A plain screenshot can reuse the frame already rendered in the user's live
        // browser bubble. Mark that preference before injecting configured capture
        // defaults, so explicit file/format/quality/full-page requests remain exact.
        if (
          normalizedInput["preferLive"] === undefined
          && normalizedInput["filePath"] === undefined
          && normalizedInput["fullPage"] === undefined
          && normalizedInput["screenshotFormat"] === undefined
          && normalizedInput["screenshotQuality"] === undefined
        ) {
          normalizedInput["preferLive"] = true;
        }
        if (normalizedInput["screenshotFormat"] === undefined) {
          normalizedInput["screenshotFormat"] = controls.browserScreenshotFormat;
        }
        if (normalizedInput["screenshotQuality"] === undefined) {
          normalizedInput["screenshotQuality"] = controls.browserScreenshotQuality;
        }
      }
    }

    if (normalizedName === "filesystem") {
      // Defaults for the filesystem tool's own read/search limits, configurable via
      // Settings -> Agent -> Datei-Limits (separate tiers for the standard agent and coding
      // runs). Only injected when the model didn't specify its own value, so an explicit
      // request always wins.
      const fsAction = String(normalizedInput["action"] ?? "").trim().toLowerCase();
      if (fsAction === "read") {
        if (normalizedInput["limit"] === undefined) {
          normalizedInput["limit"] = controls.filesystemReadDefaultLines;
        }
        if (normalizedInput["maxBytes"] === undefined) {
          normalizedInput["maxBytes"] = controls.filesystemReadMaxBytes;
        }
        if (normalizedInput["maxLineChars"] === undefined) {
          normalizedInput["maxLineChars"] = controls.filesystemReadMaxLineChars;
        }
      } else if (fsAction === "glob" && normalizedInput["maxResults"] === undefined) {
        normalizedInput["maxResults"] = controls.filesystemGlobMaxResults;
      } else if (fsAction === "grep" && normalizedInput["maxResults"] === undefined) {
        normalizedInput["maxResults"] = controls.filesystemGrepMaxResults;
      }
    }

    if (!(await this.executor.hasTool(normalizedName))) {
      return { ok: false, error: `Unknown tool '${normalizedName}'` };
    }

    if (!isToolActive(normalizedName, this.getToolManifests(), new Set(controls.enabledOptionalTools))) {
      return { ok: false, error: `Tool '${normalizedName}' is disabled. Enable it in Settings -> Tools.` };
    }

    if (normalizedName === "http" && normalizedInput["action"] === undefined && normalizedInput["url"] !== undefined) {
      normalizedInput["action"] = "get";
    }

    if (normalizedName === "filesystem") {
      const action = String(normalizedInput["action"] ?? "").toLowerCase();
      const path = normalizedInput["path"];
      if (!action) return { ok: false, error: "filesystem: 'action' parameter required. Valid actions: read, write, append, edit, edit_lines, delete, list, mkdir, exists, stat, move, copy" };
      if (!path || String(path).trim().length === 0) {
        return { ok: false, error: "filesystem: 'path' parameter is REQUIRED and must not be empty. Provide the file or directory path you want to operate on. Example: filesystem({action:'read', path:'data/file.txt'})" };
      }
      if (action === "write" || action === "append") {
        // Resolve the body with the SAME rule the tool itself uses - field aliases included.
        // These two checks used to disagree: the tool accepted nine alias names, the preflight
        // demanded a literal string in `content`, so a write emitted as `file_text` (Anthropic's
        // own text-editor convention) was rejected before the tool could ever have handled it.
        // The model, told to "pass content as a string", re-sent the same call - which is how a
        // writable file turned into ten identical failures and a killed run.
        const resolvedContent = extractFileContent(normalizedInput, String(path));
        if (resolvedContent === undefined) {
          return {
            ok: false,
            error:
              `filesystem:${action} needs the file body. Pass it as a plain string in 'content' ` +
              `in this SAME call - not in a separate message, and not as a description of the file.`,
          };
        }
        // An empty body is refused HERE rather than at the tool, so the self-repair pass gets a
        // chance to re-issue the write with the full content. Its overwhelmingly common cause is
        // a call cut off mid-content, which the JSON repair pass closes into `content: ""` - see
        // EMPTY_CONTENT_ERROR. Writing it would silently produce a 0-byte file and report success.
        if (resolvedContent === "" && !isIntentionalEmptyWrite(normalizedInput)) {
          return { ok: false, error: EMPTY_CONTENT_ERROR };
        }
        // Normalise onto `content` so downstream (tool, hooks, logging) sees one canonical shape.
        normalizedInput["content"] = resolvedContent;
      }
      if (action === "edit") {
        if (typeof normalizedInput["oldString"] !== "string" || String(normalizedInput["oldString"]).trim().length === 0) {
          return { ok: false, error: "filesystem:edit requires non-empty string field 'oldString' (the exact existing text to replace). Also provide 'newString'." };
        }
        if (typeof normalizedInput["newString"] !== "string") {
          return { ok: false, error: "filesystem:edit requires string field 'newString' (use \"\" to delete the matched text)." };
        }
      }
      if (action === "edit_lines") {
        const startLine = Number(normalizedInput["startLine"]);
        const endLine = Number(normalizedInput["endLine"]);
        if (!Number.isInteger(startLine) || startLine < 1) {
          return { ok: false, error: "filesystem:edit_lines requires integer field 'startLine' (1-based, inclusive)." };
        }
        if (!Number.isInteger(endLine) || endLine < startLine - 1) {
          return { ok: false, error: "filesystem:edit_lines requires integer field 'endLine' >= startLine - 1 (startLine - 1 means insert with nothing removed)." };
        }
        const resolvedContent = extractFileContent(normalizedInput, String(path));
        if (resolvedContent === undefined) {
          return {
            ok: false,
            error: "filesystem:edit_lines needs the replacement text in 'content' (use \"\" to delete the line range).",
          };
        }
        normalizedInput["content"] = resolvedContent;
      }
      if (action === "move" && String(normalizedInput["destination"] ?? "").trim().length === 0) {
        return { ok: false, error: "filesystem:move requires field 'destination'" };
      }
      if (normalizedInput["basePath"] !== undefined && String(normalizedInput["basePath"]).trim().length === 0) {
        return { ok: false, error: "filesystem: basePath must not be empty when provided" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "http") {
      const action = String(normalizedInput["action"] ?? "").toLowerCase();
      if (!action) return { ok: false, error: "http: action is required" };
      const url = String(normalizedInput["url"] ?? "").trim();
      const baseUrl = String(normalizedInput["baseUrl"] ?? "").trim();
      const path = String(normalizedInput["path"] ?? "").trim();
      if (!url && !(baseUrl && path)) {
        return { ok: false, error: "http: provide 'url' or both 'baseUrl' and 'path'" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "shell") {
      const command = normalizedInput["command"];
      if (!command || String(command).trim().length === 0) {
        return { ok: false, error: "shell: command is required" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "project") {
      const action = String(normalizedInput["action"] ?? "").toLowerCase();
      if (!action) return { ok: false, error: "project: action is required" };
      if ((action === "get" || action === "update" || action === "delete") && !Number.isFinite(Number(normalizedInput["id"]))) {
        return { ok: false, error: `project:${action} requires numeric field 'id'` };
      }
      if (action === "create" && String(normalizedInput["name"] ?? "").trim().length === 0) {
        return { ok: false, error: "project:create requires field 'name'" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "task") {
      const action = String(normalizedInput["action"] ?? "").toLowerCase();
      const legacyTaskId = String(normalizedInput["id"] ?? "").trim().match(/^task_(\d+)$/i);
      if (legacyTaskId?.[1]) {
        normalizedInput["id"] = Number(legacyTaskId[1]);
      }
      if (!action) return { ok: false, error: "task: action is required" };
      if (["get", "update", "start", "complete", "fail", "delete"].includes(action)) {
        if (!Number.isFinite(Number(normalizedInput["id"]))) {
          return { ok: false, error: `task:${action} requires numeric field 'id'` };
        }
      }
      if (action === "create" && String(normalizedInput["title"] ?? "").trim().length === 0) {
        return { ok: false, error: "task:create requires field 'title'" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "skill_manage") {
      const rawAction = String(normalizedInput["action"] ?? "").toLowerCase();
      const actionAliases: Record<string, string> = {
        edit_skill: "rename",
      };
      const action = actionAliases[rawAction] ?? rawAction;
      normalizedInput["action"] = action;
      if (normalizedInput["skillName"] !== undefined && normalizedInput["name"] === undefined) {
        normalizedInput["name"] = normalizedInput["skillName"];
      }
      if (normalizedInput["path"] !== undefined && normalizedInput["name"] === undefined) {
        const pathValue = String(normalizedInput["path"] ?? "").replaceAll("\\", "/");
        const pathMatch = pathValue.match(/(?:^|\/)skills\/([^/]+)\.md$/i);
        if (pathMatch?.[1]) {
          normalizedInput["name"] = pathMatch[1];
        }
      }
      if (normalizedInput["oldSkillName"] !== undefined && normalizedInput["old_name"] === undefined) {
        normalizedInput["old_name"] = normalizedInput["oldSkillName"];
      }
      if (normalizedInput["newSkillName"] !== undefined && normalizedInput["new_name"] === undefined) {
        normalizedInput["new_name"] = normalizedInput["newSkillName"];
      }
      if (!action) return { ok: false, error: "skill_manage: action is required" };
      if (["view", "create", "patch", "edit", "delete", "write_file", "remove_file"].includes(action)) {
        if (String(normalizedInput["name"] ?? "").trim().length === 0) {
          return { ok: false, error: `skill_manage:${action} requires field 'name'` };
        }
      }
      if (action === "rename") {
        if (String(normalizedInput["oldSkillName"] ?? normalizedInput["old_name"] ?? normalizedInput["name"] ?? "").trim().length === 0) {
          return { ok: false, error: "skill_manage:rename requires field 'oldSkillName'" };
        }
        if (String(normalizedInput["newSkillName"] ?? normalizedInput["new_name"] ?? "").trim().length === 0) {
          return { ok: false, error: "skill_manage:rename requires field 'newSkillName'" };
        }
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "memory") {
      const rawAction = String(normalizedInput["action"] ?? "").toLowerCase();
      const actionAliases: Record<string, string> = {
        add_memory: "add",
        query_memories: "query",
        list_memories: "list",
      };
      const action = actionAliases[rawAction] ?? rawAction;
      normalizedInput["action"] = action;
      if (!action) return { ok: false, error: "memory: action is required" };
      if (!["query", "add", "replace", "remove", "list", "batch", "pending_list", "approve"].includes(action)) {
        return { ok: false, error: `memory: unknown action '${action}'` };
      }
      if (action === "query" && String(normalizedInput["query"] ?? "").trim().length === 0) {
        return { ok: false, error: "memory:query requires field 'query'" };
      }
      if (action === "add" && String(normalizedInput["content"] ?? "").trim().length === 0) {
        return { ok: false, error: "memory:add requires field 'content'" };
      }
      if (["replace", "remove"].includes(action) && String(normalizedInput["oldText"] ?? "").trim().length === 0) {
        return { ok: false, error: `memory:${action} requires field 'oldText'` };
      }
      if (action === "replace" && String(normalizedInput["content"] ?? "").trim().length === 0) {
        return { ok: false, error: "memory:replace requires field 'content'" };
      }
      if (action === "batch") {
        if (!Array.isArray(normalizedInput["operations"]) || (normalizedInput["operations"] as unknown[]).length === 0) {
          return { ok: false, error: "memory:batch requires non-empty field 'operations'" };
        }
      }
      if (action === "approve" && String(normalizedInput["pendingId"] ?? "").trim().length === 0) {
        return { ok: false, error: "memory:approve requires field 'pendingId'" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "workflow") {
      const rawAction = String(normalizedInput["action"] ?? "").toLowerCase();
      const actionAliases: Record<string, string> = {
        create_graph: "create",
      };
      const action = actionAliases[rawAction] ?? rawAction;
      normalizedInput["action"] = action;
      if (!action) return { ok: false, error: "workflow: action is required" };
      if (!["list", "get", "create", "update", "run", "resume", "delete"].includes(action)) {
        return { ok: false, error: `workflow: unknown action '${action}'` };
      }
      if (["get", "update", "run", "resume", "delete"].includes(action)) {
        if (String(normalizedInput["id"] ?? "").trim().length === 0) {
          return { ok: false, error: `workflow:${action} requires field 'id'` };
        }
      }
      if (action === "create" && String(normalizedInput["name"] ?? "").trim().length === 0) {
        return { ok: false, error: "workflow:create requires field 'name'" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "plan") {
      const action = String(normalizedInput["action"] ?? "create").toLowerCase() === "refine" ? "refine" : "create";
      normalizedInput["action"] = action;
      if (action === "create" && String(normalizedInput["goal"] ?? "").trim().length === 0) {
        return { ok: false, error: "plan:create requires field 'goal'" };
      }
      if (action === "refine") {
        if (!normalizedInput["plan"] || typeof normalizedInput["plan"] !== "object") {
          return { ok: false, error: "plan:refine requires field 'plan' (the existing plan object returned by plan:create)" };
        }
        if (String(normalizedInput["feedback"] ?? "").trim().length === 0) {
          return { ok: false, error: "plan:refine requires field 'feedback'" };
        }
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "history") {
      const action = String(normalizedInput["action"] ?? "").toLowerCase();
      if (!action) return { ok: false, error: "history: action is required" };
      if (!["search", "list_conversations", "get_messages", "get_conversation"].includes(action)) {
        return { ok: false, error: `history: unknown action '${action}'` };
      }
      if (["get_messages", "get_conversation"].includes(action) && !Number.isFinite(Number(normalizedInput["conversationId"]))) {
        return { ok: false, error: `history:${action} requires numeric field 'conversationId'` };
      }
      if (action === "search" && String(normalizedInput["query"] ?? "").trim().length === 0) {
        return { ok: false, error: "history:search requires field 'query'" };
      }
      return { ok: true, input: normalizedInput };
    }

    if (normalizedName === "gateway") {
      const action = String(normalizedInput["action"] ?? "").toLowerCase();
      if (!action) return { ok: false, error: "gateway: action is required" };
      if (!["list_configs", "send"].includes(action)) {
        return { ok: false, error: `gateway: unknown action '${action}'` };
      }
      if (action === "send" && String(normalizedInput["message"] ?? "").trim().length === 0) {
        return { ok: false, error: "gateway:send requires field 'message'" };
      }
      return { ok: true, input: normalizedInput };
    }

    return { ok: true, input: normalizedInput };
  }

  deriveToolRecoveryHint(toolName: string, toolInput: Record<string, unknown>, error: string): string | undefined {
    const normalizedTool = toolName.toLowerCase();
    const normalizedError = error.toLowerCase();

    if (normalizedTool === "shell") {
      if (/(grep|sed|awk|tail|head)/.test(String(toolInput["command"] ?? "")) && /(not found|konnte nicht gefunden|wurde nicht gefunden)/.test(normalizedError)) {
        return "Shell hint: On Windows use PowerShell-compatible commands or run the command via bash. Do not use Linux paths like /home/...";
      }
      if (/(\/home\/|\/dev\/null)/.test(String(toolInput["command"] ?? ""))) {
        return "Shell hint: Linux path detected. Adjust paths for Windows (e.g. C:/... or relative workspace paths).";
      }
    }

    // Filesystem recovery hints in English: recovery steps are LLM/agent-specific, not user-facing.
    if (normalizedTool === "filesystem") {
      // Some OpenAI-compatible backends occasionally combine a text marker for the local
      // checklist tool with a stale native `filesystem` envelope. Executing
      // filesystem({action:"todo"}) can never be useful; say precisely what crossed wires
      // instead of making the model infer it from the filesystem action list.
      if (String(toolInput["action"] ?? "").trim().toLowerCase() === "todo" && /unknown action/.test(normalizedError)) {
        return "Protocol hint: 'todo' is the checklist TOOL NAME, not a filesystem action. Do not call filesystem with action:'todo'. Continue the current coding step, or call todo only as todo({action:'update', id:<step id>, status:'in_progress'|'done'}).";
      }
      if (/oldstring is not unique/.test(normalizedError)) {
        return "Expand oldString with more surrounding context to make it unique, or set replaceAll:true to replace all occurrences. For a very long or highly repetitive block, action:'edit_lines' with startLine/endLine is often simpler than making oldString unique.";
      }
      if (/oldstring not found/.test(normalizedError)) {
        return "Re-read the file with action:'read' to see the exact text, then copy it exactly including indentation; do not retype from memory. If the block is very long, action:'edit_lines' with the line numbers from that read avoids matching text altogether.";
      }
      if (/path is outside|outside shared workspace|outside basepath scope/.test(normalizedError)) {
        return "Use a path relative to the project root: no leading /, no drive letter, no .. traversal. Example: 'src/app.ts' instead of 'C:/...'.";
      }
      if (/(file not found|path not found)/.test(normalizedError)) {
        return "Call action:'list' on the parent directory first to confirm the path exists. Example: list the directory before trying to read.";
      }
      if (/refusing to write invalid json/.test(normalizedError)) {
        return "Make a targeted edit instead of rewriting the whole file: use action:'edit' with oldString and newString to surgically fix the JSON.";
      }
      if (/read-before-write/.test(normalizedError)) {
        return "You must call action:'read' on this path first before modifying it. Read the file, then use edit or write.";
      }
      if (/requires string field.*content/.test(normalizedError)) {
        return "For write/append, pass the full content as a string in the 'content' field. Use \\n for newlines and \\\\ for backslashes.";
      }
    }

    if (normalizedTool === "browser") {
      if (/selector is required/.test(normalizedError)) {
        return "Browser hint: click needs a CSS 'selector'. For type, either pass 'selector' + 'text', or click/focus the field first and then call type with just 'text' to type into the focused element.";
      }
      if (/type requires 'text'/.test(normalizedError)) {
        return "Browser hint: the type action needs a non-empty 'text' value (optionally a 'selector' too).";
      }
      if (/browser session '.*' not found|sessionid is required/.test(normalizedError)) {
        return "Browser hint: that sessionId does not exist (it may have expired, been closed, or been mistyped/misremembered). Do NOT keep retrying the same sessionId - either omit sessionId entirely (uses/creates the shared default session), or call launch/screenshot_url with newSession:true to start a fresh one, and use the EXACT sessionId that call's own result returns for every call after it.";
      }
    }

    if (normalizedTool === "task" && /unknown task action/.test(normalizedError)) {
      return "Task hint: Allowed actions are create, list, get, update, start, complete, fail, delete.";
    }

    if (normalizedTool === "history" && /unknown history action/.test(normalizedError)) {
      return "History hint: Allowed actions are search, list_conversations, get_messages, get_conversation.";
    }

    // Gateway (Discord/Telegram/Webhook outbound) — steer the agent to self-serve: discover
    // the available config + its default channel, then retry send. These are the config-level
    // failures that field-name aliasing cannot fix; a clear recovery path lets the agent
    // operate the gateway autonomously instead of stalling.
    if (normalizedTool === "gateway") {
      if (/no matching enabled gateway config/.test(normalizedError)) {
        return "Gateway hint: First call gateway with action:'list_configs' to see the enabled portals and their ids. Then call action:'send' — pass configId (or portal, e.g. 'discord') for the one you want, plus message. Do NOT invent a configId.";
      }
      if (/no target id provided/.test(normalizedError)) {
        return "Gateway hint: This config has no default channel. Call action:'list_configs' to read each config's defaultTarget; if one is present, retry send with that config. Otherwise set channelId to the exact Discord channel id (a numeric snowflake) you want to post to.";
      }
      if (/requires field 'message'/.test(normalizedError)) {
        return "Gateway hint: action:'send' needs the message text in the 'message' field (aliases content/text/body also work). Put the full report text there.";
      }
      if (/unknown gateway action|action is required/.test(normalizedError)) {
        return "Gateway hint: Allowed actions are 'list_configs' (discover portals/channels) and 'send' (deliver a message). Use list_configs first if unsure which portal/channel exists.";
      }
    }

    if (/unknown tool/.test(normalizedError)) {
      return "Tool hint: Check the tool name against the available tools and use a known alias if applicable.";
    }

    return undefined;
  }

  /**
   * Provider/native-call framing can be wrong independently of the model's actual work.
   * Treat this narrow, known cross-tool mix-up as a recoverable protocol error: the normal
   * tool result (including its repair hint) still reaches the model, but three copies must
   * not make the coding run abort before it gets a chance to use that hint.
   */
  isRecoverableToolProtocolFailure(
    toolName: string | undefined,
    input: Record<string, unknown> | undefined,
    result: ToolResult
  ): boolean {
    if (result.success || !result.error || toolName?.toLowerCase() !== "filesystem") return false;
    const action = typeof input?.["action"] === "string" ? input["action"].trim().toLowerCase() : "";
    return action === "todo" && /unknown action:\s*todo\b/i.test(result.error);
  }

  /**
   * Deterministic, non-LLM repair: snaps invalid enum-typed parameter values (e.g. a
   * misspelled `action`) to the nearest value declared in the tool's own schema.
   */
  deriveMechanicalRepair(
    toolName: string,
    toolInput: Record<string, unknown>
  ): { toolName: string; input: Record<string, unknown> } | undefined {
    const definition = this.executor.getToolDefinitions().find((d) => d.name === toolName);
    const properties = (definition?.parameters as { properties?: Record<string, { enum?: unknown[] }> } | undefined)
      ?.properties;
    if (!properties) return undefined;

    let changed = false;
    const correctedInput: Record<string, unknown> = { ...toolInput };

    // 1. Reconcile field NAMES against the schema before looking at values.
    //
    // Models mix conventions constantly - `old_string` for `oldString`, `max_results` for
    // `maxResults`, `file_path` for `path`. Each of those is a perfectly well-formed call that
    // fails on a spelling technicality, and renaming the key is a deterministic fix that needs
    // no model round-trip. Matching is done on a normalised form (lowercase, punctuation
    // stripped), so only genuine case/separator variants collapse onto a schema field.
    const normalizeKey = (key: string): string => key.replace(/[^a-z0-9]/gi, "").toLowerCase();
    const schemaByNormalized = new Map(Object.keys(properties).map((key) => [normalizeKey(key), key]));

    /** Semantic aliases: different words for the same parameter, which normalisation cannot catch. */
    const SEMANTIC_ALIASES: Record<string, readonly string[]> = {
      path: ["filepath", "filename", "file", "targetpath", "target"],
    };

    for (const [inputKey, value] of Object.entries(toolInput)) {
      if (inputKey in properties) continue;
      const normalized = normalizeKey(inputKey);

      let schemaKey = schemaByNormalized.get(normalized);
      if (!schemaKey) {
        schemaKey = Object.keys(SEMANTIC_ALIASES).find(
          (candidate) => candidate in properties && SEMANTIC_ALIASES[candidate]!.includes(normalized)
        );
      }
      // Never overwrite a value the model already supplied under the correct name.
      if (!schemaKey || correctedInput[schemaKey] !== undefined) continue;

      correctedInput[schemaKey] = value;
      delete correctedInput[inputKey];
      changed = true;
    }

    // 2. Enum values: fix a near-miss spelling of an allowed value.
    for (const [key, schema] of Object.entries(properties)) {
      const enumValues = Array.isArray(schema?.enum)
        ? schema.enum.filter((v): v is string => typeof v === "string")
        : undefined;
      if (!enumValues || enumValues.length === 0) continue;

      // Read from correctedInput: a key renamed in step 1 must still get its value checked.
      const current = correctedInput[key];
      if (typeof current !== "string" || current.trim().length === 0) continue;
      if (enumValues.includes(current)) continue;

      const nearest = this.nearestEnumMatch(current, enumValues);
      if (nearest) {
        correctedInput[key] = nearest;
        changed = true;
      }
    }

    if (!changed) return undefined;
    return { toolName, input: correctedInput };
  }

  nearestEnumMatch(value: string, candidates: string[]): string | undefined {
    const normalized = value.trim().toLowerCase();
    let best: string | undefined;
    let bestDistance = Infinity;

    for (const candidate of candidates) {
      const candidateNormalized = candidate.toLowerCase();
      if (candidateNormalized === normalized) return candidate;
      const distance = this.levenshtein(normalized, candidateNormalized);
      const threshold = Math.max(2, Math.floor(candidateNormalized.length * 0.4));
      if (distance <= threshold && distance < bestDistance) {
        best = candidate;
        bestDistance = distance;
      }
    }

    return best;
  }

  levenshtein(a: string, b: string): number {
    const rows = a.length + 1;
    const cols = b.length + 1;
    const matrix: number[][] = Array.from({ length: rows }, (_, i) => {
      const row = new Array<number>(cols).fill(0);
      row[0] = i;
      return row;
    });
    for (let j = 0; j < cols; j++) {
      const row = matrix[0];
      if (row) row[j] = j;
    }

    for (let i = 1; i < rows; i++) {
      for (let j = 1; j < cols; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        const current = matrix[i];
        const previous = matrix[i - 1];
        if (!current || !previous) continue;
        current[j] = Math.min(
          previous[j]! + 1,
          current[j - 1]! + 1,
          previous[j - 1]! + cost
        );
      }
    }

    return matrix[rows - 1]?.[cols - 1] ?? Math.max(a.length, b.length);
  }

  /**
   * Best-effort JSON extraction from an LLM response: handles raw JSON, JSON wrapped in
   * markdown code fences, and JSON embedded with surrounding prose.
   */
  extractJsonObject(text: string): Record<string, unknown> | undefined {
    const trimmed = text.trim();
    const tryParse = (raw: string): Record<string, unknown> | undefined => {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined;
      } catch {
        return undefined;
      }
    };

    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const candidate = fenced?.[1]?.trim() ?? trimmed;

    const direct = tryParse(candidate);
    if (direct) return direct;

    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return tryParse(candidate.slice(start, end + 1));
    }

    return undefined;
  }

  /**
   * Attempts to produce a corrected {toolName, input} for a failed tool call: first via
   * deterministic schema-based fixes, then (if none apply) by asking the LLM for a
   * targeted correction. Returns undefined if no repair could be derived.
   */
  /**
   * Self-repair may fix the SHAPE of a call. It must never touch the payload.
   *
   * Two ways it silently destroyed a file, both observed:
   *   - It set `allowEmpty: true`. The empty-content error explains that flag as the way to
   *     write a 0-byte file on purpose, and the repair model reads that error - so it did the
   *     one thing that makes the complaint go away, turning "this write was truncated" into
   *     "wrote an empty file, successfully".
   *   - It re-emitted the call with a shortened or missing `content`. A small repair model
   *     asked to fix a call carrying a 6KB HTML document will not reproduce that document; it
   *     produces something shorter, and the user's file is quietly replaced by it.
   *
   * So: the file body must come out of a repair byte-identical to how it went in. Aliases are
   * resolved on both sides first, which still permits the useful repair of moving a body from
   * `file_text` to `content`. Anything else discards the repair - the acting model, which
   * actually has the content, then gets the error and can re-send it.
   */
  sanitizeRepairedInput(
    toolName: string,
    original: Record<string, unknown>,
    repaired: Record<string, unknown>
  ): Record<string, unknown> | undefined {
    if (toolName === "browser") return this.sanitizeBrowserRepair(original, repaired);
    if (toolName !== "filesystem") return repaired;

    const next = { ...repaired };
    if (original["allowEmpty"] !== true) delete next["allowEmpty"];

    const action = String(next["action"] ?? original["action"] ?? "").toLowerCase();
    if (action !== "write" && action !== "append") return next;

    const originalContent = extractFileContent(original, String(original["path"] ?? ""));
    const repairedContent = extractFileContent(next, String(next["path"] ?? ""));
    if (originalContent !== repairedContent) {
      this.logger.warn("[SELF-REPAIR] Discarded a repair that altered the file body", {
        toolName,
        originalLength: originalContent?.length ?? null,
        repairedLength: repairedContent?.length ?? null,
      });
      return undefined;
    }
    return next;
  }

  /**
   * Same principle as the filesystem guard above, applied to the browser tool's own payload
   * fields: a failed call is almost always a SHAPE problem (bad/stale sessionId, wrong selector,
   * missing param) that has nothing to do with the actual script or text being sent - but nothing
   * stops the repair LLM from also "fixing" that payload while it's at it, e.g. shortening a long
   * evaluate() script or rewording the text passed to action:"type". Both would silently run
   * something other than what the acting model intended. Scoped to the two payload fields that
   * actually carry meaningful, hard-to-reproduce content; every other browser field (selector,
   * sessionId, url, ...) is exactly the kind of thing a repair is supposed to be allowed to touch.
   */
  sanitizeBrowserRepair(
    original: Record<string, unknown>,
    repaired: Record<string, unknown>
  ): Record<string, unknown> | undefined {
    const next = { ...repaired };
    for (const field of ["script", "text"]) {
      if (!(field in original) && !(field in next)) continue;
      const originalValue = original[field];
      const repairedValue = next[field];
      if (originalValue === undefined && repairedValue === undefined) continue;
      if (originalValue === repairedValue) continue;
      this.logger.warn("[SELF-REPAIR] Discarded a browser repair that altered the payload field", {
        field,
        originalLength: typeof originalValue === "string" ? originalValue.length : null,
        repairedLength: typeof repairedValue === "string" ? repairedValue.length : null,
      });
      return undefined;
    }
    return next;
  }

  async attemptSelfRepair(
    toolName: string,
    toolInput: Record<string, unknown>,
    error: string,
    mechanicalHint: string | undefined
  ): Promise<{ toolName: string; input: Record<string, unknown> } | undefined> {
    const mechanicalFix = this.deriveMechanicalRepair(toolName, toolInput);
    if (mechanicalFix) return mechanicalFix;

    const definition = this.executor.getToolDefinitions().find((d) => d.name === toolName);
    if (!definition) return undefined;

    try {
      const messages: LLMMessage[] = [
        {
          role: "system",
          content:
            'You repair a single failed tool call. Given the tool\'s JSON schema, the input that failed, and the error, ' +
            'return ONLY a JSON object of the form {"input": {...corrected parameters...}} using the same tool. ' +
            "Keep every parameter that isn't implicated by the error unchanged. " +
            'If you cannot determine a fix, return {"input": null}.',
        },
        {
          role: "user",
          content: [
            `Tool: ${toolName}`,
            `Schema: ${JSON.stringify(definition.parameters)}`,
            `Failed input: ${JSON.stringify(toolInput)}`,
            `Error: ${error}`,
            mechanicalHint ? `Hint: ${mechanicalHint}` : undefined,
          ]
            .filter((line): line is string => Boolean(line))
            .join("\n"),
        },
      ];

      // Generous on purpose: a reasoning model spends a large chunk of its budget on hidden
      // "thinking" tokens before ever emitting the actual JSON fix, so a tight cap here cut the
      // real answer off (finish_reason "length") before it was ever written - see the same
      // reasoning at every other internal helper call's maxTokens in this file.
      const response = await this.provider.generate(messages, { temperature: 0, maxTokens: 4000 });
      const parsed = this.extractJsonObject(response.content);
      const correctedInput = parsed?.["input"];
      if (!correctedInput || typeof correctedInput !== "object" || Array.isArray(correctedInput)) return undefined;
      if (JSON.stringify(correctedInput) === JSON.stringify(toolInput)) return undefined;

      return { toolName, input: correctedInput as Record<string, unknown> };
    } catch (repairError) {
      this.logger.warn("Self-repair LLM correction failed", {
        toolName,
        error: repairError instanceof Error ? repairError.message : String(repairError),
      });
      return undefined;
    }
  }
}
