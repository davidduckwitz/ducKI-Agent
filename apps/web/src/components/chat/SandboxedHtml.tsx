import { useEffect, useRef, useState } from "react";

/**
 * Renders agent-provided HTML inside an iframe with an empty-ish sandbox: no scripts, no forms,
 * no popups, no top navigation. `allow-same-origin` is granted only so the parent can measure
 * the document height (without `allow-scripts` nothing inside can use that origin). Script tags
 * and inline event handlers are stripped anyway, as defence in depth.
 */
export function sanitizeHtmlForPreview(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1="#"');
}

const BASE_STYLE = `
  :root { color-scheme: dark; }
  html, body { margin: 0; padding: 0; background: transparent; }
  body { font: 14px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; color: #e2e8f0; padding: 4px 2px; overflow-wrap: anywhere; }
  a { color: #a5b4fc; }
  table { border-collapse: collapse; width: 100%; margin: 4px 0; }
  th, td { border: 1px solid rgba(255,255,255,.14); padding: 6px 10px; text-align: left; vertical-align: top; }
  th { background: rgba(255,255,255,.06); font-weight: 600; }
  tr:nth-child(even) td { background: rgba(255,255,255,.025); }
  code, pre { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; }
  pre { background: rgba(0,0,0,.35); padding: 8px; border-radius: 6px; overflow: auto; }
  img, svg { max-width: 100%; height: auto; }
`;

export function SandboxedHtml({ html, maxHeight = 640, className = "" }: { html: string; maxHeight?: number; className?: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(80);
  const srcDoc = `<!doctype html><html><head><meta charset="utf-8"><base target="_blank"><style>${BASE_STYLE}</style></head><body>${sanitizeHtmlForPreview(html)}</body></html>`;

  useEffect(() => {
    const frame = ref.current;
    if (!frame) return;
    const measure = () => {
      try {
        const doc = frame.contentDocument;
        if (doc?.body) setHeight(Math.min(maxHeight, Math.max(40, doc.documentElement.scrollHeight + 4)));
      } catch {
        /* cross-origin: keep default */
      }
    };
    frame.addEventListener("load", measure);
    measure();
    return () => frame.removeEventListener("load", measure);
  }, [srcDoc, maxHeight]);

  return (
    <iframe
      ref={ref}
      title="HTML-Vorschau"
      sandbox="allow-same-origin"
      srcDoc={srcDoc}
      style={{ height }}
      className={`w-full rounded-md border border-border bg-transparent ${className}`}
    />
  );
}
