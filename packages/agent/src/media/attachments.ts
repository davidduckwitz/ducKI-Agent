import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { LLMContent, LLMMessage } from "@ducki/shared";
import { SHARED_WORKSPACE_ROOT } from "@ducki/tools";
import type { AgentRunAttachment } from "../config/interfaces_types.js";
import { analyzeVideo } from "./video-processing.js";
import type { DatabaseService } from "@ducki/database";
import type { Logger } from "@ducki/logger";

/** How an attachment's location is shown to the model: the same "shared-workspace/<rel>" form
 *  the text/PDF blocks use, which file tools and plugin *_path inputs both accept. */
function sharedWorkspaceLabel(relativePath: string): string {
  return `shared-workspace/${relativePath.replace(/\\/g, "/").replace(/^\/+/, "")}`;
}

/**
 * Turns a user turn's attachments into LLM content: images (compressed to a size the
 * providers accept), video (keyframes + transcript via media/video-processing), PDFs and text
 * files (extracted text). Moved verbatim out of agent.ts.
 */
export class AttachmentContentBuilder {
  constructor(
    private readonly db: DatabaseService,
    private readonly logger: Logger
  ) {}

  /**
   * agentMode:"plan" implementation - creates a structured plan via the Planner and
   * returns it as the full response, persisting both turns to conversation history like
   * a normal run would, but never entering the tool-execution loop. This is the
   * whole-turn version of the standalone "plan" tool (plan-tool.ts); both share
   * formatPlanAsMarkdown so a plan reads the same regardless of which path produced it.
   */
  async compressImageBuffer(buffer: Buffer, maxSizeBytes: number = 150000): Promise<Buffer> {
    // Enforce conservative 150KB limit for LLM providers (actual limit is 200KB but stay safe)
    let result = buffer;

    // Try to use sharp library if available for real compression
    try {
      // @ts-expect-error sharp is an optional dependency
      const sharp = (await import("sharp")).default;
      if (sharp) {
        // Compress with progressive quality reduction if needed
        result = await sharp(buffer)
          .jpeg({ quality: 80 })
          .toBuffer();

        // If still too large, reduce quality further
        if (result.length > maxSizeBytes) {
          result = await sharp(buffer)
            .jpeg({ quality: 60 })
            .toBuffer();
        }

        // Last resort: ultra-low quality
        if (result.length > maxSizeBytes) {
          result = await sharp(buffer)
            .jpeg({ quality: 40 })
            .toBuffer();
        }

        const ratio = ((1 - result.length / buffer.length) * 100).toFixed(1);
        this.logger.info("Image compressed with sharp", {
          originalSize: buffer.length,
          compressedSize: result.length,
          compressionRatio: `${ratio}%`,
          exceedsLimit: result.length > maxSizeBytes,
        });

        return result;
      }
    } catch (sharpError) {
      // Sharp not available, fallback to simple size check
      this.logger.debug("Sharp library not available for image compression", {
        error: sharpError instanceof Error ? sharpError.message : String(sharpError),
      });
    }

    // Fallback: Log if image exceeds limit
    if (buffer.length > maxSizeBytes) {
      this.logger.warn("Image exceeds LLM provider size limit", {
        size: Math.round(buffer.length / 1024),
        limit: Math.round(maxSizeBytes / 1024),
        recommendation: "Install sharp library for compression: npm install sharp",
      });
    }

    return result;
  }

  async createImageMessage(imageBuffer: Buffer, mimeType: string = "image/png", description: string = ""): Promise<LLMMessage> {
    const buffer = await this.compressImageBuffer(imageBuffer);
    const base64Url = `data:${mimeType};base64,${buffer.toString("base64")}`;

    const imageContent: LLMContent[] = [
      { type: "image_data", image_data: { url: base64Url, mime_type: mimeType } },
    ];

    if (description) {
      imageContent.push({ type: "text", text: description });
    }

    return {
      role: "user",
      content: imageContent,
      metadata: { source: "image_attachment" },
    };
  }

  async createImageUrlMessage(imageUrl: string, description: string = ""): Promise<LLMMessage> {
    const imageContent: LLMContent[] = [
      { type: "image_url", image_url: { url: imageUrl, detail: "auto" } },
    ];

    if (description) {
      imageContent.push({ type: "text", text: description });
    }

    return {
      role: "user",
      content: imageContent,
      metadata: { source: "image_url" },
    };
  }

  isImageAttachment(attachment: AgentRunAttachment): boolean {
    if (attachment.mimeType) return attachment.mimeType.startsWith("image/");
    const name = attachment.name || attachment.path || attachment.url || "";
    return /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
  }

  isVideoAttachment(attachment: AgentRunAttachment): boolean {
    if (attachment.mimeType) return attachment.mimeType.startsWith("video/");
    const name = attachment.name || attachment.path || attachment.url || "";
    return /\.(mp4|webm|mov|mkv|avi|m4v)$/i.test(name);
  }

  /**
   * Reads video attachments from disk and runs them through the ffmpeg/whisper pipeline
   * (see media/video-processing.ts): an audio transcript plus a handful of sampled frames,
   * NOT the whole clip. Returns both a text block (transcript + frame timestamps, so the
   * model knows what order the frames come in) and the frame images as LLMContent blocks,
   * so it plugs into buildUserTurnContent the same way buildAttachmentImageContent does.
   */
  async buildAttachmentVideoContent(attachments: AgentRunAttachment[]): Promise<{ text: string; frameBlocks: LLMContent[] }> {
    const videoAttachments = attachments.filter((att) => this.isVideoAttachment(att));
    if (videoAttachments.length === 0) return { text: "", frameBlocks: [] };

    const workspaceRoot = resolve(SHARED_WORKSPACE_ROOT);
    let text = "";
    const frameBlocks: LLMContent[] = [];

    for (const attachment of videoAttachments) {
      try {
        let buffer: Buffer | undefined;
        // Where the ORIGINAL file lives, so tools (e.g. the video-editor plugin's add_clip
        // video_path) can work on it - the transcript + frames below are only a preview.
        const fileLabel = attachment.path ? `, Datei: ${sharedWorkspaceLabel(attachment.path)}` : "";
        if (attachment.path) {
          const absolutePath = resolve(workspaceRoot, attachment.path);
          if (absolutePath !== workspaceRoot && !absolutePath.startsWith(workspaceRoot + sep)) {
            this.logger.warn("Skipped video attachment outside shared workspace", { path: attachment.path });
            continue;
          }
          if (existsSync(absolutePath)) {
            buffer = readFileSync(absolutePath);
          } else {
            this.logger.warn("Video attachment file not found", { path: attachment.path, absolutePath });
          }
        } else if (attachment.url) {
          const response = await fetch(attachment.url);
          if (response.ok) buffer = Buffer.from(await response.arrayBuffer());
        }
        if (!buffer) continue;

        const analysis = await analyzeVideo(this.db, this.logger, buffer);
        if (!analysis) {
          text += `\n\n[Video "${attachment.name}"${fileLabel} - konnte nicht analysiert werden (ffmpeg nicht verfuegbar oder Datei zu gross).]`;
          continue;
        }

        const durationLabel = `${Math.round(analysis.durationSec)}s${analysis.truncated ? ", nur die ersten 180s ausgewertet" : ""}`;
        text += `\n\n[Video "${attachment.name}", ${durationLabel}${fileLabel}]`;
        text += analysis.transcript
          ? `\nTranskript: ${analysis.transcript}`
          : `\nTranskript: (keine Sprache erkannt)`;
        if (analysis.frames.length > 0) {
          text += `\nEs folgen ${analysis.frames.length} Einzelbilder aus dem Video, zeitlich sortiert (Sekunde ${analysis.frames.map((f) => Math.round(f.timestampSec)).join(", ")}).`;
        }

        for (const frame of analysis.frames) {
          const compressed = await this.compressImageBuffer(frame.buffer);
          frameBlocks.push({
            type: "image_url",
            image_url: { url: `data:image/jpeg;base64,${compressed.toString("base64")}`, detail: "high" },
          });
        }
      } catch (error) {
        this.logger.warn("Failed to process video attachment", {
          name: attachment.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return { text, frameBlocks };
  }

  /**
   * Reads image attachments from disk/URL and converts them into LLMContent image
   * blocks so they actually reach the vision model, instead of only being recorded
   * as UI display metadata (which the model never sees).
   */
  async buildAttachmentImageContent(attachments: AgentRunAttachment[]): Promise<LLMContent[]> {
    const imageBlocks: LLMContent[] = [];
    const workspaceRoot = resolve(SHARED_WORKSPACE_ROOT);

    for (const attachment of attachments) {
      if (!this.isImageAttachment(attachment)) continue;

      try {
        let buffer: Buffer | undefined;

        if (attachment.path) {
          const absolutePath = resolve(workspaceRoot, attachment.path);
          if (absolutePath !== workspaceRoot && !absolutePath.startsWith(workspaceRoot + sep)) {
            this.logger.warn("Skipped image attachment outside shared workspace", { path: attachment.path });
            continue;
          }
          if (existsSync(absolutePath)) {
            buffer = readFileSync(absolutePath);
          } else {
            this.logger.warn("Image attachment file not found", { path: attachment.path, absolutePath });
          }
        } else if (attachment.url) {
          const response = await fetch(attachment.url);
          if (response.ok) {
            buffer = Buffer.from(await response.arrayBuffer());
          } else {
            this.logger.warn("Failed to fetch image attachment", { url: attachment.url, status: response.status });
          }
        }

        if (!buffer) continue;

        buffer = await this.compressImageBuffer(buffer);
        const base64 = buffer.toString("base64");
        imageBlocks.push({
          type: "image_url",
          image_url: { url: `data:image/jpeg;base64,${base64}`, detail: "high" },
        });
      } catch (error) {
        this.logger.warn("Failed to process image attachment", {
          name: attachment.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return imageBlocks;
  }

  /**
   * Builds the user turn's LLM content: plain text when there are no image attachments
   * (unchanged behavior), or a text+image LLMContent[] array when there are - so the
   * vision model actually receives the image instead of just a text mention of it.
   */
  async buildUserTurnContent(text: string, attachments: AgentRunAttachment[] | undefined): Promise<string | LLMContent[]> {
    if (!attachments?.length) return text;
    const [imageBlocks, videoResult, attachmentText] = await Promise.all([
      this.buildAttachmentImageContent(attachments),
      this.buildAttachmentVideoContent(attachments),
      this.buildAttachmentTextContent(attachments),
    ]);
    const combinedText = `${text}${attachmentText}${videoResult.text}${this.buildAttachmentLocationNote(attachments)}`;
    const allImageBlocks = [...imageBlocks, ...videoResult.frameBlocks];
    if (allImageBlocks.length === 0) return combinedText;
    return [{ type: "text", text: combinedText }, ...allImageBlocks];
  }

  /**
   * Lists where binary attachments (images, audio, other files - not video/text/PDF, whose
   * blocks already name their path) are stored. Images otherwise reach the model only as
   * pixels, so a tool that needs the actual file (e.g. a plugin's image_path/audio_path input)
   * would have nothing to pass.
   */
  buildAttachmentLocationNote(attachments: AgentRunAttachment[]): string {
    const lines = attachments
      .filter((att) => att.path && !this.isVideoAttachment(att) && !this.isTextAttachment(att) && !this.isPdfAttachment(att))
      .map((att) => `- ${att.name || att.path}: ${sharedWorkspaceLabel(att.path as string)}`);
    return lines.length > 0 ? `\n\n[Angehaengte Dateien:\n${lines.join("\n")}]` : "";
  }

  isPdfAttachment(attachment: AgentRunAttachment): boolean {
    if (attachment.mimeType === "application/pdf") return true;
    const name = attachment.name || attachment.path || attachment.url || "";
    return /\.pdf$/i.test(name);
  }

  /** Text-like formats whose content is small/reliable enough to inline directly into the
   *  prompt (txt, html, css, json, csv, code, config, ...), rather than making the model
   *  reach for the filesystem tool just to see what it was sent. */
  isTextAttachment(attachment: AgentRunAttachment): boolean {
    if (this.isImageAttachment(attachment) || this.isPdfAttachment(attachment)) return false;
    if (attachment.mimeType) {
      if (attachment.mimeType.startsWith("text/")) return true;
      if (/^application\/(json|ld\+json|xml|x-yaml|yaml|javascript|x-sh|toml|csv)/i.test(attachment.mimeType)) return true;
    }
    const name = attachment.name || attachment.path || attachment.url || "";
    return /\.(txt|md|markdown|rst|html?|css|scss|less|json|jsonc|csv|tsv|xml|ya?ml|js|mjs|cjs|jsx|ts|tsx|log|ini|toml|conf|cfg|env|sh|bash|py|java|c|cpp|h|hpp|go|rs|rb|php|sql|graphql|vue|svelte)$/i.test(name);
  }

  /** Extracts plain text from a PDF buffer via pdf-parse - dynamically imported and
   *  best-effort, same optional-dependency pattern as sharp in compressImageBuffer: if the
   *  package or a particular PDF fails to parse, the attachment is simply skipped rather
   *  than failing the whole turn. */
  async extractPdfText(buffer: Buffer): Promise<string | undefined> {
    try {
      // Importing "pdf-parse" itself (rather than its lib/ entry point) triggers a debug
      // code path in the package's index.js that tries to read a bundled sample PDF from
      // its own test/ directory and throws ENOENT when that isn't present in the installed
      // tree - a known pdf-parse@1.x quirk. lib/pdf-parse.js is the actual implementation
      // without that wrapper.
      // @ts-expect-error pdf-parse ships no bundled type declarations
      const pdfParse = (await import("pdf-parse/lib/pdf-parse.js")).default;
      const result = await pdfParse(buffer);
      return result?.text;
    } catch (error) {
      this.logger.warn("Failed to extract PDF text", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * Reads non-image attachments (PDF, txt, html, css, json, csv, code, ...) and returns
   * their content as a text block to append to the prompt, so the model has it directly
   * instead of needing to guess a tool call to go find and open the file. Bounded per-file
   * and in total so a large or many attachments can't blow out the context window; anything
   * cut off tells the model where to read the rest with the filesystem tool.
   */
  async buildAttachmentTextContent(attachments: AgentRunAttachment[]): Promise<string> {
    const MAX_CHARS_PER_FILE = 20000;
    const MAX_TOTAL_CHARS = 60000;
    const workspaceRoot = resolve(SHARED_WORKSPACE_ROOT);
    let totalChars = 0;
    const parts: string[] = [];

    for (const attachment of attachments) {
      const isPdf = this.isPdfAttachment(attachment);
      const isText = this.isTextAttachment(attachment);
      if (!isPdf && !isText) continue;
      if (!attachment.path) continue;
      if (totalChars >= MAX_TOTAL_CHARS) break;

      try {
        const absolutePath = resolve(workspaceRoot, attachment.path);
        if (absolutePath !== workspaceRoot && !absolutePath.startsWith(workspaceRoot + sep)) {
          this.logger.warn("Skipped attachment outside shared workspace", { path: attachment.path });
          continue;
        }
        if (!existsSync(absolutePath)) {
          this.logger.warn("Attachment file not found", { path: attachment.path, absolutePath });
          continue;
        }

        const text = isPdf
          ? await this.extractPdfText(readFileSync(absolutePath))
          : readFileSync(absolutePath, "utf-8");
        if (!text || text.trim().length === 0) continue;

        let clipped = text;
        let truncated = false;
        if (clipped.length > MAX_CHARS_PER_FILE) {
          clipped = clipped.slice(0, MAX_CHARS_PER_FILE);
          truncated = true;
        }
        if (totalChars + clipped.length > MAX_TOTAL_CHARS) {
          clipped = clipped.slice(0, Math.max(0, MAX_TOTAL_CHARS - totalChars));
          truncated = true;
        }
        if (clipped.length === 0) break;
        totalChars += clipped.length;

        let block = `\n\n--- Attached ${isPdf ? "PDF" : "file"}: ${attachment.name} (shared-workspace/${attachment.path}) ---\n${clipped}`;
        if (truncated) {
          block += `\n[... truncated - use the filesystem tool (read action) to read the rest at shared-workspace/${attachment.path} ...]`;
        }
        parts.push(block);
      } catch (error) {
        this.logger.warn("Failed to read text/PDF attachment", {
          name: attachment.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return parts.join("");
  }
}
