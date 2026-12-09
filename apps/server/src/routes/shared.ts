import { Router, type IRouter, type Request } from "express";
import { createApiError, createApiResponse } from "@ducki/shared";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { dirname, extname, join, resolve } from "node:path";
import type { DatabaseService } from "@ducki/database";
import { SHARED_WORKSPACE_ROOT } from "@ducki/tools";
import { isTextFile } from "../lib/text-detection.js";

/** Coarse extension -> mime lookup, just for the artifact record (see "chat-uploads" branch of
 *  POST /upload below) - the browser knows the real File.type but doesn't send it today, and
 *  extending the upload payload for this alone isn't worth it when a best-effort guess is fine. */
const MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  pdf: "application/pdf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
};

export const sharedRouter: IRouter = Router();

/** Only chat attachments (folder="chat-uploads", see ChatContainer.tsx) become artifacts - a
 *  plain SharedWorkspace file-browser upload is just the user organizing their own workspace,
 *  not something the agent produced/received as part of a conversation. */
async function recordChatUploadArtifact(
  req: Request,
  safeFolder: string,
  safeFileName: string,
  relativePath: string,
  sizeBytes: number
): Promise<void> {
  if (!safeFolder.startsWith("chat-uploads")) return;
  const db = req.app.locals["db"] as DatabaseService | undefined;
  const ext = safeFileName.split(".").pop()?.toLowerCase() ?? "";
  await db?.createArtifact({
    filename: safeFileName,
    mimeType: MIME_BY_EXTENSION[ext] ?? "application/octet-stream",
    sizeBytes,
    path: relativePath,
    sourceUrl: null,
    platform: null,
    transcript: null,
    framesJson: null,
    thumbnailDataUrl: null,
    durationSec: null,
    conversationId: null,
    source: "chat_upload",
    status: "ready",
    error: null,
  }).catch(() => {
    // Best-effort - a failed artifact record must never break the actual upload.
  });
}

const SHARED_ROOT = SHARED_WORKSPACE_ROOT;

/** /read liefert den kompletten Inhalt im JSON-Body (inkl. Base64 für Binärdateien) - eine
 *  hunderte-MB-Datei würde hier den Speicher sprengen. Für große Dateien gibt es /download. */
const MAX_INLINE_READ_BYTES = 10 * 1024 * 1024;

function ensureSharedRoot(): void {
  if (!existsSync(SHARED_ROOT)) {
    mkdirSync(SHARED_ROOT, { recursive: true });
  }
}

function sanitizeRelativePath(input: string): string {
  const normalized = input.replaceAll("\\", "/").replace(/^\/+/, "").trim();
  if (!normalized) return "";
  if (normalized.includes("..")) {
    throw new Error("Path traversal is not allowed");
  }
  return normalized;
}

function absoluteFromRelative(relativePath: string): string {
  const clean = sanitizeRelativePath(relativePath);
  const abs = resolve(SHARED_ROOT, clean);
  if (!abs.startsWith(SHARED_ROOT)) {
    throw new Error("Path escapes shared workspace");
  }
  return abs;
}

function listRecursive(root: string, relativePrefix = ""): Array<{ path: string; type: "file" | "directory"; size?: number; updatedAt?: string }> {
  const entries = readdirSync(root, { withFileTypes: true });
  const out: Array<{ path: string; type: "file" | "directory"; size?: number; updatedAt?: string }> = [];

  for (const entry of entries) {
    const relPath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
    const absPath = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push({ path: relPath, type: "directory" });
      out.push(...listRecursive(absPath, relPath));
      continue;
    }

    const st = statSync(absPath);
    out.push({
      path: relPath,
      type: "file",
      size: st.size,
      updatedAt: st.mtime.toISOString(),
    });
  }

  return out;
}

sharedRouter.get("/files", (_req, res) => {
  ensureSharedRoot();
  const files = listRecursive(SHARED_ROOT);
  res.json(createApiResponse({ root: SHARED_ROOT, files }));
});

sharedRouter.get("/read", (req, res) => {
  try {
    ensureSharedRoot();
    const relativePath = String(req.query["path"] ?? "");
    if (!relativePath) {
      res.status(400).json(createApiError("path query parameter is required"));
      return;
    }

    const absolutePath = absoluteFromRelative(relativePath);
    if (!existsSync(absolutePath)) {
      res.status(404).json(createApiError("File not found"));
      return;
    }

    const ext = extname(absolutePath).toLowerCase();
    const size = statSync(absolutePath).size;
    if (size > MAX_INLINE_READ_BYTES) {
      res
        .status(413)
        .json(createApiError(`Datei zu groß für Inline-Anzeige (${Math.round(size / 1024 / 1024)} MB > 10 MB) - bitte /download verwenden.`));
      return;
    }
    const buffer = readFileSync(absolutePath);
    const isText = isTextFile(ext, buffer);

    res.json(
      createApiResponse({
        path: sanitizeRelativePath(relativePath),
        size: buffer.length,
        isText,
        content: isText ? buffer.toString("utf8") : undefined,
        contentBase64: !isText ? buffer.toString("base64") : undefined,
      })
    );
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

sharedRouter.get("/download", (req, res) => {
  try {
    ensureSharedRoot();
    const relativePath = String(req.query["path"] ?? "");
    if (!relativePath) {
      res.status(400).json(createApiError("path query parameter is required"));
      return;
    }

    const cleanPath = sanitizeRelativePath(relativePath);
    const absolutePath = absoluteFromRelative(cleanPath);
    if (!existsSync(absolutePath)) {
      res.status(404).json(createApiError("File not found"));
      return;
    }

    const fileName = cleanPath.split("/").pop() ?? "download.bin";
    res.setHeader("Content-Disposition", `attachment; filename=\"${fileName}\"`);
    res.sendFile(absolutePath);
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

sharedRouter.get("/view", (req, res) => {
  try {
    ensureSharedRoot();
    const relativePath = String(req.query["path"] ?? "");
    if (!relativePath) {
      res.status(400).json(createApiError("path query parameter is required"));
      return;
    }

    const absolutePath = absoluteFromRelative(relativePath);
    if (!existsSync(absolutePath)) {
      res.status(404).json(createApiError("File not found"));
      return;
    }

    // Intentionally no Content-Disposition header - unlike /download, this lets the
    // browser render the file inline (e.g. <img src>) using the auto-detected Content-Type.
    res.sendFile(absolutePath);
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

/**
 * Opens a shared file as a page in its own tab: `/api/shared/serve/<folder>/<file>`.
 *
 * `/view?path=` is fine for an <img src>, but a generated HTML page broke there twice: helmet's
 * default CSP (script-src 'self') blocked CDN scripts such as Tailwind and every inline script,
 * and relative references (style.css, img/x.png) resolved against /api/shared/ instead of the
 * page's folder. Path-based like the coding preview's /serve/*, with the same CSP that only
 * restricts framing, so the page loads what it would load opened from disk.
 */
sharedRouter.get("/serve/*", (req, res) => {
  try {
    ensureSharedRoot();
    const rel = String((req.params as Record<string, string>)["0"] ?? "");
    let absolutePath = absoluteFromRelative(rel);
    if (existsSync(absolutePath) && statSync(absolutePath).isDirectory()) {
      absolutePath = join(absolutePath, "index.html");
    }
    if (!existsSync(absolutePath)) {
      res.status(404).json(createApiError("File not found"));
      return;
    }

    const trustedOrigins = "tauri://localhost https://tauri.localhost http://tauri.localhost https://ducki.cloud";
    const selfHost = String(req.headers["host"] ?? "").trim();
    const hostOrigins = /^[a-z0-9.-]+(:\d+)?$/i.test(selfHost) ? ` https://${selfHost} http://${selfHost}` : "";
    const extra = process.env["DUCKI_FRAME_ANCESTORS"] ? ` ${process.env["DUCKI_FRAME_ANCESTORS"]}` : "";
    res.setHeader("Content-Security-Policy", `frame-ancestors 'self' http://localhost:* http://127.0.0.1:* ${trustedOrigins}${hostOrigins}${extra}`);
    res.removeHeader("X-Frame-Options");
    res.removeHeader("Cross-Origin-Embedder-Policy");
    res.setHeader("Cache-Control", "no-store, must-revalidate");
    res.sendFile(absolutePath);
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

sharedRouter.post("/write", (req, res) => {
  try {
    ensureSharedRoot();
    const { path, content } = req.body as { path?: string; content?: string };
    if (!path) {
      res.status(400).json(createApiError("path is required"));
      return;
    }

    const absolutePath = absoluteFromRelative(path);
    const dir = dirname(absolutePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    writeFileSync(absolutePath, String(content ?? ""), "utf8");
    res.json(createApiResponse({ written: true, path: sanitizeRelativePath(path) }));
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

sharedRouter.post("/mkdir", (req, res) => {
  try {
    ensureSharedRoot();
    const { path } = req.body as { path?: string };
    if (!path) {
      res.status(400).json(createApiError("path is required"));
      return;
    }

    const absolutePath = absoluteFromRelative(path);
    if (existsSync(absolutePath)) {
      res.status(400).json(createApiError("Path already exists"));
      return;
    }

    mkdirSync(absolutePath, { recursive: true });
    res.json(createApiResponse({ created: true, path: sanitizeRelativePath(path) }));
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

sharedRouter.post("/upload", async (req, res) => {
  try {
    ensureSharedRoot();
    const { fileName, contentBase64, folder } = req.body as { fileName?: string; contentBase64?: string; folder?: string };
    if (!fileName || !contentBase64) {
      res.status(400).json(createApiError("fileName and contentBase64 are required"));
      return;
    }

    const safeFileName = sanitizeRelativePath(fileName).split("/").pop() ?? "upload.bin";
    const safeFolder = folder ? sanitizeRelativePath(folder) : "";
    const relativePath = safeFolder ? `${safeFolder}/${safeFileName}` : safeFileName;
    const absolutePath = absoluteFromRelative(relativePath);

    const dir = dirname(absolutePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    const buffer = Buffer.from(contentBase64, "base64");
    writeFileSync(absolutePath, buffer);

    await recordChatUploadArtifact(req, safeFolder, safeFileName, relativePath, buffer.length);

    res.json(createApiResponse({ uploaded: true, path: relativePath, size: buffer.length }));
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

/** Ceiling for one streamed upload (chat videos, big files). */
const MAX_STREAM_UPLOAD_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * POST /api/shared/upload-stream?fileName=<name>&folder=<folder> - same result as /upload, but
 * the file is the RAW request body (not base64 in JSON), piped straight to disk. /upload is
 * capped by the 50 MB JSON body limit (~37 MB of actual file after base64) and has to hold the
 * whole file in memory several times; this has neither problem. express.json() only parses
 * application/json, so this body reaches the handler unconsumed.
 */
sharedRouter.post("/upload-stream", async (req, res) => {
  try {
    ensureSharedRoot();
    if ((req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      res.status(415).json(createApiError("Send the file as a raw binary body, not JSON"));
      return;
    }
    const fileName = typeof req.query["fileName"] === "string" ? req.query["fileName"] : "";
    const folder = typeof req.query["folder"] === "string" ? req.query["folder"] : "";
    if (!fileName) {
      res.status(400).json(createApiError("fileName is required"));
      return;
    }
    const declared = Number(req.headers["content-length"] ?? NaN);
    if (Number.isFinite(declared) && declared > MAX_STREAM_UPLOAD_BYTES) {
      res.status(413).json(createApiError("File too large"));
      return;
    }

    const safeFileName = sanitizeRelativePath(fileName).split("/").pop() ?? "upload.bin";
    const safeFolder = folder ? sanitizeRelativePath(folder) : "";
    const relativePath = safeFolder ? `${safeFolder}/${safeFileName}` : safeFileName;
    const target = absoluteFromRelative(relativePath);
    mkdirSync(dirname(target), { recursive: true });

    // Write to a temp name first so an aborted upload never leaves a truncated file under
    // the real name (which the agent might then pick up).
    const partPath = `${target}.part-${process.pid}-${Date.now()}`;
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_STREAM_UPLOAD_BYTES) req.destroy(new Error("File too large"));
    });
    try {
      await pipeline(req, createWriteStream(partPath));
    } catch (error) {
      rmSync(partPath, { force: true });
      throw error;
    }
    if (size === 0) {
      rmSync(partPath, { force: true });
      res.status(400).json(createApiError("Empty upload"));
      return;
    }
    renameSync(partPath, target);

    await recordChatUploadArtifact(req, safeFolder, safeFileName, relativePath, size);

    res.json(createApiResponse({ uploaded: true, path: relativePath, size }));
  } catch (error) {
    if (res.headersSent) return;
    const message = error instanceof Error ? error.message : String(error);
    res.status(/too large/i.test(message) ? 413 : 400).json(createApiError(message));
  }
});

sharedRouter.post("/move", (req, res) => {
  try {
    ensureSharedRoot();
    const { fromPath, toPath } = req.body as { fromPath?: string; toPath?: string };
    if (!fromPath || !toPath) {
      res.status(400).json(createApiError("fromPath and toPath are required"));
      return;
    }

    const fromAbs = absoluteFromRelative(fromPath);
    const toAbs = absoluteFromRelative(toPath);

    if (!existsSync(fromAbs)) {
      res.status(404).json(createApiError("Source path not found"));
      return;
    }

    const toDir = dirname(toAbs);
    if (!existsSync(toDir)) mkdirSync(toDir, { recursive: true });

    renameSync(fromAbs, toAbs);

    res.json(createApiResponse({ moved: true, fromPath: sanitizeRelativePath(fromPath), toPath: sanitizeRelativePath(toPath) }));
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});

sharedRouter.delete("/file", (req, res) => {
  try {
    ensureSharedRoot();
    const relativePath = String(req.query["path"] ?? "");
    if (!relativePath) {
      res.status(400).json(createApiError("path query parameter is required"));
      return;
    }

    const absolutePath = absoluteFromRelative(relativePath);
    if (!existsSync(absolutePath)) {
      res.status(404).json(createApiError("Path not found"));
      return;
    }

    rmSync(absolutePath, { recursive: true, force: true });
    res.json(createApiResponse({ deleted: true, path: sanitizeRelativePath(relativePath) }));
  } catch (error) {
    res.status(400).json(createApiError(error instanceof Error ? error.message : String(error)));
  }
});
