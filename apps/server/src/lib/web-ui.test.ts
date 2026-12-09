import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWebUiCsp, inlineScriptHashes, registerWebUi } from "./web-ui.js";

const INLINE = "\n      (function () { document.documentElement.classList.add('dark'); })();\n    ";
const INDEX = `<!doctype html><html><head><script>${INLINE}</script><script type="module" src="/assets/app.js"></script></head><body></body></html>`;

describe("web UI CSP", () => {
  it("hashes inline scripts and skips external ones", () => {
    const expected = `'sha256-${createHash("sha256").update(INLINE).digest("base64")}'`;
    expect(inlineScriptHashes(INDEX)).toEqual([expected]);
    expect(buildWebUiCsp([expected])).toContain(`script-src 'self' 'wasm-unsafe-eval' ${expected}`);
  });
});

describe("registerWebUi", () => {
  let baseUrl = "";
  let close: () => void = () => undefined;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "ducki-web-"));
    mkdirSync(join(dir, "assets"));
    writeFileSync(join(dir, "index.html"), INDEX);
    writeFileSync(join(dir, "assets", "app.js"), "console.log(1)");
    process.env["DUCKI_WEB_DIST"] = dir;
    const app = express();
    app.get("/api/ping", (_req, res) => { res.json({ ok: true }); });
    registerWebUi(app);
    app.use((_req, res) => { res.status(404).json({ error: "not found" }); });
    const server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    close = () => server.close();
  });
  afterAll(() => { close(); delete process.env["DUCKI_WEB_DIST"]; });

  it("serves index.html for client routes with the CSP", async () => {
    const res = await fetch(`${baseUrl}/audio`, { headers: { accept: "text/html" } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<html>");
    expect(res.headers.get("content-security-policy")).toContain("sha256-");
  });

  it("serves hashed assets immutable", async () => {
    const res = await fetch(`${baseUrl}/assets/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("immutable");
  });

  it("never shadows API routes or unknown API paths", async () => {
    expect(await (await fetch(`${baseUrl}/api/ping`)).json()).toEqual({ ok: true });
    const missing = await fetch(`${baseUrl}/api/nope`, { headers: { accept: "text/html" } });
    expect(missing.status).toBe(404);
  });
});
