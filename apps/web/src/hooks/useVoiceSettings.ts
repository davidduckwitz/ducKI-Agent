import { create } from "zustand";
import { persist } from "zustand/middleware";

export type TTSProvider = "web-speech-api" | "openai" | "elevenlabs" | "piper" | "local" | "silero" | "chatterbox" | "qwen3-tts" | "pocket-tts" | "breeze";
export type STTMode = "push-to-talk" | "vad-auto";
export type TTSEmotionStyle = "neutral" | "cheerful" | "calm" | "empathetic" | "excited";
export type AgentVoiceReplyStyle = "adapt" | "unchanged";
export type WakeWordProvider = "openwakeword" | "porcupine";
/** What the 3D wiki backdrop of the voice tab writes next to its nodes. */
export type VoiceBackdropLabels = "none" | "titles" | "titles-notes";
/** Free-spin speed of the voice backdrop graph. */
export type VoiceBackdropSpeed = "pause" | "slow" | "normal" | "fast";
/** What the backdrop node colours encode. */
export type VoiceBackdropColorMode = "status" | "folder" | "age";

export interface VoiceSettings {
  // STT Settings
  enableSTT: boolean;
  sttLanguage: string;
  sttMode: STTMode;
  sttMaxRecordingMs: number;
  sttSilenceTimeoutMs: number;
  sttSilenceThreshold: number; // 0 to 1, RMS energy threshold for VAD
  sttMinSpeechMs: number;

  // TTS Settings
  enableTTS: boolean;
  ttsProvider: TTSProvider;
  ttsLanguage: string;
  ttsSpeed: number; // 0.5 to 2.0
  ttsPitch: number; // 0.5 to 2.0
  ttsVolume: number; // 0 to 1
  ttsVoice: string; // provider-specific voice id
  ttsStreamingMode: boolean; // speak sentence-by-sentence while agent is still streaming
  ttsEmotionStyle: TTSEmotionStyle;
  /** Free-text emotion/delivery override (Chatterbox/Breeze); takes precedence over ttsEmotionStyle when set. */
  ttsEmotionInstructions: string;
  ttsStripMarkdown: boolean;

  // Conversation
  continuousConversationMode: boolean;
  agentVoiceReplyStyle: AgentVoiceReplyStyle;
  voiceRetryPromptEnabled: boolean;

  // Wake word ("Hey Jarvis" etc.): mic waits for the phrase, records one request, re-arms
  wakeWordEnabled: boolean;
  wakeWordProvider: WakeWordProvider;
  /** Spoken phrase - shown in the UI and stripped from the start of the transcript. */
  wakeWordPhrase: string;
  /** "builtin:hey_jarvis" | "community:en/x/x.onnx" | "custom:file.onnx" */
  wakeWordOwwModel: string;
  wakeWordOwwThreshold: number; // 0 to 1
  wakeWordPorcupineAccessKey: string;
  /** "builtin:Jarvis" | "custom:file.ppn" */
  wakeWordPorcupineKeyword: string;
  wakeWordPorcupineLanguage: string; // "en" | "de"
  wakeWordPorcupineSensitivity: number; // 0 to 1
  /** After a reply, listen this long without the wake word (0 = always require it). */
  wakeWordFollowUpMs: number;
  wakeWordChime: boolean;

  // Voice tab visuals
  voiceBackdropLabels: VoiceBackdropLabels;
  voiceBackdropSpeed: VoiceBackdropSpeed;
  voiceBackdropColor: VoiceBackdropColorMode;

  // Advanced
  autoPlayTTS: boolean;
  ttsQuality: "low" | "high"; // for OpenAI/Silero: tts-1 vs tts-1-hd
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enableSTT: true,
  sttLanguage: "de-DE",
  sttMode: "push-to-talk",
  sttMaxRecordingMs: 30000,
  sttSilenceTimeoutMs: 750,
  sttSilenceThreshold: 0.02,
  sttMinSpeechMs: 300,

  enableTTS: true,
  ttsProvider: "chatterbox",
  ttsLanguage: "de-DE",
  ttsSpeed: 1.0,
  ttsPitch: 1.0,
  ttsVolume: 1.0,
  ttsVoice: "",
  ttsStreamingMode: true,
  ttsEmotionStyle: "neutral",
  ttsEmotionInstructions: "",
  ttsStripMarkdown: true,

  continuousConversationMode: false,
  agentVoiceReplyStyle: "adapt",
  voiceRetryPromptEnabled: true,

  wakeWordEnabled: false,
  wakeWordProvider: "openwakeword",
  wakeWordPhrase: "Hey Jarvis",
  wakeWordOwwModel: "builtin:hey_jarvis",
  wakeWordOwwThreshold: 0.5,
  wakeWordPorcupineAccessKey: "",
  wakeWordPorcupineKeyword: "builtin:Jarvis",
  wakeWordPorcupineLanguage: "en",
  wakeWordPorcupineSensitivity: 0.5,
  wakeWordFollowUpMs: 8000,
  wakeWordChime: true,

  voiceBackdropLabels: "titles",
  voiceBackdropSpeed: "normal",
  voiceBackdropColor: "status",

  autoPlayTTS: false,
  ttsQuality: "high",
};

type WakeWordSettingKey = Extract<keyof VoiceSettings, `wakeWord${string}`>;

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));

interface VoiceSettingsStore extends VoiceSettings {
  setEnableSTT: (enable: boolean) => void;
  setSTTLanguage: (lang: string) => void;
  setSTTMode: (mode: STTMode) => void;
  setSTTMaxRecordingMs: (ms: number) => void;
  setSTTSilenceTimeoutMs: (ms: number) => void;
  setSTTSilenceThreshold: (value: number) => void;
  setSTTMinSpeechMs: (ms: number) => void;

  setEnableTTS: (enable: boolean) => void;
  setTTSProvider: (provider: TTSProvider) => void;
  setTTSLanguage: (lang: string) => void;
  setTTSSpeed: (speed: number) => void;
  setTTSPitch: (pitch: number) => void;
  setTTSVolume: (volume: number) => void;
  setTTSVoice: (voice: string) => void;
  setTTSStreamingMode: (enabled: boolean) => void;
  setTTSEmotionStyle: (style: TTSEmotionStyle) => void;
  setTTSEmotionInstructions: (instructions: string) => void;
  setTTSStripMarkdown: (enabled: boolean) => void;

  setContinuousConversationMode: (enabled: boolean) => void;
  setAgentVoiceReplyStyle: (style: AgentVoiceReplyStyle) => void;
  setVoiceRetryPromptEnabled: (enabled: boolean) => void;

  setWakeWord: (patch: Partial<Pick<VoiceSettings, WakeWordSettingKey>>) => void;
  setVoiceBackdropLabels: (labels: VoiceBackdropLabels) => void;
  setVoiceBackdropSpeed: (speed: VoiceBackdropSpeed) => void;
  setVoiceBackdropColor: (color: VoiceBackdropColorMode) => void;

  setAutoPlayTTS: (autoPlay: boolean) => void;
  setTTSQuality: (quality: "low" | "high") => void;

  reset: () => void;
}

export const useVoiceSettings = create<VoiceSettingsStore>()(
  persist(
    (set) => ({
      ...DEFAULT_VOICE_SETTINGS,

      setEnableSTT: (enable) => set({ enableSTT: enable }),
      setSTTLanguage: (lang) => set({ sttLanguage: lang }),
      setSTTMode: (mode) => set({ sttMode: mode }),
      setSTTMaxRecordingMs: (ms) => set({ sttMaxRecordingMs: Math.max(3000, Math.min(120000, ms)) }),
      setSTTSilenceTimeoutMs: (ms) => set({ sttSilenceTimeoutMs: Math.max(300, Math.min(5000, ms)) }),
      setSTTSilenceThreshold: (value) => set({ sttSilenceThreshold: Math.max(0, Math.min(1, value)) }),
      setSTTMinSpeechMs: (ms) => set({ sttMinSpeechMs: Math.max(100, Math.min(3000, ms)) }),

      setEnableTTS: (enable) => set({ enableTTS: enable }),
      setTTSProvider: (provider) => set({ ttsProvider: provider }),
      setTTSLanguage: (lang) => set({ ttsLanguage: lang }),
      setTTSSpeed: (speed) => set({ ttsSpeed: Math.max(0.5, Math.min(2, speed)) }),
      setTTSPitch: (pitch) => set({ ttsPitch: Math.max(0.5, Math.min(2, pitch)) }),
      setTTSVolume: (volume) => set({ ttsVolume: Math.max(0, Math.min(1, volume)) }),
      setTTSVoice: (voice) => set({ ttsVoice: voice }),
      setTTSStreamingMode: (enabled) => set({ ttsStreamingMode: enabled }),
      setTTSEmotionStyle: (style) => set({ ttsEmotionStyle: style }),
      setTTSEmotionInstructions: (instructions) => set({ ttsEmotionInstructions: instructions }),
      setTTSStripMarkdown: (enabled) => set({ ttsStripMarkdown: enabled }),

      setContinuousConversationMode: (enabled) => set({ continuousConversationMode: enabled }),
      setAgentVoiceReplyStyle: (style) => set({ agentVoiceReplyStyle: style }),
      setVoiceRetryPromptEnabled: (enabled) => set({ voiceRetryPromptEnabled: enabled }),

      setWakeWord: (patch) => set({
        ...patch,
        ...(patch.wakeWordOwwThreshold !== undefined && { wakeWordOwwThreshold: clamp01(patch.wakeWordOwwThreshold) }),
        ...(patch.wakeWordPorcupineSensitivity !== undefined && { wakeWordPorcupineSensitivity: clamp01(patch.wakeWordPorcupineSensitivity) }),
        ...(patch.wakeWordFollowUpMs !== undefined && { wakeWordFollowUpMs: Math.max(0, Math.min(60000, patch.wakeWordFollowUpMs)) }),
      }),

      setVoiceBackdropLabels: (labels) => set({ voiceBackdropLabels: labels }),
      setVoiceBackdropSpeed: (speed) => set({ voiceBackdropSpeed: speed }),
      setVoiceBackdropColor: (color) => set({ voiceBackdropColor: color }),

      setAutoPlayTTS: (autoPlay) => set({ autoPlayTTS: autoPlay }),
      setTTSQuality: (quality) => set({ ttsQuality: quality }),

      reset: () => set(DEFAULT_VOICE_SETTINGS),
    }),
    {
      name: "ducki-voice-settings",
    }
  )
);
