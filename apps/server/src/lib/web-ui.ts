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
  const WEB_UI_CSP = buildWebUiCsp(inlineScriptHashes(readFileSync(indexHtml, "utf8")));

  const withCsp: express.RequestHandler = (_req, res, next) => {
    res.setHeader("Content-Security-Policy", WEB_UI_CSP);
    next();
  };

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
    res.setHeader("Content-Security-Policy", WEB_UI_CSP);
    res.setHeader("Cache-Control", "no-cache");
    res.sendFile(indexHtml);
  });
  return dir;
}
