import express from "express";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Serves the built web UI (apps/web/dist) from the agent's own HTTP port.
 *
 * The desktop shell embeds the UI in its window and never needed this - but a phone reaching
 * the agent over Tailscale (see remote-access.ts) has nothing else to load. Same origin also
 * means the UI's relative "/api" + socket URLs just work, without any backend configuration.
 */

// buildWebUiCsp mirrors the desktop shell's CSP (tauri.conf.json): WASM for wake word / VAD, blob workers for
// Monaco, media from blobs for TTS playback. Helmet's default CSP would block all of those.
/**
 * index.html carries an inline theme script (no flash of the wrong theme). Tauri adds its hash
 * to the window's CSP automatically; here it has to be done by hand, from the built file.
 */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    hashes.push(`'sha256-${createHash("sha256").update(match[1] ?? "", "utf8").digest("base64")}'`);
  }
  return hashes;
}

export function buildWebUiCsp(scriptHashes: string[] = []): string {
  return [
  "default-src 'self'",
  ["script-src 'self' 'wasm-unsafe-eval'", ...scriptHashes].join(" "),
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: http: https:",
  "media-src 'self' data: blob: mediastream: http: https:",
  "connect-src 'self' http: https: ws: wss: data: blob:",
  "frame-src 'self' http: https: blob: data:",
  "worker-src 'self' blob: data:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  ].join("; ");
}

/** Paths that belong to the server, never to the SPA fallback. */
const SERVER_PATH = /^\/(api|socket\.io|ws|health|dashboard)(\/|$)/;

/**
 * Path prefix of a reverse proxy in front of us, from Home Assistant Ingress's X-Ingress-Path
 * (e.g. "/api/hassio_ingress/<token>"). Only a plain absolute path is accepted - it ends up in
 * HTML, so anything that could break out of an attribute or name another origin is ignored.
 */
export function ingressBasePath(header: string | string[] | undefined): string {
  const value = (Array.isArray(header) ? header[0] : header)?.trim() ?? "";
  if (!/^\/(?!\/)[A-Za-z0-9._~\-/]*$/.test(value)) return "";
  return value.replace(/\/+$/, "");
}

/**
 * index.html for one request: a <base> so a build with relative asset URLs (vite --base=./, the
 * Docker/Home Assistant build) loads its chunks from below the proxy prefix even on deep routes,
 * and a <meta> the client reads to prefix its API, socket and router paths
 * (apps/web/src/lib/backendUrl.ts appBasePath). A build with absolute "/assets/..." URLs is
 * unaffected by <base>, so the same server works with every build.
 */
export function renderIndexHtml(html: string, basePath: string): string {
  return injectIntoHead(html, `<base href="${basePath}/"><meta name="ducki-base-path" content="${basePath}">`);
}

/**
 * For plugin pages (iframes) behind a proxy prefix. Plugin HTML/JS commonly calls absolute
 * "/api/plugins/..." URLs, which miss the prefix and hit the proxy's own /api. This shim, put
 * first into the page's <head>, prefixes same-origin "/api/" requests made through fetch, XHR
 * and EventSource. Plain <img src="/api/..."> in plugin markup is not covered.
 */
export function ingressShimScript(basePath: string): string {
  const prefix = JSON.stringify(basePath);
  return `<script>(function(p){function fix(u){return typeof u==="string"&&u.indexOf("/api/")===0&&u.indexOf(p+"/")!==0?p+u:u}` +
    `function abs(u){var x=new URL(u,location.href);if(x.origin!==location.origin)return null;var n=fix(x.pathname);return n===x.pathname?null:n+x.search+x.hash}` +
    `var f=window.fetch;window.fetch=function(i,o){try{if(typeof i==="string"){var a=abs(i);if(a)i=a}else if(i instanceof URL){var b=abs(i.href);if(b)i=b}else if(i instanceof Request){var c=abs(i.url);if(c)i=new Request(c,i)}}catch(e){}return f.call(this,i,o)};` +
    `var x=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){try{var a=abs(String(u));if(a)arguments[1]=a}catch(e){}return x.apply(this,arguments)};` +
    `if(window.EventSource){var E=window.EventSource;var S=function(u,c){var a=null;try{a=abs(String(u))}catch(e){}return new E(a||u,c)};S.prototype=E.prototype;window.EventSource=S}` +
    `})(${prefix})</script>`;
}

/** Inserts `snippet` right after <head> (or at the very start when the page has none). */
export function injectIntoHead(html: string, snippet: string): string {
  return /<head[^>]*>/i.test(html) ? html.replace(/<head([^>]*)>/i, `<head$1>${snippet}`) : snippet + html;
}

export function findWebUiDir(): string | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    process.env["DUCKI_WEB_DIST"],
    // Desktop bundle: build.js copies apps/web/dist next to server-dist/index.js.
    join(here, "web"),
    // Dev (tsx apps/server/src/...) and the plain server build (apps/server/dist/...).
    resolve(here, "../../../web/dist"),
    resolve(here, "../../web/dist"),
    resolve(process.cwd(), "../web/dist"),
  ];
  return candidates.find((dir): dir is string => !!dir && existsSync(join(dir, "index.html")));
}

export function webUiAvailable(): boolean {
  return findWebUiDir() !== undefined;
}

/** Mount after all API routes and before the error handler. No-op when no build exists. */
export function registerWebUi(app: express.Express): string | undefined {
  const dir = findWebUiDir();
  if (!dir) return undefined;
  const indexHtml = join(dir, "index.html");
  const indexSource = readFileSync(indexHtml, "utf8");
  const WEB_UI_CSP = buildWebUiCsp(inlineScriptHashes(indexSource));
  const sendIndex = (req: express.Request, res: express.Response) => {
    res.setHeader("Content-Security-Policy", WEB_UI_CSP);
    res.setHeader("Cache-Control", "no-cache");
    res.type("html").send(renderIndexHtml(indexSource, ingressBasePath(req.headers["x-ingress-path"])));
  };

  const withCsp: express.RequestHandler = (_req, res, next) => {
    res.setHeader("Content-Security-Policy", WEB_UI_CSP);
    next();
  };

  // "/" and "/index.html" must go through sendIndex too (the per-request <base>), not static.
  app.get(["/", "/index.html"], (req, res, next) => (req.accepts("html") ? sendIndex(req, res) : next()));
  app.use(withCsp, express.static(dir, {
    index: false,
    setHeaders(res, filePath) {
      // Hashed bundles never change; everything else (index.html, manifest, sw.js) must revalidate
      // so an update reaches the phone without clearing its cache by hand.
      if (/[\\/]assets[\\/]/.test(filePath)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      else res.setHeader("Cache-Control", "no-cache");
    },
  }));

  // SPA fallback: client-side routes (/audio, /chat, ...) all load index.html.
  app.get(/.*/, (req, res, next) => {
    if (SERVER_PATH.test(req.path) || !req.accepts("html")) return next();
    sendIndex(req, res);
  });
  return dir;
}
