import type { DatabaseService } from "@ducki/database";
import { DEFAULT_ALWAYS_LOAD_SKILLS } from "./load-runtime-controls.js";
import type { LLMProvider } from "@ducki/providers";
import type { AgentRuntimeControls } from "./interfaces_types.js";

/** The Agent-instance values (constructor options / env) the settings-backed controls fall back to. */
export interface RuntimeControlBase {
  maxIterations: number;
  timeoutMs: number;
  qualityPassTimeoutMs: number;
  enableAutoMemory: boolean;
  enableReflection: boolean;
  maxConsecutiveToolFailures: number;
  maxRepeatedToolCall: number;
  staleReadLoopThreshold: number;
  enableAutoSkillSelection: boolean;
  autoSkillScoreThreshold: number;
  autoSkillMarginThreshold: number;
  autoSkillMinInputLength: number;
  autoSkillMinOverlap: number;
}

/**
 * Builds the AgentRuntimeControls for one run from the saved settings (flat DB keys), with the
 * Agent's own values as defaults. Moved verbatim out of agent.ts; the instance fields it used
 * to read are passed in as `base`.
 */
export class RuntimeControlsLoader {
  constructor(
    private readonly db: DatabaseService,
    private readonly provider: LLMProvider
  ) {}

  parseBooleanSetting(raw: string | undefined, fallback: boolean): boolean {
    if (raw === undefined) return fallback;
    const normalized = raw.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
    return fallback;
  }

  parseNumberSetting(raw: string | undefined, fallback: number, min: number, max?: number): number {
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    const bounded = Math.max(min, max !== undefined ? Math.min(max, parsed) : parsed);
    return Math.floor(bounded);
  }

  parseFloatSetting(raw: string | undefined, fallback: number, min: number, max?: number): number {
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(min, max !== undefined ? Math.min(max, parsed) : parsed);
  }

  /** Parses a JSON array setting of lowercase slug/name strings - shared by ENABLED_SKILLS and ENABLED_OPTIONAL_TOOLS. */
  parseSlugListSetting(rawValue: string | undefined): string[] {
    if (!rawValue || rawValue.trim().length === 0) return [];
    try {
      const parsed = JSON.parse(rawValue) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0 && /^[a-z0-9_-]+$/.test(item));
    } catch {
      return [];
    }
  }

  parseSkillBehavior(raw: string | undefined, fallback: "automatic" | "active"): "automatic" | "active" {
    if (!raw) return fallback;
    const normalized = raw.trim().toLowerCase();
    if (normalized === "automatic" || normalized === "auto") return "automatic";
    if (normalized === "active" || normalized === "all_activated") return "active";
    return fallback;
  }

  async loadRuntimeControls(base: RuntimeControlBase): Promise<AgentRuntimeControls> {
    const defaults: any = {
      maxIterations: base.maxIterations,
      timeoutMs: base.timeoutMs,
      shellToolTimeoutMs: 120_000,
      httpToolTimeoutMs: 60_000,
      browserToolTimeoutMs: 120_000,
      gitToolTimeoutMs: 120_000,
      qualityPassTimeoutMs: base.qualityPassTimeoutMs,
      enableAutoMemory: base.enableAutoMemory,
      enableReflection: base.enableReflection,
      reflectionMaxRetries: base.enableReflection ? 1 : 0,
      reflectionStoreMemory: false,
      reflectionMetaReview: false,
      reflectionPostIteration: true,
      reflectionPostIterationMinQuality: "adequate",
      codingMaxIterations: 60,
      codingEnableReflection: false,
      codingEnableVerify: false,
      lightweightMaxIterations: 10,
      chatbotMaxIterations: 5,
      costBudgetUsd: 0,
      costGovernorStop: false,
      autoDowngrade: false,
      enableVerify: false,
      verifyMaxFixAttempts: 1,
      verifyDeriveConstraints: true,
      checklistEnabled: false,
      checklistMinComplexity: "medium",
      // 3 gives the model two genuine repair chances (each failure now injects a concrete
      // repair instruction, so retries are productive rather than blind) before a step is
      // skipped — a better default especially for smaller models that need more tries.
      checklistMaxItemAttempts: 3,
      checklistSkippedPolicy: "soft",
      runJournalEnabled: true,
      enableVision: true,
      reasonerUseToolMinConfidence: 0.65,
      maxConsecutiveToolFailures: base.maxConsecutiveToolFailures,
      maxRepeatedToolCall: base.maxRepeatedToolCall,
      protocolErrorRecovery: true,
      staleReadLoopThreshold: base.staleReadLoopThreshold,
      selfRepairEnabled: true,
      // Two, not one: the first attempt is usually the free mechanical fix (a renamed field,
      // a corrected enum), which leaves no budget for the targeted LLM correction when the
      // mechanical guess was not the right one. Self-repair is the main recovery path now, so
      // it gets one real retry. Still bounded, and still capped at 3 by the settings parser.
      /**
       * Output-token ceiling for the main generation call.
       *
       * 8192 was the hard-coded value, and it is what caps how much file a model can emit in one
       * call - a moderately sized HTML page does not fit, so the write arrives truncated. Current
       * Claude models accept up to 128K here and the OpenAI-compatible path passes the number
       * straight through, so 8192 was leaving most of the budget unused. Raised to a value that
       * fits a real file while staying well inside what local runtimes handle; AGENT_MAX_OUTPUT_TOKENS
       * (or the settings page) moves it either way.
       */
      maxOutputTokens: 16384,
      selfRepairMaxAttempts: 2,
      enableAutoSkillSelection: base.enableAutoSkillSelection,
      autoSkillScoreThreshold: base.autoSkillScoreThreshold,
      autoSkillMarginThreshold: base.autoSkillMarginThreshold,
      autoSkillMinInputLength: base.autoSkillMinInputLength,
      autoSkillMinOverlap: base.autoSkillMinOverlap,
      skillBehavior: "automatic",
      autoSkillFallbackNone: true,
      enabledSkillAllowlist: [],
      enabledOptionalTools: [],
      // Provider Settings (NEW)
      providerErrorRetryPolicy: "auto",
      providerErrorMaxRetries: 3,
      providerErrorRetryBackoffMs: 1000,
      providerErrorRetryBackoffMultiplier: 2,
      providerCompressionThreshold: 80,
      providerAutoCompressOnError: true,
      providerCompressionMinChars: 50000,
      providerCredentialRotationStrategy: "auto",
      providerMaxErrorsBeforeRotation: 5,
      providerFailoverEnabled: true,
      providerFailoverStrategy: "intelligent",
      providerMaxErrorsPerProvider: 5,
      providerErrorResetWindowMs: 5 * 60 * 1000,
      providerLogClassifications: false,
      providerLogRetries: true,
      providerLogFailovers: true,
      providerDebugMode: false,
      anthropicTimeoutMs: 30000,
      anthropicMaxRetries: 3,
      anthropicExtendedThinkingEnabled: false,
      anthropicStreamingEnabled: true,
      geminiTimeoutMs: 30000,
      geminiMaxRetries: 3,
      geminiSafetyThreshold: "BLOCK_NONE",
      bedrockTimeoutMs: 30000,
      bedrockMaxRetries: 3,
      bedrockRegion: "us-east-1",
      browserReuseSession: true,
      browserHeadless: true,
      browserViewportWidth: 1440,
      browserViewportHeight: 1024,
      browserExecutablePath: "",
      browserUserAgent: "",
      browserScreenshotFormat: "jpeg",
      browserScreenshotQuality: 85,
      browserDisableImages: false,
      browserBlockResources: "tracking",
      browserHideAutomation: true,
      browserCookieDetection: false,
      browserProxyUrl: "",
      maxToolResultChars: 20000,
      maxToolResultFieldChars: 10000,
      toolResultPreviewChars: 3000,
      codingMaxToolResultChars: 60000,
      codingMaxToolResultFieldChars: 30000,
      maxContextChars: 120000,
      codingMaxContextChars: 200000,
      codingMaxContextMessages: 400,
      codingMaxContextMessageChars: 40000,
      codingPruneToolOutputs: true,
      codingPruneProtectChars: 160000,
      filesystemReadDefaultLines: 4000,
      filesystemReadMaxBytes: 1048576,
      filesystemReadMaxLineChars: 4000,
      codingFilesystemReadDefaultLines: 8000,
      codingFilesystemReadMaxBytes: 2097152,
      filesystemGlobMaxResults: 2000,
      filesystemGrepMaxResults: 1500,
      // Small local models reliably drop the "content" argument when asked to emit a large
      // multi-line file body as a native JSON tool-call (they have to correctly escape quotes/
      // newlines for the whole file inline) - see AGENT_NATIVE_TOOLS_ENABLED / Settings ->
      // Agent -> Tool-Calling. Only ever narrows what the provider already supports (an AND,
      // not an override) - turning this off can't make a backend do native calls it can't.
      enableNativeTools: true,
    };

    try {
      const rows = await this.db.getAllSettings();
      const map = new Map(rows.map((row) => [row.key, row.value]));
      const get = (key: string): string | undefined => {
        const v = map.get(key);
        return v === null || v === undefined || String(v).trim().length === 0 ? undefined : String(v);
      };

      const result: any = {
        maxIterations: this.parseNumberSetting(get("AGENT_MAX_ITERATIONS"), defaults.maxIterations, 1, 200),
        timeoutMs: this.parseNumberSetting(get("AGENT_TIMEOUT_MS"), defaults.timeoutMs, 5000, 3_600_000),
        shellToolTimeoutMs: this.parseNumberSetting(get("AGENT_TOOL_TIMEOUT_SHELL_MS"), defaults.shellToolTimeoutMs, 1000, 3_600_000),
        httpToolTimeoutMs: this.parseNumberSetting(get("AGENT_TOOL_TIMEOUT_HTTP_MS"), defaults.httpToolTimeoutMs, 1000, 3_600_000),
        browserToolTimeoutMs: this.parseNumberSetting(get("AGENT_TOOL_TIMEOUT_BROWSER_MS"), defaults.browserToolTimeoutMs, 1000, 3_600_000),
        gitToolTimeoutMs: this.parseNumberSetting(get("AGENT_TOOL_TIMEOUT_GIT_MS"), defaults.gitToolTimeoutMs, 1000, 3_600_000),
        qualityPassTimeoutMs: this.parseNumberSetting(get("AGENT_QUALITY_PASS_TIMEOUT_MS"), defaults.qualityPassTimeoutMs, 5000, 600_000),
        enableAutoMemory: this.parseBooleanSetting(get("AGENT_AUTO_MEMORY"), defaults.enableAutoMemory),
        enableReflection: this.parseBooleanSetting(get("AGENT_ENABLE_REFLECTION"), defaults.enableReflection),
        reflectionMaxRetries: this.parseNumberSetting(get("AGENT_REFLECTION_MAX_RETRIES"), defaults.reflectionMaxRetries, 0, 3),
        reflectionStoreMemory: this.parseBooleanSetting(get("AGENT_REFLECTION_STORE_MEMORY"), defaults.reflectionStoreMemory),
        reflectionMetaReview: this.parseBooleanSetting(get("AGENT_REFLECTION_META_REVIEW"), defaults.reflectionMetaReview),
        reflectionPostIteration: this.parseBooleanSetting(get("AGENT_REFLECTION_POST_ITERATION"), defaults.reflectionPostIteration),
        reflectionPostIterationMinQuality: (get("AGENT_REFLECTION_POST_ITERATION_MIN_QUALITY") ?? defaults.reflectionPostIterationMinQuality) as "poor" | "adequate" | "good" | "excellent",
        costBudgetUsd: this.parseFloatSetting(get("AGENT_COST_BUDGET_USD"), defaults.costBudgetUsd, 0, 1000),
        costGovernorStop: this.parseBooleanSetting(get("AGENT_COST_GOVERNOR_STOP"), defaults.costGovernorStop),
        autoDowngrade: this.parseBooleanSetting(get("AGENT_AUTO_DOWNGRADE"), defaults.autoDowngrade),
        codingMaxIterations: this.parseNumberSetting(get("AGENT_CODING_MAX_ITERATIONS"), defaults.codingMaxIterations, 1, 300),
        codingEnableReflection: this.parseBooleanSetting(get("AGENT_CODING_ENABLE_REFLECTION"), defaults.codingEnableReflection),
        codingEnableVerify: this.parseBooleanSetting(get("AGENT_CODING_ENABLE_VERIFY"), defaults.codingEnableVerify),
        lightweightMaxIterations: this.parseNumberSetting(get("AGENT_LIGHTWEIGHT_MAX_ITERATIONS"), defaults.lightweightMaxIterations, 1, 50),
        chatbotMaxIterations: this.parseNumberSetting(get("AGENT_CHATBOT_MAX_ITERATIONS"), defaults.chatbotMaxIterations, 1, 50),
        enableVerify: this.parseBooleanSetting(get("AGENT_ENABLE_VERIFY"), defaults.enableVerify),
        verifyMaxFixAttempts: this.parseNumberSetting(get("AGENT_VERIFY_MAX_FIX_ATTEMPTS"), defaults.verifyMaxFixAttempts, 0, 3),
        verifyDeriveConstraints: this.parseBooleanSetting(get("AGENT_VERIFY_DERIVE_CONSTRAINTS"), defaults.verifyDeriveConstraints),
        checklistEnabled: this.parseBooleanSetting(get("AGENT_CHECKLIST_ENABLED"), defaults.checklistEnabled),
        checklistMinComplexity: ((): "low" | "medium" | "high" => {
          const raw = (get("AGENT_CHECKLIST_MIN_COMPLEXITY") ?? "").toLowerCase();
          return raw === "low" || raw === "high" ? raw : defaults.checklistMinComplexity;
        })(),
        checklistMaxItemAttempts: this.parseNumberSetting(get("AGENT_CHECKLIST_MAX_ITEM_ATTEMPTS"), defaults.checklistMaxItemAttempts, 1, 5),
        checklistSkippedPolicy: (get("AGENT_CHECKLIST_SKIPPED_POLICY") ?? "").toLowerCase() === "strict" ? "strict" : defaults.checklistSkippedPolicy,
        runJournalEnabled: this.parseBooleanSetting(get("AGENT_RUN_JOURNAL_ENABLED"), defaults.runJournalEnabled),
        enableVision: this.parseBooleanSetting(get("AGENT_ENABLE_VISION"), defaults.enableVision),
        reasonerUseToolMinConfidence: this.parseFloatSetting(get("AGENT_REASONER_USE_TOOL_MIN_CONFIDENCE"), defaults.reasonerUseToolMinConfidence, 0, 1),
        maxConsecutiveToolFailures: this.parseNumberSetting(get("AGENT_MAX_TOOL_FAILURES"), defaults.maxConsecutiveToolFailures, 1, 20),
        maxRepeatedToolCall: this.parseNumberSetting(get("AGENT_MAX_REPEATED_TOOL_CALL"), defaults.maxRepeatedToolCall, 1, 20),
        protocolErrorRecovery: this.parseBooleanSetting(get("AGENT_PROTOCOL_ERROR_RECOVERY"), defaults.protocolErrorRecovery),
        staleReadLoopThreshold: this.parseNumberSetting(get("AGENT_STALE_READ_STREAK"), defaults.staleReadLoopThreshold, 2, 20),
        selfRepairEnabled: this.parseBooleanSetting(get("AGENT_SELF_REPAIR"), defaults.selfRepairEnabled),
        // Optional tighter ceiling for local runtimes (LM Studio / Ollama): reasoning and answer
        // share it, so a small model stuck in a think-loop burns the whole budget before acting.
        // Default equals the general limit (= no effect): a low value starves the answer after
        // long reasoning and cuts tool calls off mid-JSON (llama-server answers 500). 0 = off;
        // an explicit AGENT_MAX_OUTPUT_TOKENS always wins.
        maxOutputTokens: this.parseNumberSetting(
          get("AGENT_MAX_OUTPUT_TOKENS"),
          (this.provider.name === "lmstudio" || this.provider.name === "ollama")
            ? (() => {
                const cap = this.parseNumberSetting(get("AGENT_LOCAL_MAX_OUTPUT_TOKENS"), 16384, 0, 128000);
                return cap > 0 ? Math.min(defaults.maxOutputTokens, Math.max(512, cap)) : defaults.maxOutputTokens;
              })()
            : defaults.maxOutputTokens,
          512,
          128000
        ),
        selfRepairMaxAttempts: this.parseNumberSetting(get("AGENT_SELF_REPAIR_MAX_ATTEMPTS"), defaults.selfRepairMaxAttempts, 0, 3),
        enableAutoSkillSelection: this.parseBooleanSetting(get("AGENT_AUTO_SKILL_SELECTION"), defaults.enableAutoSkillSelection),
        autoSkillScoreThreshold: this.parseFloatSetting(get("AGENT_AUTO_SKILL_THRESHOLD"), defaults.autoSkillScoreThreshold, 0, 1),
        autoSkillMarginThreshold: this.parseFloatSetting(get("AGENT_AUTO_SKILL_MARGIN"), defaults.autoSkillMarginThreshold, 0, 1),
        autoSkillMinInputLength: this.parseNumberSetting(get("AGENT_AUTO_SKILL_MIN_INPUT_LEN"), defaults.autoSkillMinInputLength, 1, 2000),
        autoSkillMinOverlap: this.parseNumberSetting(get("AGENT_AUTO_SKILL_MIN_OVERLAP"), defaults.autoSkillMinOverlap, 0, 20),
        skillBehavior: this.parseSkillBehavior(get("AGENT_SKILL_BEHAVIOR"), defaults.skillBehavior),
        autoSkillFallbackNone: this.parseBooleanSetting(get("AGENT_AUTO_SKILL_FALLBACK_NONE"), defaults.autoSkillFallbackNone),
        enabledSkillAllowlist: this.parseSlugListSetting(get("ENABLED_SKILLS")),
        enabledOptionalTools: this.parseSlugListSetting(get("ENABLED_OPTIONAL_TOOLS")),
        // Unset -> the built-in core rulebook. An explicit list (even "[]") is the user's choice.
        alwaysLoadSkills: get("ALWAYS_LOAD_SKILLS") === undefined
          ? [...DEFAULT_ALWAYS_LOAD_SKILLS]
          : this.parseSlugListSetting(get("ALWAYS_LOAD_SKILLS")),
        // Provider Settings (NEW)
        providerErrorRetryPolicy: (get("AGENT_PROVIDER_ERROR_RETRY_POLICY") ?? defaults.providerErrorRetryPolicy) as any,
        providerErrorMaxRetries: this.parseNumberSetting(get("AGENT_PROVIDER_ERROR_MAX_RETRIES"), defaults.providerErrorMaxRetries, 1, 10),
        providerErrorRetryBackoffMs: this.parseNumberSetting(get("AGENT_PROVIDER_ERROR_RETRY_BACKOFF_MS"), defaults.providerErrorRetryBackoffMs, 100, 30000),
        providerErrorRetryBackoffMultiplier: this.parseFloatSetting(get("AGENT_PROVIDER_ERROR_RETRY_BACKOFF_MULTIPLIER"), defaults.providerErrorRetryBackoffMultiplier, 1, 5),
        providerCompressionThreshold: this.parseNumberSetting(get("AGENT_PROVIDER_COMPRESSION_THRESHOLD"), defaults.providerCompressionThreshold, 50, 99),
        providerAutoCompressOnError: this.parseBooleanSetting(get("AGENT_PROVIDER_AUTO_COMPRESS_ON_ERROR"), defaults.providerAutoCompressOnError),
        providerCompressionMinChars: this.parseNumberSetting(get("AGENT_PROVIDER_COMPRESSION_MIN_CHARS"), defaults.providerCompressionMinChars, 1000, 1000000),
        providerCredentialRotationStrategy: (get("AGENT_PROVIDER_CREDENTIAL_ROTATION_STRATEGY") ?? defaults.providerCredentialRotationStrategy) as any,
        providerMaxErrorsBeforeRotation: this.parseNumberSetting(get("AGENT_PROVIDER_MAX_ERRORS_BEFORE_ROTATION"), defaults.providerMaxErrorsBeforeRotation, 1, 100),
        providerFailoverEnabled: this.parseBooleanSetting(get("AGENT_PROVIDER_FAILOVER_ENABLED"), defaults.providerFailoverEnabled),
        providerFailoverStrategy: (get("AGENT_PROVIDER_FAILOVER_STRATEGY") ?? defaults.providerFailoverStrategy) as any,
        providerMaxErrorsPerProvider: this.parseNumberSetting(get("AGENT_PROVIDER_MAX_ERRORS_PER_PROVIDER"), defaults.providerMaxErrorsPerProvider, 1, 100),
        providerErrorResetWindowMs: this.parseNumberSetting(get("AGENT_PROVIDER_ERROR_RESET_WINDOW_MS"), defaults.providerErrorResetWindowMs, 60000, 3600000),
        providerLogClassifications: this.parseBooleanSetting(get("AGENT_PROVIDER_LOG_CLASSIFICATIONS"), defaults.providerLogClassifications),
        providerLogRetries: this.parseBooleanSetting(get("AGENT_PROVIDER_LOG_RETRIES"), defaults.providerLogRetries),
        providerLogFailovers: this.parseBooleanSetting(get("AGENT_PROVIDER_LOG_FAILOVERS"), defaults.providerLogFailovers),
        providerDebugMode: this.parseBooleanSetting(get("AGENT_PROVIDER_DEBUG_MODE"), defaults.providerDebugMode),
        anthropicTimeoutMs: this.parseNumberSetting(get("AGENT_ANTHROPIC_TIMEOUT_MS"), defaults.anthropicTimeoutMs, 5000, 600000),
        anthropicMaxRetries: this.parseNumberSetting(get("AGENT_ANTHROPIC_MAX_RETRIES"), defaults.anthropicMaxRetries, 0, 10),
        anthropicExtendedThinkingEnabled: this.parseBooleanSetting(get("AGENT_ANTHROPIC_EXTENDED_THINKING"), defaults.anthropicExtendedThinkingEnabled),
        anthropicStreamingEnabled: this.parseBooleanSetting(get("AGENT_ANTHROPIC_STREAMING"), defaults.anthropicStreamingEnabled),
        geminiTimeoutMs: this.parseNumberSetting(get("AGENT_GEMINI_TIMEOUT_MS"), defaults.geminiTimeoutMs, 5000, 600000),
        geminiMaxRetries: this.parseNumberSetting(get("AGENT_GEMINI_MAX_RETRIES"), defaults.geminiMaxRetries, 0, 10),
        geminiSafetyThreshold: (get("AGENT_GEMINI_SAFETY_THRESHOLD") ?? defaults.geminiSafetyThreshold) as any,
        bedrockTimeoutMs: this.parseNumberSetting(get("AGENT_BEDROCK_TIMEOUT_MS"), defaults.bedrockTimeoutMs, 5000, 600000),
        bedrockMaxRetries: this.parseNumberSetting(get("AGENT_BEDROCK_MAX_RETRIES"), defaults.bedrockMaxRetries, 0, 10),
        bedrockRegion: (get("AGENT_BEDROCK_REGION") ?? defaults.bedrockRegion) as any,
        browserReuseSession: this.parseBooleanSetting(get("BROWSER_REUSE_SESSION"), defaults.browserReuseSession),
        browserHeadless: this.parseBooleanSetting(get("BROWSER_HEADLESS_MODE"), defaults.browserHeadless),
        browserViewportWidth: this.parseNumberSetting(get("BROWSER_VIEWPORT_WIDTH"), defaults.browserViewportWidth, 320, 3840),
        browserViewportHeight: this.parseNumberSetting(get("BROWSER_VIEWPORT_HEIGHT"), defaults.browserViewportHeight, 240, 2160),
        browserExecutablePath: get("BROWSER_CUSTOM_EXECUTABLE_PATH") ?? defaults.browserExecutablePath,
        browserUserAgent: get("BROWSER_USER_AGENT") ?? defaults.browserUserAgent,
        browserScreenshotFormat: (get("BROWSER_SCREENSHOT_FORMAT") ?? defaults.browserScreenshotFormat) as "jpeg" | "png" | "webp",
        browserScreenshotQuality: this.parseNumberSetting(get("BROWSER_SCREENSHOT_QUALITY"), defaults.browserScreenshotQuality, 1, 100),
        browserDisableImages: this.parseBooleanSetting(get("BROWSER_DISABLE_IMAGES"), defaults.browserDisableImages),
        browserBlockResources: (get("BROWSER_BLOCK_RESOURCES") ?? defaults.browserBlockResources) as "none" | "tracking" | "ads" | "all",
        browserHideAutomation: this.parseBooleanSetting(get("BROWSER_DISABLE_AUTOMATION"), defaults.browserHideAutomation),
        browserCookieDetection: this.parseBooleanSetting(get("BROWSER_COOKIE_DETECTION"), defaults.browserCookieDetection),
        browserProxyUrl: get("BROWSER_PROXY_URL") ?? defaults.browserProxyUrl,
        maxToolResultChars: this.parseNumberSetting(get("AGENT_MAX_TOOL_RESULT_CHARS"), defaults.maxToolResultChars, 2000, 300000),
        maxToolResultFieldChars: this.parseNumberSetting(get("AGENT_MAX_TOOL_FIELD_CHARS"), defaults.maxToolResultFieldChars, 500, 200000),
        toolResultPreviewChars: this.parseNumberSetting(get("AGENT_TOOL_RESULT_PREVIEW_CHARS"), defaults.toolResultPreviewChars, 200, 20000),
        codingMaxToolResultChars: this.parseNumberSetting(get("AGENT_CODING_MAX_TOOL_RESULT_CHARS"), defaults.codingMaxToolResultChars, 2000, 500000),
        codingMaxToolResultFieldChars: this.parseNumberSetting(get("AGENT_CODING_MAX_TOOL_FIELD_CHARS"), defaults.codingMaxToolResultFieldChars, 500, 400000),
        maxContextChars: this.parseNumberSetting(get("AGENT_MAX_CONTEXT_CHARS"), defaults.maxContextChars, 2000, 1000000),
        codingMaxContextChars: this.parseNumberSetting(get("AGENT_CODING_MAX_CONTEXT_CHARS"), defaults.codingMaxContextChars, 2000, 2000000),
        codingMaxContextMessages: this.parseNumberSetting(get("AGENT_CODING_MAX_CONTEXT_MESSAGES"), defaults.codingMaxContextMessages, 10, 5000),
        codingMaxContextMessageChars: this.parseNumberSetting(get("AGENT_CODING_MAX_CONTEXT_MESSAGE_CHARS"), defaults.codingMaxContextMessageChars, 1000, 1000000),
        codingPruneToolOutputs: this.parseBooleanSetting(get("AGENT_CODING_PRUNE_TOOL_OUTPUTS"), defaults.codingPruneToolOutputs),
        codingPruneProtectChars: this.parseNumberSetting(get("AGENT_CODING_PRUNE_PROTECT_CHARS"), defaults.codingPruneProtectChars, 10000, 2000000),
        filesystemReadDefaultLines: this.parseNumberSetting(get("AGENT_FS_READ_DEFAULT_LINES"), defaults.filesystemReadDefaultLines, 50, 100000),
        filesystemReadMaxBytes: this.parseNumberSetting(get("AGENT_FS_READ_MAX_BYTES"), defaults.filesystemReadMaxBytes, 4096, 10485760),
        filesystemReadMaxLineChars: this.parseNumberSetting(get("AGENT_FS_READ_MAX_LINE_CHARS"), defaults.filesystemReadMaxLineChars, 200, 50000),
        codingFilesystemReadDefaultLines: this.parseNumberSetting(get("AGENT_CODING_FS_READ_DEFAULT_LINES"), defaults.codingFilesystemReadDefaultLines, 50, 200000),
        codingFilesystemReadMaxBytes: this.parseNumberSetting(get("AGENT_CODING_FS_READ_MAX_BYTES"), defaults.codingFilesystemReadMaxBytes, 4096, 20971520),
        filesystemGlobMaxResults: this.parseNumberSetting(get("AGENT_FS_GLOB_MAX_RESULTS"), defaults.filesystemGlobMaxResults, 10, 20000),
        filesystemGrepMaxResults: this.parseNumberSetting(get("AGENT_FS_GREP_MAX_RESULTS"), defaults.filesystemGrepMaxResults, 10, 20000),
        enableNativeTools: this.parseBooleanSetting(get("AGENT_NATIVE_TOOLS_ENABLED"), defaults.enableNativeTools),
      };
      return result;
    } catch {
      return defaults;
    }
  }
}
