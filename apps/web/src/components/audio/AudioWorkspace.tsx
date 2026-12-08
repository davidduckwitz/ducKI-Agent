import { Ear, EarOff, PhoneOff } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ChatContainer } from "../chat/ChatContainer";
import { VoiceOrb } from "./VoiceOrb";
import { VoiceStage } from "./VoiceStage";
import { VoiceGraphControls } from "./VoiceGraphControls";
import { VoiceToolChips } from "./VoiceToolChips";
import { VoiceReplyPanel } from "./VoiceReplyPanel";
import { requestVoiceToggle, requestVoiceEnd, interruptVoiceReply, onVoiceCaptureStarted, onVoiceCaptureStopped, getWakeWordState, onWakeWordStateChanged } from "../../lib/voiceCaptureBus";
import { useAppStore } from "../../lib/store";
import { stopAllPlayback } from "../../lib/voicePlaybackRegistry";
import { useVoiceSettings } from "../../hooks/useVoiceSettings";
import { ScreenSharePanel } from "./ScreenSharePanel";

/**
 * Voice-first workspace: an animated orb + floating tool-activity pill sit above the ordinary
 * chat view (whose transcript/tool-call list is hidden here - see ChatContainer's
 * hideTranscript). Sending, streaming, tool-call execution and TTS playback are all the
 * existing ChatContainer/ChatComposer pipeline, unmodified - this tab only adds the
 * voice-centric chrome and triggers the same capture flow via voiceCaptureBus.ts instead of
 * re-implementing it. Speaking a browser command here reaches the agent exactly like typing it
 * would: the agent already carries the browser-control skill and decides on its own whether to
 * call the `browser` tool (see packages/tools/src/browser.ts).
 */
export function AudioWorkspace() {
  const [listening, setListening] = useState(false);
  const [wakeState, setWakeState] = useState(getWakeWordState);
  const {
    wakeWordEnabled,
    wakeWordPhrase,
    setWakeWord,
    sttMode,
    continuousConversationMode,
    enableTTS,
    autoPlayTTS,
    ttsStreamingMode,
    setSTTMode,
    setContinuousConversationMode,
    setEnableTTS,
    setAutoPlayTTS,
    setTTSStreamingMode,
  } = useVoiceSettings();
  const priorSettingsRef = useRef<{
    sttMode: typeof sttMode;
    continuousConversationMode: boolean;
    enableTTS: boolean;
    autoPlayTTS: boolean;
    ttsStreamingMode: boolean;
  } | null>(null);

  useEffect(() => {
    const stopStarted = onVoiceCaptureStarted(() => setListening(true));
    const stopStopped = onVoiceCaptureStopped(() => setListening(false));
    const stopWake = onWakeWordStateChanged(setWakeState);
    return () => {
      stopStarted();
      stopStopped();
      stopWake();
    };
  }, []);

  // The Audio tab is meant to be a hands-free voice agent (mic reopens automatically after each
  // reply) - force that on while the tab is open rather than requiring several manual Settings
  // toggles first, and restore whatever the user had configured for the normal Chat tab on the
  // way out. All three TTS flags matter, not just continuousConversationMode/sttMode: the
  // mic-reopen signal (useAgentTurnEndSignal, wired up in ChatMessageRow's StreamingRow) only
  // fires when `enableTTS && autoPlayTTS && ttsStreamingMode` are ALL true - if autoPlayTTS
  // happened to be off (its default), the agent's reply would render/speak fine but the turn
  // would never be reported as "ended", so the mic would silently never reopen.
  useEffect(() => {
    priorSettingsRef.current = { sttMode, continuousConversationMode, enableTTS, autoPlayTTS, ttsStreamingMode };
    setSTTMode("vad-auto");
    setContinuousConversationMode(true);
    setEnableTTS(true);
    setAutoPlayTTS(true);
    setTTSStreamingMode(true);
    return () => {
      requestVoiceEnd();
      interruptVoiceReply();
      stopAllPlayback();
      const prior = priorSettingsRef.current;
      if (prior) {
        setSTTMode(prior.sttMode);
        setContinuousConversationMode(prior.continuousConversationMode);
        setEnableTTS(prior.enableTTS);
        setAutoPlayTTS(prior.autoPlayTTS);
        setTTSStreamingMode(prior.ttsStreamingMode);
      }
    };
    // Only ever run this on mount/unmount - it deliberately overrides the persisted settings.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleHangUp = () => {
    requestVoiceEnd();
    interruptVoiceReply();
    stopAllPlayback();
    useAppStore.getState().stopMessage();
  };

  const statusText = wakeWordEnabled
    ? wakeState === "loading" ? "Lade Aktivierungswort-Erkennung …"
      : wakeState === "armed" ? `Warte auf „${wakeWordPhrase}“ – sag es, um zu fragen oder zu unterbrechen.`
      : listening ? "Ich höre zu …"
      : `Tippe auf das Mikrofon, damit der Agent auf „${wakeWordPhrase}“ wartet.`
    : listening ? "Sprich einfach – du kannst den Agenten jederzeit unterbrechen." : "Tippe auf das Mikrofon, um das Gespräch zu starten.";

  // Layout: narrow screen-share column on the left; in the middle the 3D orb, below it the
  // agent's reply (large) and the wake-word/hang-up controls centred at the bottom; tool chips
  // along the right edge; text input pinned to the bottom. Below lg everything stacks: reply first, then chips, then screen share.
  return (
    <VoiceStage>
      <div data-stage-bg className="flex h-full min-h-0 flex-col">
        <div data-stage-bg className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto px-4 pt-4 lg:grid-cols-[minmax(12rem,15rem)_minmax(0,1fr)_minmax(14rem,19rem)] lg:overflow-hidden">
          <aside data-stage-bg className="order-3 flex min-h-0 flex-col gap-3 lg:order-1 lg:overflow-y-auto lg:pb-4">
            <ScreenSharePanel compact />
            <VoiceGraphControls />
          </aside>

          <main data-stage-bg className="order-1 flex min-h-[60vh] min-w-0 flex-col items-center gap-3 lg:order-2 lg:min-h-0">
            <div data-stage-bg className="flex shrink-0 flex-col items-center gap-1 pt-8">
              <button type="button" aria-label={listening || wakeState !== "off" ? "Mikrofon pausieren" : "Sprachgespräch starten"} aria-pressed={listening || wakeState !== "off"} onClick={() => requestVoiceToggle()} className="cursor-pointer rounded-full border-0 bg-transparent p-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-indigo-400">
                <VoiceOrb size={240} />
              </button>
              <p className="max-w-md text-center text-sm text-slate-300">{statusText}</p>
            </div>
            <VoiceReplyPanel />
            <div data-stage-bg className="flex shrink-0 items-center justify-center gap-3 pb-3">
              <button
                type="button"
                onClick={() => setWakeWord({ wakeWordEnabled: !wakeWordEnabled })}
                title={wakeWordEnabled ? "Aktivierungswort ausschalten" : `Nur auf „${wakeWordPhrase}“ reagieren`}
                aria-label={wakeWordEnabled ? "Aktivierungswort-Modus ausschalten" : "Aktivierungswort-Modus einschalten"}
                aria-pressed={wakeWordEnabled}
                className={`flex h-10 items-center gap-2 rounded-full border px-4 text-xs font-medium transition ${
                  wakeWordEnabled
                    ? "border-indigo-400/50 bg-indigo-950/70 text-indigo-200 hover:bg-indigo-900/70"
                    : "border-white/10 bg-white/5 text-slate-400 hover:bg-white/10"
                }`}
              >
                {wakeWordEnabled ? <Ear className="h-4 w-4" /> : <EarOff className="h-4 w-4" />}
                <span>{wakeWordEnabled ? `„${wakeWordPhrase}“` : "Aktivierungswort aus"}</span>
              </button>
              <button
                type="button"
                onClick={handleHangUp}
                title="Beenden"
                aria-label="Sprachgespräch beenden und Agenten stoppen"
                className="flex h-10 w-10 items-center justify-center rounded-full border border-red-500/40 bg-red-950/60 text-red-300 transition hover:bg-red-900/70"
              >
                <PhoneOff className="h-4 w-4" />
              </button>
            </div>
          </main>

          <aside data-stage-bg className="order-2 min-h-0 lg:order-3 lg:overflow-y-auto lg:pb-4" aria-label="Tool-Aktivität">
            <VoiceToolChips />
          </aside>
        </div>

        <div className="shrink-0 border-t border-white/5 bg-slate-950/40 backdrop-blur-md">
          <ChatContainer hideTranscript />
        </div>
      </div>
    </VoiceStage>
  );
}
