/**
 * Single source of truth for "where is the backend".
 *
 * There used to be two implementations of this - `getBaseUrl()` in api.ts and
 * `getBackendUrl()` in useBackendConfig.ts - which could disagree: the Settings
 * "test connection" button probed one URL while the app talked to the other. Worse,
 * neither of them was consulted for the WebSocket, so a browser client configured for
 * a remote backend sent its HTTP requests to the remote host but kept the socket on
 * its own origin.
 */

export interface BackendConfig {
  type: "local" | "remote";
  url?: string;
  port?: number;
}

export const BACKEND_CONFIG_KEY = "backend-config";
export const DEFAULT_BACKEND_CONFIG: BackendConfig = { type: "local", port: 3001 };
const DEFAULT_PORT = 3001;

/**
 * Tauri v2 always injects `__TAURI_INTERNALS__`, regardless of the `withGlobalTauri`
 * config (which only controls `window.__TAURI__`). Detecting via that works both in
 * `tauri dev` and in packaged builds.
 */
export function isDesktopApp(): boolean {
  if (typeof window === "undefined") return false;
  const isTauri = "__TAURI_INTERNALS__" in window;
  const isElectron = Boolean((window as unknown as { electron?: unknown }).electron);
  return isTauri || isElectron;
}

/**
 * The desktop shell injects the port its bundled agent actually listens on (it falls back to a
 * free port when 3001 is taken by another program) via an initialization script. That value is
 * authoritative for "local" mode in the desktop app; the saved config port is only a fallback.
 */
export function desktopInjectedPort(): number | undefined {
  if (typeof window === "undefined") return undefined;
  const port = (window as unknown as { __DUCKI_DESKTOP__?: { port?: unknown } }).__DUCKI_DESKTOP__?.port;
  return typeof port === "number" && Number.isInteger(port) && port > 0 ? port : undefined;
}

let cachedBasePath: string | undefined;

/**
 * Path prefix a reverse proxy serves the app under, e.g. Home Assistant Ingress
 * ("/api/hassio_ingress/<token>"). The server announces it per request in
 * <meta name="ducki-base-path"> (see apps/server/src/lib/web-ui.ts); "" when served at the root.
 * Every same-origin URL the app builds (REST, Socket.IO, audio WS, router) must sit below it.
 */
export function appBasePath(): string {
  if (cachedBasePath !== undefined) return cachedBasePath;
  let value = "";
  if (typeof document !== "undefined" && typeof document.querySelector === "function") {
    const content = document.querySelector('meta[name="ducki-base-path"]')?.getAttribute("content") ?? "";
    // Only a plain absolute path - never an origin or a protocol-relative "//host".
    if (/^\/(?!\/)[^\s"'<>]*$/.test(content)) value = content.replace(/\/+$/, "");
  }
  cachedBasePath = value;
  return value;
}

/** Basename for React Router: the proxy prefix, else Vite's base (e.g. "/web/"), else "/". */
export function routerBasename(viteBase: string): string {
  const prefix = appBasePath();
  if (prefix) return prefix;
  return viteBase.startsWith("/") ? viteBase.replace(/\/$/, "") || "/" : "/";
}

function desktopLocalPort(config: BackendConfig): number {
  return desktopInjectedPort() ?? config.port ?? DEFAULT_PORT;
}

/** Read synchronously - a value read in an effect arrives one render too late. */
export function readBackendConfig(): BackendConfig {
  if (typeof window === "undefined") return DEFAULT_BACKEND_CONFIG;
  try {
    const raw = window.localStorage.getItem(BACKEND_CONFIG_KEY);
    if (!raw) return DEFAULT_BACKEND_CONFIG;
    const parsed = JSON.parse(raw) as Partial<BackendConfig> | null;
    if (!parsed || (parsed.type !== "local" && parsed.type !== "remote")) return DEFAULT_BACKEND_CONFIG;
    return {
      type: parsed.type,
      url: typeof parsed.url === "string" ? parsed.url : undefined,
      port: Number.isFinite(Number(parsed.port)) ? Number(parsed.port) : DEFAULT_PORT,
    };
  } catch {
    return DEFAULT_BACKEND_CONFIG;
  }
}

export function writeBackendConfig(config: BackendConfig): void {
  window.localStorage.setItem(BACKEND_CONFIG_KEY, JSON.stringify(config));
}

function normalizeRemote(url: string): string {
  let u = url.trim().replace(/\/+$/, "");
  // A URL without a scheme ("127.0.0.1:3001") is parsed by the browser as
  // "scheme:path", which breaks fetch and socket.io. Default to http:// so a
  // host:port entry Just Works. (Enter an explicit https:// for TLS backends.)
  if (u && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    u = `http://${u}`;
  }
  return u;
}

/**
 * Base URL for REST calls. Recomputed on every call (not cached) so a change made in
 * the Settings UI takes effect immediately, even within the same tab.
 *
 * Browser + local returns the relative "/api" so the Vite/reverse proxy handles it;
 * everything else needs an absolute origin.
 */
export function getApiBaseUrl(config: BackendConfig = readBackendConfig()): string {
  if (config.type === "remote" && config.url) {
    return `${normalizeRemote(config.url)}/api`;
  }
  if (isDesktopApp()) {
    return `http://127.0.0.1:${desktopLocalPort(config)}/api`;
  }
  return `${appBasePath()}/api`;
}

/** Socket.IO path: below the proxy prefix when there is one, unless talking to another origin. */
export function getSocketPath(config: BackendConfig = readBackendConfig()): string {
  if ((config.type === "remote" && config.url) || isDesktopApp()) return "/socket.io";
  return `${appBasePath()}/socket.io`;
}

/**
 * getApiBaseUrl() as a fully absolute URL, even in browser+local mode where it normally
 * returns the relative "/api" (fine for same-origin `fetch`, but not for a URL handed to
 * something outside the page's own resolution context - e.g. the server's internal browser
 * session, navigated via a backend Playwright/CDP call that has no "current page" to resolve
 * a relative URL against).
 */
export function getAbsoluteApiBaseUrl(config: BackendConfig = readBackendConfig()): string {
  const base = getApiBaseUrl(config);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(base)) return base;
  if (typeof window === "undefined") return base;
  return `${window.location.origin}${base}`;
}

/**
 * Absolute (or same-origin) URL for a plugin's embedded UI page. Must be built from the
 * resolved API base, not a hardcoded "/api/…": in the desktop app a relative "/api/…" iframe
 * src resolves against the Tauri app origin (tauri://localhost) and loads the bundled SPA
 * instead of the plugin page — the iframe then shows the whole app, recursively. Going through
 * getApiBaseUrl() yields the agent origin (e.g. http://localhost:3001/api) in that case, and a
 * proxied "/api/…" in the browser.
 *
 * Page URLs intentionally end with a slash. Plugin pages commonly reference sibling assets
 * relatively (e.g. <script src="app.js">). Without the trailing slash a browser resolves such
 * assets one level too high (/ui/app.js instead of /ui/frontend/app.js).
 */
export function pluginUiUrl(name: string, kind: "settings" | "widget" | "frontend" | "overlay", widgetId?: string): string {
  if (kind === "widget" && widgetId) {
    return `${getApiBaseUrl()}/plugins/${encodeURIComponent(name)}/ui/widgets/${encodeURIComponent(widgetId)}/`;
  }
  return `${getApiBaseUrl()}/plugins/${encodeURIComponent(name)}/ui/${kind}/`;
}

/**
 * Origin for the Socket.IO connection. `undefined` means "use the current page origin",
 * which is what socket.io does when passed no URL.
 */
export function getSocketUrl(config: BackendConfig = readBackendConfig()): string | undefined {
  // Remote applies in the browser too - that is the bug this function fixes.
  if (config.type === "remote" && config.url) {
    return normalizeRemote(config.url);
  }
  if (isDesktopApp()) {
    return `http://127.0.0.1:${desktopLocalPort(config)}`;
  }
  if (import.meta.env.DEV) {
    // Fall back to the current page origin (undefined) rather than localhost:3001, so
    // the socket rides the Vite proxy's /socket.io (ws:true) route. This keeps it working
    // when the dev server is reached from another device (e.g. over Tailscale), where
    // "localhost" would resolve to that device instead of the server.
    return import.meta.env["VITE_SOCKET_URL"] as string | undefined;
  }
  return undefined;
}

/**
 * Health probe URL. Goes through the API base rather than the bare origin: in the
 * browser the dev proxy only forwards "/api", so a plain "/health" would hit Vite and
 * come back as index.html instead of the server. The server exposes the handler under
 * both paths.
 */
export function getHealthUrl(config: BackendConfig = readBackendConfig()): string {
  return `${getApiBaseUrl(config)}/health`;
}

/**
 * Absolute ws(s):// URL for the streaming-TTS audio WebSocket (see
 * apps/server/src/websocket/audio-stream.ts). Mirrors getSocketUrl()'s origin resolution -
 * same dev-proxy/desktop/remote cases apply - but this endpoint isn't Socket.IO, so it always
 * needs a full ws(s):// URL rather than socket.io's "origin or undefined" contract.
 */
export function getAudioStreamWsUrl(config: BackendConfig = readBackendConfig()): string {
  const explicit = getSocketUrl(config);
  const origin = explicit ?? (typeof window !== "undefined" ? window.location.origin : "http://localhost:3001");
  const wsOrigin = origin.replace(/^http/, "ws");
  // The page's own origin may sit behind a path-prefixing proxy (HA Ingress).
  const prefix = explicit ? "" : appBasePath();
  return `${wsOrigin}${prefix}/ws/audio-stream`;
}
