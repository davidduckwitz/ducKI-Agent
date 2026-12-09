import type { ToolExecutor, ToolResult } from "@ducki/shared";
import { loadOptionalModule } from "@ducki/shared";
import { existsSync } from "node:fs";
import { execSync, fork, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";

type BrowserAction =
  | "detect"
  | "launch"
  | "list_pages"
  | "list_sessions"
  | "set_default"
  | "goto"
  | "click"
  | "type"
  | "press"
  | "wait"
  | "screenshot"
  | "get_content"
  | "evaluate"
  | "cookies_get"
  | "cookies_set"
  | "cookies_clear"
  | "form_fill"
  | "login"
  | "pdf"
  | "download"
  | "close"
  // Macro actions: collapse the common multi-step sequences (launch -> goto -> wait ->
  // screenshot, or goto -> wait -> evaluate) into ONE call. Each round-trip through the
  // LLM is a chance for a weak/local model to drop the real sessionId or only emit one
  // step per turn instead of the documented batch - a single macro call removes that
  // failure mode entirely for the two most common workflows.
  | "screenshot_url"
  | "verify_page"
  // Live preview: CDP screencast pushes frames from the worker to the main process as they
  // render, instead of the caller polling `screenshot` repeatedly. See browserFrameEvents.
  | "stream_start"
  | "stream_stop"
  // Raw input forwarding for the shared interactive UI surface. Coordinates are normalized
  // (0..1), so a resized sidebar and the real Puppeteer viewport stay in sync.
  | "mouse_click"
  | "mouse_drag"
  | "scroll_by"
  | "keyboard_type"
  | "keyboard_press"
  | "history_back"
  | "history_forward"
  | "reload"
  // Interaction & testing upgrades: accessibility-style element snapshot + text/role-based
  // targeting (so the model doesn't have to guess CSS selectors), page-error capture and
  // expect-style assertions, plus hover/drag&drop/select/upload/tab-switching.
  | "snapshot"
  | "get_page_errors"
  | "expect"
  | "hover"
  | "drag_drop"
  | "select"
  | "upload"
  | "switch_tab"
  // Marks the session as having changed underneath the browser (e.g. the coding agent just
  // wrote a file the page depends on) without forcing an immediate reload - see
  // "dirtySinceLastCheck" on BrowserSession for why this is separate from actually reloading.
  | "mark_dirty";

interface BrowserSession {
  browser: import("puppeteer-core").Browser;
  page: import("puppeteer-core").Page;
  launchedAt: string;
  targetUrl?: string;
  /** Puppeteer fixes headless mode at launch - it can't be toggled on a running browser.
   *  Recorded so a later launch/screenshot_url call that requests a DIFFERENT headless
   *  mode (e.g. the user just changed BROWSER_HEADLESS_MODE in Settings) can detect the
   *  mismatch and relaunch instead of silently reusing a session in the wrong mode. */
  headless: boolean;
  /** Console errors + uncaught page errors captured since the session started (or since
   *  the last get_page_errors with clear=true). See attachPageListeners(). */
  pageErrors: Array<{ type: string; text: string; url: string; timestamp: string }>;
  /** Failed network requests captured since the session started. See attachPageListeners(). */
  networkErrors: Array<{ url: string; method: string; error: string; timestamp: string }>;
  /**
   * Native JS dialogs (alert/confirm/prompt/beforeunload) auto-dismissed since the session
   * started. See attachPageListeners() - without a "dialog" handler, Puppeteer leaves an open
   * dialog blocking, which freezes EVERY page.evaluate()/page.content() call (even a trivial
   * "return document.title") until something dismisses it. Nothing ever did, so a page that
   * happened to call alert() turned every subsequent inspection into a multi-minute timeout.
   */
  dialogsAutoDismissed: Array<{ type: string; message: string; url: string; timestamp: string }>;
  /**
   * Set by action=mark_dirty (the coding agent calls this right after a successful filesystem
   * write/edit/append) whenever something the page depends on changed since the last time it was
   * inspected. Consumed by the read-only inspection actions (evaluate, get_content,
   * get_page_errors, screenshot, snapshot, expect): they reload the page once before reading if
   * this is true, then clear it.
   *
   * Deliberately NOT "reload before every inspection call" - the agent also uses these actions to
   * observe a session the USER started (e.g. watching an already-running page), and forcing a
   * reload on every single call would blow away that session's live state on every look. Only an
   * actual known change (this flag) earns a reload; repeated inspection of an unchanged page never
   * reloads, no matter how many times it's checked.
   */
  dirtySinceLastCheck: boolean;
}

interface BrowserWorkerRequest {
  id: string;
  input: Record<string, unknown>;
}

interface BrowserWorkerResponse {
  kind?: "response";
  id: string;
  result: ToolResult;
}

/** Pushed unsolicited from the worker whenever a live-streamed session renders a new frame -
 *  not a response to any pending request, so it's distinguished from BrowserWorkerResponse by
 *  `kind`. */
interface BrowserWorkerFrame {
  kind: "frame";
  sessionId: string;
  data: string;
  format: string;
  timestamp: string;
  width: number;
  height: number;
}

type BrowserWorkerMessage = BrowserWorkerResponse | BrowserWorkerFrame;

/**
 * Emits a "frame" event, `{sessionId, data, format, timestamp}`, for every screencast frame
 * received from a live-streaming session (see action="stream_start"). This module runs inside
 * apps/server's main process (the actual browser lives in the forked worker), so the server
 * can subscribe once at startup and relay frames to the UI over its own transport (socket.io)
 * without this package needing to know sockets exist.
 */
export const browserFrameEvents = new EventEmitter();
/** Every completed browser operation, whether initiated by an agent or the UI. The web app
 * uses this shared stream to build an automation-ready timeline for the current session. */
export const browserActivityEvents = new EventEmitter();

// Sessions map - kept alive in main process so they persist across worker restarts
const mainProcessSessions = new Map<string, { launchedAt: string; url?: string }>();
const sessions = new Map<string, BrowserSession>();
// The session every agent/UI reuses by default so a chat doesn't spawn its own browser
// on every run. Only cleared when that specific session is closed or has died.
let defaultSessionId: string | undefined;
// Worker-local: sessions currently live-streaming via CDP screencast, and the most recent
// frame received for each (so a `screenshot` call can return it instantly instead of paying
// for a brand-new page.screenshot() capture - see resolveScreenshot()).
const activeStreams = new Map<string, { client: import("puppeteer-core").CDPSession; onFrame: (...args: any[]) => void; consumers: Set<string> }>();
const lastFrames = new Map<string, { data: string; format: string; width: number; height: number; timestampMs: number }>();

/** A buffered live frame is only useful if it's actually recent - an active stream should
 *  refresh many times per second, so anything older than this is stale (tab backgrounded,
 *  page idle, or the stream silently died) and a real capture is safer. */
const LIVE_FRAME_MAX_AGE_MS = 1500;

function getFreshLiveFrame(sessionId: string): { data: string; format: string; width: number; height: number; timestampMs: number } | undefined {
  const frame = lastFrames.get(sessionId);
  if (!frame) return undefined;
  if (Date.now() - frame.timestampMs > LIVE_FRAME_MAX_AGE_MS) return undefined;
  return frame;
}

/** Stops the CDP screencast for a session, if one is running. Safe to call on a session that
 *  isn't streaming (no-op) - used by action=stream_stop, action=close, and session cleanup. */
async function stopStream(sessionId: string, force = false, viewerId = "legacy"): Promise<boolean> {
  const stream = activeStreams.get(sessionId);
  if (!stream) return false;
  if (!force) {
    stream.consumers.delete(viewerId);
    if (stream.consumers.size > 0) return false;
  }
  activeStreams.delete(sessionId);
  lastFrames.delete(sessionId);
  try {
    await stream.client.send("Page.stopScreencast");
  } catch {
    // Session/page may already be gone - nothing left to stop.
  }
  try {
    stream.client.off("Page.screencastFrame", stream.onFrame);
  } catch {
    // Ignore - client is being torn down anyway.
  }
  console.info(`[browser] Live stream stopped: ${sessionId}`);
  return true;
}

/**
 * True when an agent's close request should be skipped because someone in the UI is watching
 * this session live (sidebar Browser tab / voice workspace following the agent). The agent
 * routinely verifies a page with screenshot_url close=true, which made the preview the user was
 * looking at vanish a few seconds after it appeared. A close the user issues still closes.
 */
function keepOpenForViewer(sessionId: string, input: Record<string, unknown>): boolean {
  if (input["actor"] === "user") return false;
  return (activeStreams.get(sessionId)?.consumers.size ?? 0) > 0;
}

const KEPT_OPEN_NOTE =
  "Session left open: the user is watching it live in the UI. No need to close it - it is reused next time.";

async function startStream(
  sessionId: string,
  session: BrowserSession,
  input: Record<string, unknown>,
  initialConsumers?: Set<string>
): Promise<{ format: "jpeg" | "png"; maxWidth: number; maxHeight: number; consumers: number }> {
  const client = await session.page.target().createCDPSession();
  const format = (String(input["screenshotFormat"] ?? "jpeg").trim().toLowerCase() === "png" ? "png" : "jpeg") as "jpeg" | "png";
  const quality = format === "png" ? undefined : Math.max(1, Math.min(100, Number(input["screenshotQuality"] ?? 60)));
  const maxWidth = Math.max(1, Number(input["maxWidth"] ?? 960));
  const maxHeight = Math.max(1, Number(input["maxHeight"] ?? 720));
  const consumers = initialConsumers ?? new Set([String(input["viewerId"] ?? "legacy")]);
  const onFrame = (event: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }) => {
    lastFrames.set(sessionId, { data: event.data, format, width: event.metadata?.deviceWidth ?? maxWidth, height: event.metadata?.deviceHeight ?? maxHeight, timestampMs: Date.now() });
    if (typeof process.send === "function") {
      process.send({ kind: "frame", sessionId, data: event.data, format, width: event.metadata?.deviceWidth ?? maxWidth, height: event.metadata?.deviceHeight ?? maxHeight, timestamp: new Date().toISOString() } satisfies BrowserWorkerFrame);
    }
    client.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
  };
  client.on("Page.screencastFrame", onFrame as (...args: unknown[]) => void);
  await client.send("Page.startScreencast", { format, ...(quality !== undefined ? { quality } : {}), maxWidth, maxHeight });
  activeStreams.set(sessionId, { client, onFrame: onFrame as (...args: unknown[]) => void, consumers });
  return { format, maxWidth, maxHeight, consumers: consumers.size };
}
const pending = new Map<
  string,
  {
    resolve: (result: ToolResult) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
    settled: boolean;
  }
>();

let workerProcess: ChildProcess | null = null;

function ok(data: unknown): ToolResult {
  return { success: true, data };
}

function fail(error: string): ToolResult {
  return { success: false, data: null, error };
}

function isWorkerMode(): boolean {
  return process.argv.includes("--browser-worker");
}

function workerRunning(): boolean {
  return Boolean(workerProcess && workerProcess.connected && !workerProcess.killed);
}

function teardownWorker(message: string): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timeout);
    entry.reject(new Error(message));
    pending.delete(id);
  }
  workerProcess = null;
}

function ensureWorker(): ChildProcess {
  if (workerRunning() && workerProcess) return workerProcess;

  const modulePath = fileURLToPath(import.meta.url);
  const child = fork(modulePath, ["--browser-worker"], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });

  child.on("message", (payload: unknown) => {
    const message = payload as BrowserWorkerMessage;
    if (message?.kind === "frame") {
      browserFrameEvents.emit("frame", message);
      return;
    }
    if (!message?.id) return;
    const entry = pending.get(message.id);
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timeout);
    pending.delete(message.id);
    entry.resolve(message.result ?? fail("Worker returned no result"));
  });

  child.on("error", (error) => {
    teardownWorker(`Browser worker error: ${error.message}`);
  });

  child.on("exit", (code, signal) => {
    teardownWorker(`Browser worker exited (code=${code ?? "null"}, signal=${signal ?? "null"})`);
  });

  if (child.stderr) {
    child.stderr.on("data", () => {
      // Keep stderr drained to avoid blocked child process buffers.
    });
  }
  if (child.stdout) {
    child.stdout.on("data", () => {
      // Keep stdout drained to avoid blocked child process buffers.
    });
  }

  workerProcess = child;
  return child;
}

async function callWorker(input: Record<string, unknown>): Promise<ToolResult> {
  const worker = ensureWorker();
  const id = `w_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  return await new Promise<ToolResult>((resolve, reject) => {
    // The agent injects `timeoutMs` (= AGENT_TOOL_TIMEOUT_BROWSER_MS, default 120000) and
    // the long-running actions (download/login/pdf) read it too. This outer round-trip
    // guard must honor the SAME budget (+3s grace) or it kills those actions early - it
    // previously only read `input["timeout"]`, capping every browser call at ~33s
    // regardless of the configured browser timeout.
    const workerBudgetMs = Number(input["timeoutMs"] ?? input["timeout"] ?? 30000);
    const timeout = setTimeout(() => {
      const entry = pending.get(id);
      if (entry && !entry.settled) {
        entry.settled = true;
        pending.delete(id);
        reject(new Error("Browser worker timed out"));
      }
    }, workerBudgetMs + 3000);

    pending.set(id, { resolve, reject, timeout, settled: false });

    const request: BrowserWorkerRequest = { id, input };
    worker.send(request, (error) => {
      if (!error) return;
      const entry = pending.get(id);
      if (!entry || entry.settled) return;
      entry.settled = true;
      clearTimeout(entry.timeout);
      pending.delete(id);
      reject(new Error(`Failed to send request to browser worker: ${error.message}`));
    });
  });
}

// Not shipped in the desktop installer: the "browser" component pack provides it on demand.
function getPuppeteer(): Promise<typeof import("puppeteer-core")> {
  return loadOptionalModule("puppeteer-core", () => import("puppeteer-core") as Promise<typeof import("puppeteer-core")>);
}

function makeSessionId(): string {
  return `browser_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Races `promise` against a timer so a stuck `page.evaluate()` (an injected script with an
 * infinite loop, a Promise that never settles, or a renderer wedged for a reason the "dialog"
 * handler above doesn't cover) fails fast with a diagnosable message, instead of silently
 * riding the outer worker round-trip watchdog (callWorker, timeoutMs+3000) all the way out -
 * that one only reports "Browser worker timed out", with no hint that the SCRIPT is what hung.
 * Does not (cannot) cancel the underlying page-side execution; it only stops the caller from
 * waiting on it past `ms`.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(
        `${label} timed out after ${ms}ms. This usually means a native dialog (alert/confirm/prompt) is ` +
        "blocking the page, or the script contains an infinite loop / a Promise that never resolves."
      ));
    }, ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); }
    );
  });
}

function parseViewports(value: unknown): { width: number; height: number } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const width = Number(record["width"] ?? 0);
  const height = Number(record["height"] ?? 0);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
  return { width, height };
}

function windowsKnownBrowserPaths(): string[] {
  const roots = [
    process.env["PROGRAMFILES"],
    process.env["PROGRAMFILES(X86)"],
    process.env["LOCALAPPDATA"],
  ].filter((value): value is string => Boolean(value && value.trim()));

  const candidates: string[] = [];
  for (const root of roots) {
    candidates.push(join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
    candidates.push(join(root, "Google", "Chrome", "Application", "chrome.exe"));
    candidates.push(join(root, "Chromium", "Application", "chrome.exe"));
  }

  return candidates;
}

function resolveBrowserPath(): string | undefined {
  const candidates = process.platform === "win32"
    ? [
        process.env["PUPPETEER_EXECUTABLE_PATH"],
        process.env["EDGE_BIN"],
        process.env["CHROME_BIN"],
        process.env["BROWSER_PATH"],
      ]
    : [
        process.env["PUPPETEER_EXECUTABLE_PATH"],
        process.env["CHROME_BIN"],
        process.env["EDGE_BIN"],
        process.env["BROWSER_PATH"],
      ];

  const explicit = candidates.filter((value): value is string => Boolean(value && value.trim()));
  for (const candidate of explicit) {
    if (existsSync(candidate)) return candidate;
  }

  if (process.platform === "win32") {
    for (const candidate of windowsKnownBrowserPaths()) {
      if (existsSync(candidate)) return candidate;
    }
  }

  const commands = process.platform === "win32"
    ? ["where msedge", "where msedge.exe", "where chrome", "where chrome.exe"]
    : ["which google-chrome", "which chromium", "which chromium-browser", "which google-chrome-stable"];

  for (const command of commands) {
    try {
      const output = execSync(command, { encoding: "utf8", timeout: 2000 });
      const first = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      if (first && existsSync(first)) return first;
    } catch {
      // Ignore lookup failures and continue to next candidate.
    }
  }

  return undefined;
}

function browserSelectionLabel(executablePath: string): string {
  const normalized = executablePath.toLowerCase();
  if (normalized.includes("msedge")) return "Microsoft Edge";
  if (normalized.includes("chrome")) return "Google Chrome";
  if (normalized.includes("chromium")) return "Chromium";
  return "browser";
}

async function getSession(sessionId: string): Promise<BrowserSession | undefined> {
  return sessions.get(sessionId);
}

async function createSession(options: {
  /** Caller-chosen id for a "named" session (e.g. CodingAgent's per-sandbox handle) instead of
   *  an opaque auto-generated one - see resolveOrLaunchSession's doc comment for why this exists
   *  and why it deliberately does NOT become the shared defaultSessionId. */
  sessionId?: string;
  headless?: boolean;
  viewport?: { width: number; height: number };
  executablePath?: string;
  userAgent?: string;
  disableImages?: boolean;
  blockResources?: "none" | "tracking" | "ads" | "all";
  hideAutomation?: boolean;
  cookieDetection?: boolean;
  proxyUrl?: string;
}): Promise<{ sessionId: string; targetUrl?: string; browserPath?: string }> {
  const puppeteer = await getPuppeteer();
  const executablePath = options.executablePath ?? resolveBrowserPath();
  if (!executablePath) {
    throw new Error("No local browser executable found. Set PUPPETEER_EXECUTABLE_PATH, CHROME_BIN, EDGE_BIN, or BROWSER_PATH.");
  }

  const browser = await puppeteer.launch({
    headless: options.headless ?? true,
    executablePath,
    defaultViewport: options.viewport ?? { width: 1440, height: 1024 },
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      // Anti-bot detection measures
      "--disable-blink-features=AutomationControlled",
      "--disable-web-resources",
      "--disable-background-networking",
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-breakpad",
      "--disable-client-side-phishing-detection",
      "--disable-default-apps",
      "--disable-device-discovery-notifications",
      "--disable-hang-monitor",
      "--disable-sync",
      "--metrics-recording-only",
      "--mute-audio",
      "--no-first-run",
      ...(options.disableImages ? ["--blink-settings=imagesEnabled=false"] : []),
      ...(options.proxyUrl ? [`--proxy-server=${options.proxyUrl}`] : []),
    ],
  });
  const page = await browser.newPage();

  // Hide automation indicators (configurable)
  if (options.hideAutomation !== false) {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, "webdriver", {
        get: () => false,
      });
    });
  }

  // Set user agent (configurable)
  const userAgent = options.userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
  await page.setUserAgent(userAgent);

  // Set up resource blocking if enabled
  if (options.blockResources && options.blockResources !== "none") {
    const { setupResourceBlocking } = await import("./browser-features/cookie-detection.js");
    await setupResourceBlocking(page, options.blockResources);
  }

  // Detect and dismiss cookie banners if enabled
  if (options.cookieDetection) {
    const { detectAndDismissCookieBanners } = await import("./browser-features/cookie-detection.js");
    const result = await detectAndDismissCookieBanners(page);
    if (result.dismissed) {
      console.log("[browser] Cookie banner dismissed automatically");
    }
  }

  const sessionId = options.sessionId?.trim() || makeSessionId();
  const session: BrowserSession = {
    browser,
    page,
    launchedAt: new Date().toISOString(),
    headless: options.headless ?? true,
    pageErrors: [],
    networkErrors: [],
    dialogsAutoDismissed: [],
    dirtySinceLastCheck: false,
  };
  sessions.set(sessionId, session);

  // Error capture for action=get_page_errors / expect(no_page_errors): console errors,
  // uncaught page errors and failed requests are recorded per session (bounded buffers).
  // Attached to the initial page and to every tab the browser opens afterwards.
  attachPageListeners(session, page);
  // NOTE: this only wires up error capture for every tab - it must NOT bring a new target to
  // the front or reassign session.page/restart the stream. Real pages constantly spawn new
  // page-type targets that have nothing to do with the content being watched (ad popups,
  // tracker/consent iframes opened via window.open, ...). Auto-following each one used to tear
  // down and restart the live screencast against whatever that incidental target was, which
  // looked like the preview jumping back to an earlier/blank state on a loop. Deliberately
  // switching tabs is what action=switch_tab is for.
  browser.on("targetcreated", async (target) => {
    const newPage = await target.page().catch(() => null);
    if (newPage) attachPageListeners(session, newPage);
  });

  // Without this, an external crash/close of the browser process fires an unhandled
  // "disconnected"/"error" event on the Puppeteer EventEmitter, which crashes the whole
  // worker (killing every other session too). Clean up just this session instead.
  browser.on("disconnected", () => {
    console.warn(`[browser] Session '${sessionId}' disconnected (browser crashed or was closed externally)`);
    sessions.delete(sessionId);
    activeStreams.delete(sessionId);
    lastFrames.delete(sessionId);
    if (defaultSessionId === sessionId) defaultSessionId = undefined;
  });

  return { sessionId, browserPath: executablePath, targetUrl: session.targetUrl };
}

/**
 * Reuse the shared default session unless the caller explicitly asks for a brand-new
 * browser (same policy as action="launch"). Factored out of the "launch" case so the
 * macro actions (screenshot_url, verify_page) can launch-or-reuse without duplicating
 * this logic.
 */
async function resolveOrLaunchSession(
  input: Record<string, unknown>
): Promise<{ sessionId: string; session: BrowserSession; reused: boolean; browserPath?: string }> {
  const forceNew = input["newSession"] === true || input["newSession"] === "true";
  const requestedHeadless = input["headless"] === undefined ? true : input["headless"] === true || input["headless"] === "true";
  const requestedSessionId = String(input["sessionId"] ?? "").trim();

  // Named session: the caller supplied its OWN stable id (e.g. CodingAgent gives every browser
  // call in a run the same literal, deterministic id derived from the sandbox slug - see
  // pathHandlingBlock's BROWSER PREVIEW/TESTING guidance) instead of relying on whatever the
  // tool happened to auto-generate and return from a PRIOR call. That removes the fragile
  // "remember an opaque id across many LLM turns" dependency entirely: the caller always
  // reproduces the exact same string, so there is nothing to misremember.
  //
  // Deliberately does NOT touch defaultSessionId either way (create or reuse) - a named session
  // is the caller's own dedicated handle. Letting it become the shared default would just swap
  // today's problem (an unrelated caller inheriting someone else's session) for the opposite one
  // (a dedicated CodingAgent session leaking into an unrelated caller that omits sessionId).
  if (requestedSessionId) {
    const existing = sessions.get(requestedSessionId);
    if (existing && !forceNew) {
      return { sessionId: requestedSessionId, session: existing, reused: true };
    }
    if (existing && forceNew) {
      // Same name, but the caller wants a genuinely fresh browser under it - close the stale one.
      await stopStream(requestedSessionId, true);
      try {
        await existing.browser.close();
      } catch {
        // Already gone - fine, we're replacing it anyway.
      }
      sessions.delete(requestedSessionId);
    }
    const viewport = parseViewports(input["viewport"]);
    const { sessionId, browserPath } = await createSession({
      sessionId: requestedSessionId,
      headless: requestedHeadless,
      viewport,
      executablePath: typeof input["executablePath"] === "string" ? input["executablePath"] : undefined,
      userAgent: typeof input["userAgent"] === "string" ? input["userAgent"] : undefined,
      disableImages: input["disableImages"] === true || input["disableImages"] === "true",
      blockResources: (input["blockResources"] as "none" | "tracking" | "ads" | "all") || "none",
      hideAutomation: input["hideAutomation"] !== false && input["hideAutomation"] !== "false",
      cookieDetection: input["cookieDetection"] === true || input["cookieDetection"] === "true",
      proxyUrl: typeof input["proxyUrl"] === "string" ? input["proxyUrl"] : undefined,
    });
    const session = await getSession(sessionId);
    if (!session) throw new Error("Failed to create browser session");
    return { sessionId, session, reused: false, browserPath };
  }

  if (!forceNew && defaultSessionId) {
    const existing = sessions.get(defaultSessionId);
    if (existing) {
      if (existing.headless === requestedHeadless) {
        return { sessionId: defaultSessionId, session: existing, reused: true };
      }
      // Puppeteer fixes headless mode at launch - it cannot be toggled on a running
      // browser. If the caller (or a just-changed BROWSER_HEADLESS_MODE setting) now wants
      // a different mode than this session was actually launched with, reusing it would
      // silently ignore that change forever (until the session happens to die on its own).
      // Close it and launch fresh instead.
      console.info(
        `[browser] Default session '${defaultSessionId}' is headless=${existing.headless} but headless=${requestedHeadless} was requested - relaunching`
      );
      await stopStream(defaultSessionId, true);
      try {
        await existing.browser.close();
      } catch {
        // Already gone - fine, we're replacing it anyway.
      }
      sessions.delete(defaultSessionId);
      defaultSessionId = undefined;
    } else {
      // Default session died without going through "close" - fall through to relaunch.
      defaultSessionId = undefined;
    }
  }

  const viewport = parseViewports(input["viewport"]);
  const { sessionId, browserPath } = await createSession({
    headless: requestedHeadless,
    viewport,
    executablePath: typeof input["executablePath"] === "string" ? input["executablePath"] : undefined,
    userAgent: typeof input["userAgent"] === "string" ? input["userAgent"] : undefined,
    disableImages: input["disableImages"] === true || input["disableImages"] === "true",
    blockResources: (input["blockResources"] as "none" | "tracking" | "ads" | "all") || "none",
    hideAutomation: input["hideAutomation"] !== false && input["hideAutomation"] !== "false",
    cookieDetection: input["cookieDetection"] === true || input["cookieDetection"] === "true",
    proxyUrl: typeof input["proxyUrl"] === "string" ? input["proxyUrl"] : undefined,
  });
  defaultSessionId = sessionId;
  const session = await getSession(sessionId);
  if (!session) throw new Error("Failed to create browser session");
  return { sessionId, session, reused: false, browserPath };
}

async function ensureSession(input: Record<string, unknown>): Promise<{ sessionId: string; session: BrowserSession }> {
  const requestedSessionId = String(input["sessionId"] ?? "").trim();

  // No sessionId given at all (common for a fresh agent run that doesn't know one yet) -
  // fall back to the shared default session instead of failing outright.
  if (!requestedSessionId && defaultSessionId) {
    const defaultSession = sessions.get(defaultSessionId);
    if (defaultSession) {
      return { sessionId: defaultSessionId, session: defaultSession };
    }
  }

  if (!requestedSessionId) throw new Error("sessionId is required");

  const session = await getSession(requestedSessionId);
  if (session) {
    return { sessionId: requestedSessionId, session };
  }

  // Only the explicit "default" alias may resolve to another id. Silently redirecting an
  // arbitrary stale id made the UI display one session while clicks controlled another.
  if (requestedSessionId === "default") {
    const fallbackId = defaultSessionId ?? Array.from(sessions.keys())[0];
    const fallback = fallbackId ? sessions.get(fallbackId) : undefined;
    if (fallback && fallbackId) return { sessionId: fallbackId, session: fallback };
  }
  throw new Error(`Browser session '${requestedSessionId}' not found`);
}

/**
 * Reloads the session's page once if it was marked dirty (action=mark_dirty) since the last
 * inspection, then clears the flag. Called at the top of every read-only inspection action
 * (evaluate, get_content, get_page_errors, screenshot, snapshot, expect) so those actions never
 * read state from before the agent's own most recent file change - see "dirtySinceLastCheck" on
 * BrowserSession for why this is conditional instead of an unconditional reload.
 */
async function reloadIfDirty(session: BrowserSession): Promise<void> {
  if (!session.dirtySinceLastCheck) return;
  session.dirtySinceLastCheck = false;
  // Same "fresh navigation clears the console" reasoning as goto/reload above - this is the
  // path get_page_errors itself takes when the agent edited a file since the last inspection,
  // so without clearing here a fixed error would still show up after the very reload meant to
  // pick up the fix.
  session.pageErrors = [];
  session.networkErrors = [];
  await session.page.reload({ waitUntil: "domcontentloaded", timeout: 10000 }).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Interaction & testing helpers
// ---------------------------------------------------------------------------

/** Pages we already wired error-capture listeners onto (WeakSet so GC can drop pages). */
const wiredPages = new WeakSet<object>();

/**
 * Captures console errors, uncaught page errors and failed network requests into the
 * session (bounded buffers, readable via action=get_page_errors). Attached to the initial
 * page, to every tab the browser opens afterwards, and to pages switched to via switch_tab.
 */
function attachPageListeners(session: BrowserSession, page: import("puppeteer-core").Page): void {
  if (wiredPages.has(page)) return;
  wiredPages.add(page);
  const push = <T,>(arr: T[], item: T) => {
    arr.push(item);
    if (arr.length > 200) arr.splice(0, arr.length - 200);
  };
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      push(session.pageErrors, {
        type: msg.type(),
        text: msg.text().slice(0, 300),
        url: (msg.location()?.url ?? page.url()).slice(0, 300),
        timestamp: new Date().toISOString(),
      });
    }
  });
  page.on("pageerror", (err) => {
    push(session.pageErrors, {
      type: "pageerror",
      text: String(err instanceof Error ? err.message : err).slice(0, 300),
      url: page.url().slice(0, 300),
      timestamp: new Date().toISOString(),
    });
  });
  page.on("requestfailed", (req) => {
    push(session.networkErrors, {
      url: req.url().slice(0, 400),
      method: req.method(),
      error: (req.failure()?.errorText ?? "failed").slice(0, 200),
      timestamp: new Date().toISOString(),
    });
  });
  // Without this, an open alert()/confirm()/prompt() on the page blocks EVERY subsequent
  // evaluate()/content() call indefinitely - Puppeteer never auto-dismisses a native dialog.
  // Dismiss (never accept): accepting a confirm() could trigger whatever destructive action
  // the page gated behind it (e.g. "Are you sure you want to delete?"), which is exactly the
  // kind of autonomous confirmation this tool must not perform on the page's behalf.
  page.on("dialog", (dialog) => {
    push(session.dialogsAutoDismissed, {
      type: dialog.type(),
      message: dialog.message().slice(0, 300),
      url: page.url().slice(0, 300),
      timestamp: new Date().toISOString(),
    });
    dialog.dismiss().catch(() => {
      // Already handled/closed (e.g. page navigated away) - nothing to do.
    });
  });
}

/**
 * Runs inside the page (browser context). Collects visible interactive elements with an
 * accessible-ish name and a deterministic CSS selector. With `match` set, returns the
 * selector of the first element whose role/name matches, or null. Fully self-contained:
 * no outer-scope references, so it can be passed straight to page.evaluate.
 */
function collectInteractiveElements(opts: {
  maxNodes: number;
  viewportOnly?: boolean;
  match?: { text?: string; role?: string; exact?: boolean };
}): unknown {
  const buildSelector = (el: Element): string => {
    if (el.id) return `#${CSS.escape(el.id)}`;
    const testId = el.getAttribute("data-testid");
    if (testId) return `[data-testid="${CSS.escape(testId)}"]`;
    const parts: string[] = [];
    let current: Element | null = el;
    // Walk up the tree collecting a deterministic path (html > body > main > button:nth-of-type(2)).
    while (current && current.nodeType === 1 && current !== document.documentElement && current.parentElement) {
      const parentEl: Element = current.parentElement;
      let part = current.tagName.toLowerCase();
      // Same-tag sibling index via an indexed loop (a closure over the loop variable trips
      // TS's circular-inference detection in this function).
      let sameTagCount = 0;
      let sameTagIndex = 0;
      for (let i = 0; i < parentEl.children.length; i += 1) {
        const child = parentEl.children[i] as Element;
        if (child.tagName === current.tagName) {
          sameTagCount += 1;
          if (child === current) sameTagIndex = sameTagCount;
        }
      }
      if (sameTagCount > 1) part += `:nth-of-type(${sameTagIndex})`;
      parts.unshift(part);
      current = parentEl;
    }
    parts.unshift("html");
    return parts.join(" > ");
  };
  const isVisible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    return true;
  };
  const implicitRole = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    if (tag === "a" || tag === "area") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const t = (el as HTMLInputElement).type;
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset") return "button";
      return "textbox";
    }
    return "";
  };
  const nameOf = (el: Element): string => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria;
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const ref = document.getElementById(labelledBy);
      if (ref) return (ref.textContent || "").replace(/\s+/g, " ").trim();
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const label = el.labels?.[0]?.textContent;
      if (label) return label.replace(/\s+/g, " ").trim();
      if (el.placeholder) return el.placeholder;
    }
    if (el instanceof HTMLSelectElement) {
      const label = el.labels?.[0]?.textContent;
      if (label) return label.replace(/\s+/g, " ").trim();
    }
    if (el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement || el.tagName.toLowerCase() === "summary") {
      const t = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (t) return t.slice(0, 120);
    }
    const alt = (el as HTMLImageElement).alt;
    if (alt) return alt;
    const title = el.getAttribute("title");
    if (title) return title;
    const input = el as HTMLInputElement;
    if (el instanceof HTMLInputElement && input.value && (input.type === "button" || input.type === "submit")) {
      return input.value.slice(0, 120);
    }
    return "";
  };
  const normalize = (s: string): string => s.replace(/\s+/g, " ").trim();
  const match = opts.match
    ? { text: normalize(opts.match.text ?? ""), role: (opts.match.role ?? "").toLowerCase(), exact: opts.match.exact === true }
    : null;
  const els = Array.from(
    document.querySelectorAll(
      "a[href], button, input, select, textarea, summary, [role], [tabindex], [contenteditable], [onclick]"
    )
  );
  const out: Array<Record<string, unknown>> = [];
  for (const el of els) {
    if (!isVisible(el)) continue;
    const bounds = el.getBoundingClientRect();
    const inViewport = bounds.bottom >= 0 && bounds.right >= 0 && bounds.top <= window.innerHeight && bounds.left <= window.innerWidth;
    if (opts.viewportOnly && !inViewport) continue;
    const role = (el.getAttribute("role") || implicitRole(el)).toLowerCase();
    const name = nameOf(el);
    if (!name && !role) continue;
    if (match) {
      const nameMatches = match.text ? (match.exact ? normalize(name) === match.text : normalize(name).includes(match.text)) : true;
      const roleMatches = match.role ? role === match.role : true;
      if (nameMatches && roleMatches) return buildSelector(el);
      continue;
    }
    const record: Record<string, unknown> = { tag: el.tagName.toLowerCase(), role: role || "unknown" };
    record.inViewport = inViewport;
    record.bounds = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
    if (name) record.name = name.slice(0, 120);
    record.selector = buildSelector(el);
    if (el instanceof HTMLInputElement) {
      if (el.value && (el.type === "button" || el.type === "submit")) record.value = el.value.slice(0, 60);
      if (el.disabled) record.disabled = true;
      if (el.checked !== undefined) record.checked = el.checked;
      if (el.type === "checkbox" || el.type === "radio") record.inputType = el.type;
    } else if (el instanceof HTMLSelectElement) {
      if (el.disabled) record.disabled = true;
    }
    if (el instanceof HTMLAnchorElement && el.href) record.href = el.href.slice(0, 200);
    if (el.getAttribute("aria-expanded")) record.expanded = el.getAttribute("aria-expanded");
    if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") record.disabled = true;
    out.push(record);
    if (out.length >= opts.maxNodes) break;
  }
  return match ? null : out;
}

/**
 * Resolves a target for click/type/hover/etc.: a CSS `selector` wins, otherwise the element
 * is found by accessible name (`text` for click/hover, `target` for type/select/upload)
 * optionally constrained by `role`. Returns the resolved selector (a deterministic CSS
 * path generated in-page) so every action can use the same waitForSelector+click flow.
 */
async function resolveSelector(
  ctx: import("puppeteer-core").Page | import("puppeteer-core").Frame,
  input: Record<string, unknown>,
  opts: { nameKey?: "text" | "target" } = {}
): Promise<string> {
  const selector = String(input["selector"] ?? "").trim();
  if (selector) return selector;
  // `type`/`select`/`upload` carry the CONTENT in `text`, so their target name lives in
  // `target` (nameKey="target"); click/hover/expect use `text` as the target name.
  const nameKey = opts.nameKey ?? "text";
  const name = String(input[nameKey] ?? input["target"] ?? "").trim();
  const role = String(input["role"] ?? "").trim();
  const exact = input["exact"] === true || input["exact"] === "true";
  if (!name && !role) {
    throw new Error("selector is required (or pass text/target + optional role to find the element by its accessible name)");
  }
  const found = await ctx.evaluate(collectInteractiveElements, {
    maxNodes: 300,
    match: { text: name, role: role || undefined, exact },
  });
  if (!found) {
    throw new Error(`Element not found ${role ? `(role "${role}")` : ""} ${name ? `with name "${name}"` : ""} - use action=snapshot to see what's on the page`);
  }
  return String(found);
}

/**
 * Optional `frame` param: a CSS selector for an <iframe>. When given, actions run inside
 * that frame instead of the top-level document (same-origin frames; cross-origin iframes
 * are reported as an error with a hint, because Puppeteer can't reach their DOM).
 */
async function targetContext(
  session: BrowserSession,
  input: Record<string, unknown>
): Promise<{ ctx: import("puppeteer-core").Page | import("puppeteer-core").Frame; label: string }> {
  const frameSelector = String(input["frame"] ?? "").trim();
  if (!frameSelector) return { ctx: session.page, label: "page" };
  const handle = await session.page.$(frameSelector);
  if (!handle) throw new Error(`iframe "${frameSelector}" not found on the page`);
  const frame = await handle.contentFrame();
  if (!frame) {
    throw new Error(`iframe "${frameSelector}" has no accessible content frame (cross-origin or not yet loaded)`);
  }
  return { ctx: frame, label: frameSelector };
}

export const browserTool: ToolExecutor = {
  name: "browser",
  description:
    "Detect browser availability and control browser sessions using Puppeteer. HOW TO USE: " +
    "launch (optionally with url) or goto, then snapshot to list interactive elements " +
    "(role/name/selector - prefer this over guessing CSS selectors), then interact " +
    "text-based: click {text}, type {target, text}, select {option}, hover {text}; verify " +
    "with expect (text_visible, no_page_errors, ...) and get_page_errors. Example: " +
    "click {text:'Speichern'} then expect {condition:'text_visible', text:'Gespeichert'}.",
  definition: {
    name: "browser",
    description:
      "Browser automation and detection via Puppeteer. snapshot lists interactive elements " +
      "(role/name/selector); click/hover by text, type by target, select by option label; " +
      "verify with expect; check get_page_errors. Example: snapshot -> click {text:'Speichern'} " +
      "-> expect {condition:'text_visible', text:'Gespeichert'} -> get_page_errors.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description:
            "Which browser operation to run. Session: detect, launch, list_sessions, " +
            "list_pages, close. Navigation: goto, screenshot_url. Reading: screenshot " +
            "(vision), get_content, snapshot, evaluate, verify_page. Interaction: click/hover " +
            "(selector OR text+role), type (selector OR target; text=content), press, wait, " +
            "form_fill, login, select (value/option label), upload (filePaths), drag_drop, " +
            "switch_tab. Testing: expect (element_visible, element_hidden, text_visible, " +
            "text_absent, url_contains, title_contains, no_page_errors), get_page_errors. " +
            "Cookies: cookies_get/set/clear. Extras: pdf, download, stream_start/stop. Use " +
            "snapshot for real element names instead of guessing CSS selectors.",
          enum: [
            "detect",
            "launch",
            "list_pages",
            "list_sessions",
            "set_default",
            "goto",
            "click",
            "type",
            "press",
            "wait",
            "screenshot",
            "get_content",
            "evaluate",
            "cookies_get",
            "cookies_set",
            "cookies_clear",
            "form_fill",
            "login",
            "pdf",
            "download",
            "close",
            "screenshot_url",
            "verify_page",
            "stream_start",
            "stream_stop",
            "snapshot",
            "get_page_errors",
            "expect",
            "hover",
            "drag_drop",
            "select",
            "upload",
            "switch_tab",
            "mouse_click",
            "mouse_drag",
            "scroll_by",
            "keyboard_type",
            "keyboard_press",
            "history_back",
            "history_forward",
            "reload",
          ],
        },
        sessionId: {
          type: "string",
          description:
            "Browser session id. For most actions: targets an existing session (omit to use/create the shared default). " +
            "For action=launch/screenshot_url ONLY: pass your OWN chosen id (e.g. a fixed name specific to your current task) " +
            "to get a dedicated session under exactly that id - reused on every later call that passes the same id, and never " +
            "shared with an unrelated caller. Prefer this over remembering an id the tool generated for you.",
        },
        newSession: { type: "boolean", description: "For action=launch: force a brand-new browser instead of reusing the shared default session", default: false },
        url: { type: "string", description: "URL to open or navigate to" },
        selector: { type: "string", description: "CSS selector for click/type/wait/hover/select/upload. Example: '#submit-btn' or 'main button:nth-of-type(2)'" },
        // Text-based targeting: click/hover accept `text` (accessible name), type/select/
        // upload accept `target` (because `text` is the content to type). `role` narrows the
        // match (button, link, textbox, combobox, checkbox, ...). See action=snapshot.
        text: { type: "string", description: "Text to type (type) OR the accessible name of the element to target (click/hover/expect text_visible). Example: text: 'Speichern'" },
        target: { type: "string", description: "Accessible name of the element to target for type/select/upload (alternative to selector). Example: target: 'Benutzername'" },
        role: { type: "string", description: "ARIA role to narrow text/target-based lookup, e.g. button, link, textbox, combobox, checkbox. Example: role: 'button', text: 'Anmelden'" },
        exact: { type: "boolean", description: "Match the accessible name exactly (default: substring match)" },
        frame: { type: "string", description: "Optional CSS selector of an <iframe> to run the action inside (same-origin frames only)" },
        key: { type: "string", description: "Keyboard key or shortcut" },
        timeout: { type: "number", description: "Timeout in ms", default: 10000 },
        waitUntil: { type: "string", enum: ["load", "domcontentloaded", "networkidle0", "networkidle2"] },
        headless: { type: "boolean", description: "Launch browser in headless mode" },
        viewport: { type: "object", description: "Viewport size", properties: { width: { type: "number" }, height: { type: "number" } } },
        executablePath: { type: "string", description: "Optional browser executable path" },
        proxyUrl: { type: "string", description: "Optional proxy server for action=launch, e.g. http://proxy:8080" },
        filePath: { type: "string", description: "Screenshot file path" },
        screenshotFormat: { type: "string", enum: ["jpeg", "png", "webp"], description: "Screenshot image format (jpeg is the safest default for local vision models)", default: "jpeg" },
        screenshotQuality: { type: "number", description: "Screenshot compression quality 1-100 (ignored for png)", default: 85 },
        script: { type: "string", description: "JavaScript executed in page context" },
        count: { type: "number", description: "Limit for list_pages" },
        cookies: {
          type: "array",
          description: "Cookie definitions for cookies_set",
          items: { type: "object", description: "Cookie object, e.g. {name, value, domain, path, expires, httpOnly, secure}" },
        },
        cookieNames: {
          type: "array",
          description: "Cookie names to clear. Empty clears all cookies for current URL.",
          items: { type: "string" },
        },
        fields: { type: "object", description: "Map of selector to value for form_fill." },
        clearFirst: { type: "boolean", description: "Clear fields before typing in form_fill/login", default: true },
        username: { type: "string", description: "Username for login action" },
        password: { type: "string", description: "Password for login action" },
        usernameSelector: { type: "string", description: "Username input selector for login" },
        passwordSelector: { type: "string", description: "Password input selector for login" },
        submitSelector: { type: "string", description: "Submit button selector for login" },
        waitForNavigation: { type: "boolean", description: "Wait for navigation after login submit", default: true },
        format: { type: "string", description: "PDF page format (e.g. A4, Letter)", default: "A4" },
        landscape: { type: "boolean", description: "PDF landscape mode", default: false },
        printBackground: { type: "boolean", description: "Include background graphics in PDF", default: true },
        saveDir: { type: "string", description: "Directory for downloaded file" },
        timeoutMs: { type: "number", description: "Timeout in ms for download/login/navigation waits" },
        waitMs: { type: "number", description: "For action=screenshot_url without a selector: fixed delay (ms) after navigation before capturing, e.g. to let animations settle", default: 0 },
        close: { type: "boolean", description: "For action=screenshot_url: close the session immediately after capturing (use when you only need one snapshot, not further interaction)", default: false },
        extractText: { type: "boolean", description: "For action=verify_page: include up to 5000 chars of the page's visible text in the result", default: true },
        preferLive: { type: "boolean", description: "For action=screenshot: reuse a live frame from the last 1.5s when safe. Omitted means automatic reuse for a plain in-memory screenshot; false forces a fresh capture. Live frames are viewport-only." },
        fullPage: { type: "boolean", description: "For action=screenshot: capture the full scrollable page. This always forces a fresh screenshot. Fresh captures default to true." },
        maxWidth: { type: "number", description: "For action=stream_start: max frame width in px", default: 960 },
        maxHeight: { type: "number", description: "For action=stream_start: max frame height in px", default: 720 },
        viewerId: { type: "string", description: "Stable viewer id for stream_start/stream_stop so multiple UI surfaces can share one screencast safely" },
        // snapshot
        maxNodes: { type: "number", description: "For action=snapshot: max interactive elements to return", default: 120 },
        viewportOnly: { type: "boolean", description: "For action=snapshot: restrict results to the current viewport. Default false, allowing off-screen controls to be found and clicked." },
        // get_page_errors
        clear: {
          type: "boolean",
          description:
            "For action=get_page_errors: clear the captured errors after reading (default false). For action=type (selector/target form only): clear the field before typing (default true) - pass false to append to the existing value instead.",
        },
        // expect
        condition: { type: "string", enum: ["element_visible", "element_hidden", "text_visible", "text_absent", "url_contains", "title_contains", "no_page_errors"], description: "Assertion to check (polls until it passes or the timeout expires). Examples: expect {condition:'text_visible', text:'Gespeichert'}; expect {condition:'no_page_errors'}" },
        urlPart: { type: "string", description: "For action=expect condition=url_contains: substring expected in the page URL" },
        // drag_drop
        source: { type: "string", description: "For action=drag_drop: CSS selector of the draggable element" },
        sourceText: { type: "string", description: "For action=drag_drop: accessible name of the draggable element (alternative to source)" },
        sourceRole: { type: "string", description: "For action=drag_drop: role narrowing sourceText lookup" },
        html5: { type: "boolean", description: "For action=drag_drop: dispatch HTML5 DragEvents instead of mouse-based dragging", default: false },
        // select / upload
        value: { type: "string", description: "For action=select: option value to choose" },
        option: { type: "string", description: "For action=select: visible label of the option to choose (alternative to value)" },
        filePaths: { type: "array", items: { type: "string" }, description: "For action=upload: file path(s) to upload (or a comma-separated string)" },
        // switch_tab
        index: { type: "number", description: "For action=switch_tab: 0-based tab index to switch to" },
        xRatio: { type: "number", description: "Normalized horizontal pointer coordinate (0..1)" },
        yRatio: { type: "number", description: "Normalized vertical pointer coordinate (0..1)" },
        endXRatio: { type: "number", description: "Normalized drag destination X (0..1)" },
        endYRatio: { type: "number", description: "Normalized drag destination Y (0..1)" },
        deltaX: { type: "number", description: "Horizontal scroll amount in CSS pixels" },
        deltaY: { type: "number", description: "Vertical scroll amount in CSS pixels" },
      },
      required: ["action"],
    },
  },
  async execute(input: Record<string, unknown>): Promise<ToolResult> {
    const action = String(input["action"] ?? "").trim().toLowerCase() as BrowserAction;
    try {
      if (action === "detect") {
        const browserPath = resolveBrowserPath();
        return ok({
          puppeteerInstalled: true,
          browserAvailable: Boolean(browserPath),
          browserPath: browserPath ?? null,
          workerIsolated: true,
          workerRunning: workerRunning(),
        });
      }

      const result = await enqueueWorkerCall(input);

      // Track sessions in main process
      if (action === "launch" && result.success) {
        const data = result.data as Record<string, unknown> | undefined;
        const sessionId = data?.sessionId as string | undefined;
        if (sessionId) {
          mainProcessSessions.set(sessionId, {
            launchedAt: new Date().toISOString(),
            url: data?.currentUrl as string | undefined,
          });
          console.info(`[browser-main] Tracked session: ${sessionId}`);
        }
      }

      if (input["record"] !== false && !["stream_start", "stream_stop", "screenshot", "list_sessions", "set_default"].includes(action)) {
        const sensitive = new Set(["password", "cookies", "script"]);
        const params = Object.fromEntries(Object.entries(input).filter(([key]) => !sensitive.has(key) && key !== "record"));
        browserActivityEvents.emit("activity", {
          sessionId: String((result.data as Record<string, unknown> | undefined)?.["sessionId"] ?? input["sessionId"] ?? ""),
          action,
          actor: input["actor"] === "user" ? "user" : "agent",
          params,
          success: result.success,
          error: result.error,
          url: String((result.data as Record<string, unknown> | undefined)?.["url"] ?? (result.data as Record<string, unknown> | undefined)?.["currentUrl"] ?? ""),
          title: String((result.data as Record<string, unknown> | undefined)?.["title"] ?? ""),
          // An agent close the worker skipped because the user is watching (keepOpenForViewer):
          // the UI must not drop the session from its list.
          ...((action === "close" || input["close"] === true || input["close"] === "true") &&
            (result.data as Record<string, unknown> | undefined)?.["closed"] === false ? { keptOpen: true } : {}),
          timestamp: new Date().toISOString(),
        });
      }
      return result;
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  },
};

/**
 * Worker-side dispatch. Exported so tests can exercise the full action logic in-process
 * (vitest can't fork() the TS source module the way the production worker does).
 */
export async function executeInWorker(input: Record<string, unknown>): Promise<ToolResult> {
  const action = String(input["action"] ?? "").trim().toLowerCase() as BrowserAction;
  try {
    switch (action) {
      case "detect": {
        const browserPath = resolveBrowserPath();
        return ok({
          puppeteerInstalled: true,
          browserAvailable: Boolean(browserPath),
          browserPath: browserPath ?? null,
          sessions: sessions.size,
        });
      }
      case "launch": {
        // Reuse the shared default session unless the caller explicitly asks for a
        // brand-new browser - this is what stops every agent run from spawning its own
        // browser instance instead of collaborating on one.
        const { sessionId, session, reused, browserPath } = await resolveOrLaunchSession(input);
        if (!reused && browserPath) {
          console.info(`[browser] launching ${browserSelectionLabel(browserPath)} at ${browserPath}`);
        }
        console.info(`[browser] Session ${reused ? "reused" : "created"}: ${sessionId}`);
        // launch accepts `url` directly - collapses the documented launch-then-goto
        // two-step into one call, which also means a caller never needs to guess/repeat
        // a sessionId for the navigation: it's the same session, same call.
        if (input["url"]) {
          await session.page.goto(String(input["url"]), { waitUntil: "domcontentloaded" });
          session.targetUrl = session.page.url();
        }
        const result = {
          sessionId,
          reused,
          browserPath: browserPath ?? null,
          browserName: browserPath ? browserSelectionLabel(browserPath) : null,
          currentUrl: session.page.url(),
          launchedAt: session.launchedAt,
        };
        console.info(`[browser] Returning launch result:`, JSON.stringify(result));
        return ok(result);
      }
      case "list_pages": {
        const { sessionId, session } = await ensureSession(input);
        const pages = await session.browser.pages();
        const count = Math.max(1, Number(input["count"] ?? 20));
        const result = await Promise.all(
          pages.slice(0, count).map(async (page, index) => ({
            index,
            url: page.url(),
            title: await page.title().catch(() => ""),
          }))
        );
        return ok({ sessionId, pages: result });
      }
      case "list_sessions": {
        const list = await Promise.all(
          Array.from(sessions.entries()).map(async ([sessionId, session]) => ({
            sessionId,
            url: session.page.url(),
            title: await session.page.title().catch(() => ""),
            launchedAt: session.launchedAt,
            isDefault: sessionId === defaultSessionId,
          }))
        );
        return ok({ sessions: list, defaultSessionId: defaultSessionId ?? null });
      }
      case "get_content": {
        const { sessionId, session } = await ensureSession(input);
        await reloadIfDirty(session);
        const html = await session.page.content();
        const state = await session.page.evaluate(() => ({
          text: (document.body?.innerText ?? "").slice(0, 20_000),
          scroll: { x: window.scrollX, y: window.scrollY, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
          viewport: { width: window.innerWidth, height: window.innerHeight },
          activeElement: document.activeElement ? { tag: document.activeElement.tagName.toLowerCase(), id: (document.activeElement as HTMLElement).id || undefined } : null,
        }));
        return ok({ sessionId, html, length: html.length, ...state, url: session.page.url(), title: await session.page.title().catch(() => "") });
      }
      case "goto": {
        const { sessionId, session } = await ensureSession(input);
        const url = String(input["url"] ?? "").trim();
        if (!url) return fail("url is required");
        const timeout = Number(input["timeout"] ?? 10000);
        const waitUntil = String(input["waitUntil"] ?? "domcontentloaded") as "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
        // A fresh navigation starts a fresh console, same as DevTools clearing on navigation
        // (with "preserve log" off) - without this, an error from a page a fix already
        // resolved stays in pageErrors/networkErrors forever (only get_page_errors's own
        // clear=true removed it), so both the coding agent's browser-verify check and the UI
        // console panel kept reporting errors that no longer reproduce on the current page.
        session.pageErrors = [];
        session.networkErrors = [];
        await session.page.goto(url, { waitUntil, timeout });
        session.targetUrl = session.page.url();
        session.dirtySinceLastCheck = false;
        return ok({ sessionId, url: session.page.url(), title: await session.page.title() });
      }
      case "mark_dirty": {
        try {
          const { sessionId, session } = await ensureSession(input);
          session.dirtySinceLastCheck = true;
          return ok({ sessionId, dirty: true });
        } catch {
          // No active browser session yet - nothing to mark. The next real inspection will see
          // fresh state anyway since there's no stale page to begin with.
          return ok({ dirty: false });
        }
      }
      case "set_default": {
        const { sessionId, session } = await ensureSession(input);
        defaultSessionId = sessionId;
        return ok({ sessionId, isDefault: true, url: session.page.url(), title: await session.page.title() });
      }
      case "history_back":
      case "history_forward":
      case "reload": {
        const { sessionId, session } = await ensureSession(input);
        const timeout = Number(input["timeout"] ?? 10000);
        // Same reasoning as "goto" above: any of these reloads the page, so stale errors from
        // before this navigation must not survive it.
        session.pageErrors = [];
        session.networkErrors = [];
        if (action === "history_back") await session.page.goBack({ waitUntil: "domcontentloaded", timeout }).catch(() => null);
        else if (action === "history_forward") await session.page.goForward({ waitUntil: "domcontentloaded", timeout }).catch(() => null);
        else await session.page.reload({ waitUntil: "domcontentloaded", timeout });
        session.targetUrl = session.page.url();
        session.dirtySinceLastCheck = false;
        return ok({ sessionId, url: session.page.url(), title: await session.page.title() });
      }
      case "mouse_click":
      case "mouse_drag": {
        const { sessionId, session } = await ensureSession(input);
        const viewport = session.page.viewport() ?? { width: 1280, height: 720 };
        const clamp = (value: unknown): number => Math.max(0, Math.min(1, Number(value) || 0));
        const x = Math.round(clamp(input["xRatio"]) * viewport.width);
        const y = Math.round(clamp(input["yRatio"]) * viewport.height);
        if (action === "mouse_click") {
          await session.page.mouse.click(x, y, { count: Math.max(1, Math.min(2, Number(input["clickCount"] ?? 1))) });
          return ok({ sessionId, x, y, url: session.page.url() });
        }
        const endX = Math.round(clamp(input["endXRatio"]) * viewport.width);
        const endY = Math.round(clamp(input["endYRatio"]) * viewport.height);
        await session.page.mouse.move(x, y);
        await session.page.mouse.down();
        await session.page.mouse.move(endX, endY, { steps: 12 });
        await session.page.mouse.up();
        return ok({ sessionId, x, y, endX, endY, url: session.page.url() });
      }
      case "scroll_by": {
        const { sessionId, session } = await ensureSession(input);
        const deltaX = Number(input["deltaX"] ?? 0);
        const deltaY = Number(input["deltaY"] ?? 0);
        const hasPoint = Number.isFinite(Number(input["xRatio"])) && Number.isFinite(Number(input["yRatio"]));
        if (hasPoint) {
          const viewport = session.page.viewport() ?? { width: 1280, height: 720 };
          const clamp = (value: unknown) => Math.max(0, Math.min(1, Number(value) || 0));
          await session.page.mouse.move(clamp(input["xRatio"]) * viewport.width, clamp(input["yRatio"]) * viewport.height);
          // CDP wheel dispatch targets the element under the pointer, so nested editors,
          // dialogs and panels scroll correctly instead of always moving window.document.
          await session.page.mouse.wheel({ deltaX, deltaY });
          // mouse.wheel() resolves once CDP acks the input event, not once the resulting
          // scroll is committed - the compositor applies it a couple of frames later. Without
          // this, a caller that reads scroll position (or takes a snapshot) right after this
          // call can observe the pre-scroll state. Every browser action is serialized through
          // one queue per worker (see workerRequestQueue), so this wait MUST be bounded - a
          // backgrounded/occluded tab can throttle or entirely pause rAF, and an unbounded
          // wait here would then deadlock every future action on every session forever.
          await Promise.race([
            session.page.evaluate(
              () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
            ),
            new Promise((resolve) => setTimeout(resolve, 250)),
          ]).catch(() => undefined);
        } else {
          await session.page.evaluate(({ x, y }) => {
            const active = document.activeElement as HTMLElement | null;
            const target = active && active !== document.body ? active : document.scrollingElement;
            if (target && "scrollBy" in target) (target as Element).scrollBy(x, y);
            else window.scrollBy(x, y);
          }, { x: deltaX, y: deltaY });
        }
        const scroll = await session.page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }));
        return ok({ sessionId, deltaX, deltaY, scroll, url: session.page.url() });
      }
      case "keyboard_type": {
        const { sessionId, session } = await ensureSession(input);
        const text = String(input["text"] ?? "");
        if (text) await session.page.keyboard.type(text);
        return ok({ sessionId, typed: text.length, url: session.page.url() });
      }
      case "keyboard_press": {
        const { sessionId, session } = await ensureSession(input);
        const key = String(input["key"] ?? "").trim();
        if (!key) return fail("key is required");
        await session.page.keyboard.press(key as import("puppeteer-core").KeyInput);
        return ok({ sessionId, key, url: session.page.url() });
      }
      case "click": {
        const { sessionId, session } = await ensureSession(input);
        const { ctx } = await targetContext(session, input);
        const selector = await resolveSelector(ctx, input);
        const timeout = Number(input["timeout"] ?? 10000);
        await ctx.waitForSelector(selector, { timeout, visible: true });
        await ctx.click(selector);
        return ok({ sessionId, clicked: selector, url: session.page.url() });
      }
      case "type": {
        const { sessionId, session } = await ensureSession(input);
        const { ctx } = await targetContext(session, input);
        const text = String(input["text"] ?? "");
        const timeout = Number(input["timeout"] ?? 10000);
        // type uses `target`/`role` for text-based targeting because `text` is the content
        // to type (mirroring the existing no-selector flow: type into the focused element).
        const selectorRaw = String(input["selector"] ?? "").trim();
        const targetName = String(input["target"] ?? "").trim();
        const role = String(input["role"] ?? "").trim();
        if (!selectorRaw && !targetName && !role) {
          // No selector given: type into the currently-focused element. Models routinely
          // call `type` with just `text` right after a click/focus (mirroring Puppeteer's
          // page.keyboard.type semantics). Falling back here - instead of failing with
          // "selector is required" - makes that natural flow work. `text` is still required
          // because typing nothing is always a mistake.
          if (!text) return fail("type requires 'text' (optionally with 'selector' or 'target')");
          await session.page.keyboard.type(text);
          return ok({ sessionId, typed: text.length, selector: null, viaFocusedElement: true });
        }
        const selector = await resolveSelector(ctx, input, { nameKey: "target" });
        await ctx.waitForSelector(selector, { visible: true, timeout });
        await ctx.click(selector);
        // Puppeteer's ElementHandle.type() always APPENDS keystrokes - it never clears the
        // field first. A model that calls `type` again on the same field (a retry after not
        // seeing confirming feedback, or simply re-issuing the same step) silently doubled
        // the field's content instead of setting it, with no error to signal anything went
        // wrong. Default to clearing first, matching what "type this text into the field"
        // actually means to a caller - pass clear:false to append deliberately instead.
        if (input["clear"] !== false) {
          await session.page.keyboard.down("Control");
          await session.page.keyboard.press("KeyA");
          await session.page.keyboard.up("Control");
          await session.page.keyboard.press("Backspace");
        }
        await ctx.type(selector, text);
        return ok({ sessionId, typed: text.length, selector });
      }
      case "hover": {
        const { sessionId, session } = await ensureSession(input);
        const { ctx } = await targetContext(session, input);
        const selector = await resolveSelector(ctx, input);
        const timeout = Number(input["timeout"] ?? 10000);
        await ctx.waitForSelector(selector, { timeout, visible: true });
        await ctx.hover(selector);
        return ok({ sessionId, hovered: selector, url: session.page.url() });
      }
      case "snapshot": {
        const { sessionId, session } = await ensureSession(input);
        await reloadIfDirty(session);
        const { ctx, label } = await targetContext(session, input);
        const maxNodes = Math.max(1, Math.min(200, Number(input["maxNodes"] ?? 120) || 120));
        const elements = (await ctx.evaluate(collectInteractiveElements, {
          maxNodes,
          viewportOnly: input["viewportOnly"] === true || input["viewportOnly"] === "true",
        })) as Array<Record<string, unknown>>;
        return ok({
          sessionId,
          context: label,
          url: session.page.url(),
          title: await session.page.title().catch(() => ""),
          count: elements.length,
          // Use the elements directly (no stringification) - ToolResult passes objects through.
          elements,
        });
      }
      case "get_page_errors": {
        const { sessionId, session } = await ensureSession(input);
        await reloadIfDirty(session);
        const clear = input["clear"] === true || input["clear"] === "true";
        const pageErrors = session.pageErrors.slice();
        const networkErrors = session.networkErrors.slice();
        if (clear) {
          session.pageErrors = [];
          session.networkErrors = [];
        }
        return ok({
          sessionId,
          pageErrors,
          networkErrors,
          pageErrorCount: pageErrors.length,
          networkErrorCount: networkErrors.length,
          url: session.page.url(),
        });
      }
      case "expect": {
        const { sessionId, session } = await ensureSession(input);
        await reloadIfDirty(session);
        const { ctx } = await targetContext(session, input);
        const condition = String(input["condition"] ?? "").trim();
        const timeout = Math.max(200, Number(input["timeout"] ?? 5000) || 5000);
        const deadline = Date.now() + timeout;
        const url = session.page.url();
        const text = String(input["text"] ?? "").trim();
        const urlPart = String(input["urlPart"] ?? "").trim();
        const check = async (): Promise<{ pass: boolean; info?: string }> => {
          switch (condition) {
            case "element_visible": {
              try {
                const sel = await resolveSelector(ctx, input);
                await ctx.waitForSelector(sel, { timeout: 400, visible: true });
                return { pass: true };
              } catch {
                return { pass: false, info: `element not visible (selector/text/role: ${String(input["selector"] ?? input["text"] ?? input["target"] ?? "")})` };
              }
            }
            case "element_hidden": {
              // Not found by name at all counts as hidden/absent (e.g. a loading spinner that
              // should be gone, or an element that must not exist).
              let sel: string;
              try {
                sel = await resolveSelector(ctx, input);
              } catch {
                return { pass: true };
              }
              try {
                await ctx.waitForSelector(sel, { timeout: 400, hidden: true });
                return { pass: true };
              } catch {
                return { pass: false, info: `element still visible (selector/text/role: ${String(input["selector"] ?? input["text"] ?? input["target"] ?? "")})` };
              }
            }
            case "text_visible":
            case "text_absent": {
              if (!text) return { pass: false, info: "text is required for text_visible/text_absent" };
              const body = (await ctx.evaluate(() => document.body?.innerText ?? "")) as string;
              const found = body.includes(text);
              const pass = condition === "text_visible" ? found : !found;
              return { pass, info: pass ? undefined : `text "${text.slice(0, 80)}" ${condition === "text_visible" ? "not found" : "still present"} on page` };
            }
            case "url_contains": {
              const part = urlPart || text;
              if (!part) return { pass: false, info: "urlPart (or text) is required for url_contains" };
              return { pass: session.page.url().includes(part) };
            }
            case "title_contains": {
              if (!text) return { pass: false, info: "text is required for title_contains" };
              const title = await session.page.title().catch(() => "");
              return { pass: title.includes(text) };
            }
            case "no_page_errors": {
              const errs = [...session.pageErrors, ...session.networkErrors];
              return errs.length === 0
                ? { pass: true }
                : { pass: false, info: `${errs.length} page/network error(s) captured; first: ${(errs[0] as { text?: string; error?: string }).text ?? (errs[0] as { error?: string }).error ?? JSON.stringify(errs[0]).slice(0, 120)}` };
            }
            default:
              return { pass: false, info: `unknown condition "${condition}" (valid: element_visible, element_hidden, text_visible, text_absent, url_contains, title_contains, no_page_errors)` };
          }
        };
        let lastInfo = "";
        while (Date.now() < deadline) {
          const r = await check();
          if (r.pass) return ok({ sessionId, condition, passed: true, timeout, url });
          lastInfo = r.info ?? "";
          if (condition === "no_page_errors" || condition === "text_absent") break; // negative checks don't improve by waiting
          await new Promise((res) => setTimeout(res, 200));
        }
        return ok({ sessionId, condition, passed: false, reason: lastInfo || `condition "${condition}" not met within ${timeout}ms`, timeout, url });
      }
      case "drag_drop": {
        const { sessionId, session } = await ensureSession(input);
        const { ctx } = await targetContext(session, input);
        const source = await resolveSelector(ctx, {
          selector: input["source"],
          text: input["sourceText"],
          role: input["sourceRole"],
          exact: input["exact"],
        });
        const target = String(input["target"] ?? "").trim();
        if (!target) return fail("drag_drop: target (CSS selector of the drop zone) is required");
        if (input["html5"] === true || input["html5"] === "true") {
          await ctx.evaluate(
            ({ src, dst }) => {
              const s = document.querySelector(src) as HTMLElement | null;
              const t = document.querySelector(dst) as HTMLElement | null;
              if (!s || !t) throw new Error("drag_drop: source or target not found");
              const dt = new DataTransfer();
              s.dispatchEvent(new DragEvent("dragstart", { bubbles: true, dataTransfer: dt }));
              t.dispatchEvent(new DragEvent("dragover", { bubbles: true, dataTransfer: dt }));
              t.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: dt }));
              s.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
            },
            { src: source, dst: target }
          );
          return ok({ sessionId, dragged: source, droppedOn: target, mode: "html5" });
        }
        // Mouse-based drag (HTML5 dnd handlers that listen on dragstart often need html5:true).
        const srcEl = await ctx.$(source);
        const dstEl = await ctx.$(target);
        if (!srcEl || !dstEl) return fail("drag_drop: source or target not found");
        const sb = await srcEl.boundingBox();
        const db = await dstEl.boundingBox();
        if (!sb || !db) return fail("drag_drop: source/target has no bounding box (hidden?)");
        await session.page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
        await session.page.mouse.down();
        await session.page.mouse.move(db.x + db.width / 2, db.y + db.height / 2, { steps: 12 });
        await session.page.mouse.up();
        return ok({ sessionId, dragged: source, droppedOn: target, mode: "mouse" });
      }
      case "select": {
        const { sessionId, session } = await ensureSession(input);
        const { ctx } = await targetContext(session, input);
        const selector = await resolveSelector(ctx, input, { nameKey: "target" });
        const timeout = Number(input["timeout"] ?? 10000);
        await ctx.waitForSelector(selector, { timeout, visible: true });
        const value = input["value"] !== undefined && input["value"] !== null && String(input["value"]).trim() !== "" ? String(input["value"]) : undefined;
        const option = String(input["option"] ?? "").trim();
        let selected: string[];
        if (option) {
          // Select by the option's visible label instead of its value attribute.
          const val = (await ctx.evaluate(
            ({ sel, label }) => {
              const el = document.querySelector(sel) as HTMLSelectElement | null;
              if (!el) return null;
              const opt = Array.from(el.options).find((o) => (o.textContent || "").trim() === label || (o.textContent || "").trim().includes(label));
              return opt ? opt.value : null;
            },
            { sel: selector, label: option }
          )) as string | null;
          if (val === null) return fail(`select: option "${option}" not found in ${selector} (use action=snapshot to list options)`);
          selected = await ctx.select(selector, val);
        } else if (value !== undefined) {
          selected = await ctx.select(selector, value);
        } else {
          return fail("select: 'value' or 'option' (visible label) is required");
        }
        return ok({ sessionId, selector, selected, url: session.page.url() });
      }
      case "upload": {
        const { sessionId, session } = await ensureSession(input);
        const { ctx } = await targetContext(session, input);
        const selector = await resolveSelector(ctx, input, { nameKey: "target" });
        const paths = Array.isArray(input["filePaths"])
          ? input["filePaths"].map(String).filter(Boolean)
          : String(input["filePaths"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        if (paths.length === 0) return fail("upload: filePaths (string or array) is required");
        await ctx.waitForSelector(selector, { timeout: Number(input["timeout"] ?? 10000), visible: true });
        const el = await ctx.$(selector);
        if (!el) return fail(`upload: element not found: ${selector}`);
        await (el as import("puppeteer-core").ElementHandle<HTMLInputElement>).uploadFile(...paths);
        return ok({ sessionId, selector, files: paths });
      }
      case "switch_tab": {
        const { sessionId, session } = await ensureSession(input);
        const pages = await session.browser.pages();
        let target: import("puppeteer-core").Page | undefined;
        const index = Number(input["index"]);
        if (Number.isInteger(index) && index >= 0 && index < pages.length) target = pages[index]!;
        const urlPart = String(input["urlPart"] ?? "").trim();
        if (!target && urlPart) target = pages.find((p) => p.url().includes(urlPart));
        if (!target) {
          const open = (await Promise.all(
            pages.map(async (p) => `${p.url()}${await p.title().catch(() => "") ? ` (${await p.title().catch(() => "")})` : ""}`)
          )).join(", ");
          return fail(`switch_tab: no tab matches index ${String(input["index"] ?? "")} or urlPart "${urlPart}". Open tabs: ${open}`);
        }
        await target.bringToFront();
        session.page = target;
        attachPageListeners(session, target);
        const stream = activeStreams.get(sessionId);
        if (stream) {
          const viewers = new Set(stream.consumers);
          await stopStream(sessionId, true);
          await startStream(sessionId, session, {}, viewers);
        }
        return ok({ sessionId, index: pages.indexOf(target), url: target.url(), title: await target.title().catch(() => "") });
      }
      case "press": {
        const { sessionId, session } = await ensureSession(input);
        const key = String(input["key"] ?? "").trim();
        if (!key) return fail("key is required");
        await session.page.keyboard.press(key as import("puppeteer-core").KeyInput);
        return ok({ sessionId, pressed: key });
      }
      case "wait": {
        const { sessionId, session } = await ensureSession(input);
        const selector = String(input["selector"] ?? "").trim();
        const timeout = Number(input["timeout"] ?? 10000);
        if (selector) {
          await session.page.waitForSelector(selector, { timeout, visible: true });
          return ok({ sessionId, waitedFor: selector });
        }
        await new Promise((resolve) => setTimeout(resolve, timeout));
        return ok({ sessionId, waitedMs: timeout });
      }
      case "screenshot": {
        const { sessionId, session } = await ensureSession(input);
        await reloadIfDirty(session);

        const filePath = String(input["filePath"] ?? "").trim();
        const explicitlyPreferLive = input["preferLive"] === true || input["preferLive"] === "true";
        const explicitlyFresh = input["preferLive"] === false || input["preferLive"] === "false";
        const explicitlyFullPage = input["fullPage"] === true || input["fullPage"] === "true";
        const requiresFreshDestination = Boolean(filePath) || explicitlyFullPage;
        const hasEncodingOverrides = input["screenshotFormat"] !== undefined
          || input["screenshotQuality"] !== undefined;
        // Plain in-memory screenshots automatically reuse the already-rendered sidebar
        // frame. File and full-page requests always retain exact capture semantics.
        // Encoding overrides do too unless the caller explicitly prefers the live frame;
        // preferLive:false remains an unambiguous freshness escape hatch.
        const shouldTryLive = !explicitlyFresh
          && !requiresFreshDestination
          && (explicitlyPreferLive || !hasEncodingOverrides);
        if (shouldTryLive) {
          const live = getFreshLiveFrame(sessionId);
          if (live) {
            const ageMs = Math.max(0, Date.now() - live.timestampMs);
            return ok({
              sessionId,
              savedTo: null,
              bytes: Buffer.byteLength(live.data, "base64"),
              url: session.page.url(),
              screenshot: live.data,
              live: true,
              reused: true,
              source: "live_buffer",
              metadata: {
                format: live.format,
                width: live.width,
                height: live.height,
                timestamp: new Date(live.timestampMs).toISOString(),
                sizeKb: Math.round(Buffer.byteLength(live.data, "base64") / 1024),
                ageMs,
              },
            });
          }
        }

        const path = filePath || undefined;
        // Default to jpeg: many local vision model backends (llama.cpp/GGUF loaders via
        // stb_image, used by most self-hosted Qwen-VL/Llava setups) can't decode webp at
        // all, which is why screenshots were "invisible" to those models. jpeg/png are
        // universally supported; webp/png remain available via BROWSER_SCREENSHOT_FORMAT
        // for setups that don't feed screenshots to a local vision model.
        const format = (String(input["screenshotFormat"] ?? "jpeg").trim().toLowerCase() || "jpeg") as "jpeg" | "png" | "webp";
        const quality = format === "png" ? undefined : Math.max(1, Math.min(100, Number(input["screenshotQuality"] ?? 85)));
        const buffer = await session.page.screenshot({
          path: path as string | undefined,
          fullPage: input["fullPage"] === false || input["fullPage"] === "false" ? false : true,
          type: format,
          ...(quality !== undefined ? { quality } : {}),
        });

        // Get viewport dimensions
        const viewport = session.page.viewport() || { width: 1440, height: 1024 };

        return ok({
          sessionId,
          savedTo: path ?? null,
          bytes: buffer.byteLength,
          url: session.page.url(),
          // Base64 so it survives the fork's IPC (JSON) transport intact - the caller is
          // responsible for keeping this out of the LLM-facing tool result (it's for
          // rendering the preview to the user, not for the model to read as text).
          screenshot: Buffer.from(buffer).toString("base64"),
          live: false,
          reused: false,
          source: "fresh_capture",
          // Metadata for screenshot tracking
          metadata: {
            format,
            width: viewport.width,
            height: viewport.height,
            timestamp: new Date().toISOString(),
            sizeKb: Math.round(buffer.byteLength / 1024),
          },
        });
      }
      case "stream_start": {
        // Live preview: starts a CDP screencast for this session. Every rendered frame is
        // pushed to the main process (browserFrameEvents, forwarded to the UI over socket.io)
        // AND buffered here so action=screenshot with preferLive:true can return it instantly.
        const { sessionId, session } = await ensureSession(input);
        const existing = activeStreams.get(sessionId);
        const viewerId = String(input["viewerId"] ?? "legacy");
        if (existing) {
          existing.consumers.add(viewerId);
          return ok({ sessionId, streaming: true, alreadyStreaming: true, consumers: existing.consumers.size });
        }

        const started = await startStream(sessionId, session, input, new Set([viewerId]));
        console.info(`[browser] Live stream started: ${sessionId}`);
        return ok({ sessionId, streaming: true, ...started });
      }
      case "stream_stop": {
        const { sessionId } = await ensureSession(input);
        const stopped = await stopStream(sessionId, false, String(input["viewerId"] ?? "legacy"));
        return ok({ sessionId, streaming: false, wasStreaming: stopped });
      }
      case "screenshot_url": {
        // Macro: launch/reuse -> goto -> optional wait -> screenshot -> optional close, in
        // ONE call. Replaces the documented 3-4 step sequence for the single most common
        // browser workflow ("show me this page"), removing every intermediate round-trip
        // where a weak/local model could drop the real sessionId or stop after one step.
        const url = String(input["url"] ?? "").trim();
        if (!url) return fail("url is required");

        const { sessionId, session } = await resolveOrLaunchSession(input);

        const waitUntil = String(input["waitUntil"] ?? "domcontentloaded") as "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
        const navTimeout = Number(input["timeout"] ?? 15000);
        await session.page.goto(url, { waitUntil, timeout: navTimeout });
        session.targetUrl = session.page.url();

        const selector = String(input["selector"] ?? "").trim();
        if (selector) {
          await session.page.waitForSelector(selector, { timeout: Number(input["timeout"] ?? 10000), visible: true });
        } else {
          const waitMs = Number(input["waitMs"] ?? 0);
          if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
        }

        const format = (String(input["screenshotFormat"] ?? "jpeg").trim().toLowerCase() || "jpeg") as "jpeg" | "png" | "webp";
        const quality = format === "png" ? undefined : Math.max(1, Math.min(100, Number(input["screenshotQuality"] ?? 85)));
        const buffer = await session.page.screenshot({
          fullPage: true,
          type: format,
          ...(quality !== undefined ? { quality } : {}),
        });
        const viewport = session.page.viewport() || { width: 1440, height: 1024 };
        const title = await session.page.title().catch(() => "");

        const closeRequested = input["close"] === true || input["close"] === "true";
        const keptOpen = closeRequested && keepOpenForViewer(sessionId, input);
        const shouldClose = closeRequested && !keptOpen;
        if (shouldClose) {
          await stopStream(sessionId, true);
          await session.browser.close();
          sessions.delete(sessionId);
          if (defaultSessionId === sessionId) defaultSessionId = undefined;
        }

        return ok({
          sessionId: shouldClose ? null : sessionId,
          url: session.page.url(),
          title,
          closed: shouldClose,
          ...(keptOpen ? { note: KEPT_OPEN_NOTE } : {}),
          bytes: buffer.byteLength,
          screenshot: Buffer.from(buffer).toString("base64"),
          metadata: {
            format,
            width: viewport.width,
            height: viewport.height,
            timestamp: new Date().toISOString(),
            sizeKb: Math.round(buffer.byteLength / 1024),
          },
        });
      }
      case "evaluate": {
        const { sessionId, session } = await ensureSession(input);
        await reloadIfDirty(session);
        const script = String(input["script"] ?? "").trim();
        if (!script) return fail("script is required");
        // Same budget the caller passed for the whole call (matches callWorker's outer
        // watchdog below) - fires ~3s before that one so a stuck script reports the real
        // cause (see withTimeout) instead of the outer "Browser worker timed out".
        const evalTimeoutMs = Number(input["timeoutMs"] ?? input["timeout"] ?? 30000);
        const result = await withTimeout(session.page.evaluate(script), evalTimeoutMs, "Script evaluation");
        return ok({ sessionId, result });
      }
      case "verify_page": {
        // Macro for "does this page actually work": optional navigate -> optional wait for
        // a selector -> optional check script -> title/URL/text excerpt, in ONE call. Built
        // for testing/verification after writing a page (e.g. after the filesystem tool
        // wrote index.html) instead of chaining goto+wait+evaluate+get_content separately.
        const { sessionId, session } = await ensureSession(input);
        const url = String(input["url"] ?? "").trim();
        if (url) {
          const waitUntil = String(input["waitUntil"] ?? "domcontentloaded") as "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
          await session.page.goto(url, { waitUntil, timeout: Number(input["timeout"] ?? 15000) });
          session.targetUrl = session.page.url();
        }

        const selector = String(input["selector"] ?? "").trim();
        let selectorFound: boolean | null = null;
        if (selector) {
          try {
            await session.page.waitForSelector(selector, { timeout: Number(input["timeout"] ?? 10000), visible: true });
            selectorFound = true;
          } catch {
            selectorFound = false;
          }
        }

        const script = String(input["script"] ?? "").trim();
        let evaluated: unknown;
        let evaluateError: string | undefined;
        if (script) {
          try {
            const evalTimeoutMs = Number(input["timeoutMs"] ?? input["timeout"] ?? 30000);
            evaluated = await withTimeout(session.page.evaluate(script), evalTimeoutMs, "Script evaluation");
          } catch (error) {
            evaluateError = error instanceof Error ? error.message : String(error);
          }
        }

        const title = await session.page.title().catch(() => "");
        const bodyText = input["extractText"] !== false
          ? await session.page.evaluate(() => document.body?.innerText?.slice(0, 5000) ?? "").catch(() => "")
          : undefined;

        return ok({
          sessionId,
          url: session.page.url(),
          title,
          selector: selector || null,
          selectorFound,
          script: script || null,
          evaluated: script ? evaluated ?? null : undefined,
          evaluateError: evaluateError ?? null,
          bodyText,
          // A quick pass/fail summary: no selector/script given means nothing was actually
          // checked, so that alone is never reported as a "pass".
          passed: (selector || script) ? selectorFound !== false && !evaluateError : null,
        });
      }
      case "cookies_get": {
        const { sessionId, session } = await ensureSession(input);
        const url = String(input["url"] ?? "").trim() || session.page.url();
        const client = await session.page.target().createCDPSession();
        const result = await client.send("Network.getCookies", url ? { urls: [url] } : {});
        const cookies = result?.cookies ?? [];
        return ok({ sessionId, cookies, count: cookies.length, url: url || null });
      }
      case "cookies_set": {
        const { sessionId, session } = await ensureSession(input);
        const raw = input["cookies"];
        if (!Array.isArray(raw) || raw.length === 0) return fail("cookies must be a non-empty array");

        const url = String(input["url"] ?? "").trim() || session.page.url();
        const client = await session.page.target().createCDPSession();

        let setCount = 0;
        for (const item of raw) {
          if (!item || typeof item !== "object") continue;
          const entry = item as Record<string, unknown>;
          const name = String(entry["name"] ?? "").trim();
          if (!name) continue;
          const value = String(entry["value"] ?? "");
          const cookieUrl = String(entry["url"] ?? "").trim() || url;
          const sameSiteInput = String(entry["sameSite"] ?? "").toLowerCase();
          const sameSite =
            sameSiteInput === "strict"
              ? "Strict"
              : sameSiteInput === "none"
                ? "None"
                : sameSiteInput === "lax"
                  ? "Lax"
                  : undefined;
          await client.send("Network.setCookie", {
            name,
            value,
            url: cookieUrl,
            domain: entry["domain"] ? String(entry["domain"]) : undefined,
            path: entry["path"] ? String(entry["path"]) : undefined,
            secure: entry["secure"] === true,
            httpOnly: entry["httpOnly"] === true,
            sameSite,
            expires: Number.isFinite(Number(entry["expires"])) ? Number(entry["expires"]) : undefined,
          });
          setCount += 1;
        }

        if (setCount === 0) return fail("No valid cookies to set");
        return ok({ sessionId, set: setCount, url: url || null });
      }
      case "cookies_clear": {
        const { sessionId, session } = await ensureSession(input);
        const url = String(input["url"] ?? "").trim() || session.page.url();
        const names = Array.isArray(input["cookieNames"])
          ? input["cookieNames"].map((v) => String(v ?? "").trim()).filter(Boolean)
          : [];

        const client = await session.page.target().createCDPSession();
        const result = await client.send("Network.getCookies", url ? { urls: [url] } : {});
        const current = result?.cookies ?? [];
        const toDelete = names.length > 0 ? current.filter((cookie) => names.includes(cookie.name)) : current;
        if (toDelete.length === 0) return ok({ sessionId, cleared: 0, url: url || null });

        for (const cookie of toDelete) {
          await client.send("Network.deleteCookies", {
            name: String(cookie.name ?? ""),
            domain: cookie.domain ? String(cookie.domain) : undefined,
            path: cookie.path ? String(cookie.path) : undefined,
            url,
          });
        }
        return ok({ sessionId, cleared: toDelete.length, url: url || null });
      }
      case "form_fill": {
        const { sessionId, session } = await ensureSession(input);
        const fields = input["fields"] as Record<string, unknown> | undefined;
        if (!fields || typeof fields !== "object") return fail("fields object is required");
        const clearFirst = input["clearFirst"] !== false;
        const timeout = Number(input["timeout"] ?? input["timeoutMs"] ?? 10000);

        const selectors = Object.keys(fields);
        if (selectors.length === 0) return fail("fields object is empty");

        for (const selector of selectors) {
          const value = String(fields[selector] ?? "");
          await session.page.waitForSelector(selector, { visible: true, timeout });
          await session.page.click(selector);
          if (clearFirst) {
            await session.page.click(selector, { count: 3 });
            await session.page.keyboard.press("Backspace");
          }
          await session.page.type(selector, value);
        }

        return ok({ sessionId, filled: selectors.length, selectors });
      }
      case "login": {
        const { sessionId, session } = await ensureSession(input);
        const username = String(input["username"] ?? "");
        const password = String(input["password"] ?? "");
        const usernameSelector = String(input["usernameSelector"] ?? "").trim();
        const passwordSelector = String(input["passwordSelector"] ?? "").trim();
        const submitSelector = String(input["submitSelector"] ?? "").trim();
        const timeout = Number(input["timeout"] ?? input["timeoutMs"] ?? 15000);
        const clearFirst = input["clearFirst"] !== false;
        const shouldWaitForNavigation = input["waitForNavigation"] !== false;

        if (!usernameSelector || !passwordSelector || !submitSelector) {
          return fail("usernameSelector, passwordSelector, and submitSelector are required");
        }
        if (!username || !password) return fail("username and password are required");

        const targetUrl = String(input["url"] ?? "").trim();
        if (targetUrl) {
          await session.page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout });
        }

        await session.page.waitForSelector(usernameSelector, { visible: true, timeout });
        await session.page.waitForSelector(passwordSelector, { visible: true, timeout });

        await session.page.click(usernameSelector);
        if (clearFirst) {
          await session.page.click(usernameSelector, { count: 3 });
          await session.page.keyboard.press("Backspace");
        }
        await session.page.type(usernameSelector, username);

        await session.page.click(passwordSelector);
        if (clearFirst) {
          await session.page.click(passwordSelector, { count: 3 });
          await session.page.keyboard.press("Backspace");
        }
        await session.page.type(passwordSelector, password);

        if (shouldWaitForNavigation) {
          await Promise.all([
            session.page.waitForNavigation({ waitUntil: "domcontentloaded", timeout }),
            session.page.click(submitSelector),
          ]);
        } else {
          await session.page.click(submitSelector);
        }

        session.targetUrl = session.page.url();
        return ok({
          sessionId,
          loggedIn: true,
          currentUrl: session.page.url(),
          title: await session.page.title().catch(() => ""),
        });
      }
      case "pdf": {
        const { sessionId, session } = await ensureSession(input);
        const filePath = String(input["filePath"] ?? "").trim();
        if (!filePath) return fail("filePath is required");
        const format = String(input["format"] ?? "A4");
        const landscape = input["landscape"] === true;
        const printBackground = input["printBackground"] !== false;
        const buffer = await session.page.pdf({
          path: filePath,
          format: format as import("puppeteer-core").PaperFormat,
          landscape,
          printBackground,
        });
        return ok({ sessionId, savedTo: filePath, bytes: buffer.byteLength, format, landscape });
      }
      case "download": {
        const { sessionId, session } = await ensureSession(input);
        const selector = String(input["selector"] ?? "").trim();
        if (!selector) return fail("selector is required");
        const timeout = Number(input["timeout"] ?? input["timeoutMs"] ?? 20000);
        const saveDir = String(input["saveDir"] ?? "").trim();

        if (saveDir) {
          const client = await session.page.target().createCDPSession();
          await client.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: saveDir });
        }

        await session.page.waitForSelector(selector, { visible: true, timeout });
        await session.page.click(selector);
        await new Promise((resolve) => setTimeout(resolve, Math.min(timeout, 1500)));
        return ok({
          sessionId,
          downloaded: true,
          saveDir: saveDir || null,
          note: "Click executed; verify saved file in saveDir.",
        });
      }
      case "close": {
        const sessionId = String(input["sessionId"] ?? "").trim();
        if (!sessionId) return fail("sessionId is required");
        const session = sessions.get(sessionId);
        if (!session) return fail(`Browser session '${sessionId}' not found`);
        if (keepOpenForViewer(sessionId, input)) {
          return ok({ closed: false, sessionId, note: KEPT_OPEN_NOTE });
        }
        await stopStream(sessionId, true);
        await session.browser.close();
        sessions.delete(sessionId);
        if (defaultSessionId === sessionId) defaultSessionId = undefined;
        return ok({ closed: true, sessionId });
      }
      default:
        return fail(`Unknown browser action: ${action}`);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

let workerRequestQueue: Promise<void> = Promise.resolve();

function startWorkerLoop(): void {
  process.on("message", (payload: unknown) => {
    const message = payload as BrowserWorkerRequest;
    if (!message?.id || !message?.input) return;
    // Puppeteer Page operations are stateful. Serializing them prevents a wheel burst from
    // overtaking a click/navigation and guarantees snapshots observe all preceding actions.
    workerRequestQueue = workerRequestQueue.then(async () => {
      const result = await executeInWorker(message.input);
      if (typeof process.send === "function") {
        process.send({ id: message.id, result } satisfies BrowserWorkerResponse);
      }
    }).catch((error) => {
      if (typeof process.send === "function") {
        process.send({ id: message.id, result: fail(error instanceof Error ? error.message : String(error)) } satisfies BrowserWorkerResponse);
      }
    });
  });
}

let mainOperationQueue: Promise<unknown> = Promise.resolve();
function enqueueWorkerCall(input: Record<string, unknown>): Promise<ToolResult> {
  const task = mainOperationQueue.then(() => callWorker(input), () => callWorker(input));
  mainOperationQueue = task.then(() => undefined, () => undefined);
  return task;
}

if (isWorkerMode()) {
  // Safety net: without these, any uncaught exception or unhandled rejection anywhere in
  // Puppeteer's internals (e.g. a page/browser crash, dropped CDP connection) crashes this
  // entire worker process with exit code 1, taking down every active session at once.
  process.on("uncaughtException", (error) => {
    console.error("[browser-worker] Uncaught exception (worker kept alive):", error);
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[browser-worker] Unhandled rejection (worker kept alive):", reason);
  });
  startWorkerLoop();
}
