import { useEffect, useRef } from "react";
import { Volume2 } from "lucide-react";
import { useAppStore } from "../../lib/store";
import { stripMarkdownForSpeech } from "../../lib/stripMarkdownForSpeech";
import { useSpeechSynthesis } from "../../hooks/useSpeechSynthesis";
import { useVoiceSettings } from "../../hooks/useVoiceSettings";
import { MarkdownMessage, CopyButton } from "../chat/MarkdownMessage";
import { stripClientContext } from "../../lib/voiceAnswerContext";

/**
 * The agent's current/last reply in the voice workspace, large and fully formatted (headings,
 * tables, code, HTML previews, file chips) - the spoken TTS output stays the stripped text.
 * Reads the same global store as the hidden transcript, so it cannot drift from what is spoken.
 */
export function VoiceReplyPanel() {
  const streamingContent = useAppStore((s) => s.streamingContent);
  const messages = useAppStore((s) => s.messages);
  const isLoading = useAppStore((s) => s.isLoading);
  const { speak } = useSpeechSynthesis();
  const { ttsStripMarkdown } = useVoiceSettings();
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const liveText = streamingContent.trim();
  const text = liveText || lastAssistant?.content?.trim() || "";
  const question = lastUser ? stripClientContext(lastUser.content) : "";

  useEffect(() => {
    const node = scrollRef.current;
    if (node && liveText && stickToBottom.current) node.scrollTop = node.scrollHeight;
  }, [liveText]);

  if (!text && !isLoading) {
    return (
      <div data-stage-bg className="flex flex-1 items-center justify-center text-center text-base text-slate-500">
        Die Antwort des Agenten erscheint hier – mit Tabellen, Code und Dateien.
      </div>
    );
  }

  return (
    <section className="flex min-h-0 w-full flex-1 flex-col overflow-hidden rounded-2xl border border-white/10 bg-slate-950/70 shadow-2xl backdrop-blur-md">
      <header className="flex items-center gap-2 border-b border-white/5 px-4 py-2">
        <p className="min-w-0 flex-1 truncate text-xs text-slate-400" title={question}>{question ? `Du: ${question}` : "Antwort"}</p>
        {text && (
          <>
            <button
              type="button"
              onClick={() => speak(ttsStripMarkdown ? stripMarkdownForSpeech(text) : text)}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-slate-400 transition hover:bg-white/10 hover:text-slate-100"
              title="Erneut vorlesen"
            >
              <Volume2 className="h-3 w-3" />Vorlesen
            </button>
            <CopyButton text={text} label="Antwort kopieren" />
          </>
        )}
      </header>
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-lg leading-relaxed text-slate-100 md:text-xl md:leading-relaxed"
      >
        {text ? <MarkdownMessage content={text} /> : <span className="animate-pulse text-slate-500">…</span>}
      </div>
    </section>
  );
}
