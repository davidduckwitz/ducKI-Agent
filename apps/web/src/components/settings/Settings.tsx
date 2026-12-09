import { ChatterboxControls } from "./ChatterboxControls";
import { QwenTtsControls } from "./QwenTtsControls";
import { TtsVoiceLibrary } from "./TtsVoiceLibrary";
import { AiStorageCard } from "./AiStorageCard";
import { SecretsSettings } from "./SecretsSettings";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Settings as SettingsIcon, Save, Sparkles, Monitor, Sun, Moon, Check, Trash2, Palette, Cpu, Sliders, Lock, Database, Wallet, Server, CloudUpload, Bot, Wrench, BookOpen, Puzzle, PlugZap, ScrollText, Send, Search, X, RotateCcw, type LucideIcon } from "lucide-react";
import { api } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { useAppStore } from "../../lib/store";
import { useTheme } from "../theme/ThemeProvider";
import { ACCENT_COLORS, ACCENT_SWATCH_CLASS, THEME_FONTS, THEME_FONT_STACKS, THEME_MODES, type ThemeFont, type ThemeMode } from "../../lib/theme";
import { cn } from "../../lib/utils";
import { ChatCleanupSettings } from "./ChatCleanupSettings";
import { ProviderConfigSettings } from "./ProviderConfigSettings";
import { DatabaseSettings } from "./DatabaseSettings";
import { AnimationSettings } from "./AnimationSettings";
import { BackendSettings } from "./BackendSettings";
import { ComponentsSettings } from "./ComponentsSettings";
import { RemoteAccessSettings } from "./RemoteAccessSettings";
import { CloudBackupSettings } from "./CloudBackupSettings";
import { VoiceSettings } from "./VoiceSettings";
import { CodingAgentSettings } from "./CodingAgentSettings";
import { BotsSettings } from "./BotsSettings";
import { BackgroundReviewSettings } from "./BackgroundReviewSettings";
import { PetSettingsPanel } from "./PetSettingsPanel";
import { DesktopUpdateCard } from "./DesktopUpdateCard";
import { PROVIDER_META, PROVIDER_FIELD_MAP, PROVIDER_BORDER_CLASS, SUBSECTIONS, TAB_ICONS } from "./settingsGroups";

interface Setting {
  key: string;
  value: string;
}

type SettingFieldType = "text" | "password" | "number" | "textarea" | "select";

interface SettingField {
  key: string;
  label: string;
  description: string;
  type: SettingFieldType;
  section: "Provider" | "API" | "Speech" | "Agent" | "Memory" | "Database" | "Crypto" | "Browser";
  defaultValue: string;
  options?: { label: string; value: string }[];
}

const SYSTEM_PROMPT_FALLBACK =
  "You are DucKI, an intelligent AI coding agent. You are helpful, accurate, and professional.";

const PREDEFINED_FIELDS: SettingField[] = [
  {
    key: "DEFAULT_PROVIDER",
    label: "Model Provider",
    description: "Aktiver LLM-Provider",
    type: "select",
    section: "Provider",
    defaultValue: "lmstudio",
    options: [
      { label: "LM Studio", value: "lmstudio" },
      { label: "OpenAI", value: "openai" },
      { label: "OpenRouter", value: "openrouter" },
      { label: "Ollama", value: "ollama" },
      { label: "Claude (Anthropic)", value: "claude" },
    ],
  },
  {
    key: "OPENAI_MODEL",
    label: "OpenAI Model",
    description: "Modelname fuer OpenAI",
    type: "text",
    section: "Provider",
    defaultValue: "gpt-4o",
  },
  {
    key: "OPENROUTER_MODEL",
    label: "OpenRouter Model",
    description: "Modelname fuer OpenRouter",
    type: "text",
    section: "Provider",
    defaultValue: "anthropic/claude-3-5-sonnet",
  },
  {
    key: "LM_STUDIO_BASE_URL",
    label: "LM Studio Base URL",
    description: "HTTP Endpoint fuer LM Studio",
    type: "text",
    section: "Provider",
    defaultValue: "http://localhost:1234/v1",
  },
  {
    key: "LM_STUDIO_MODEL",
    label: "LM Studio Model",
    description: "Modelname fuer LM Studio",
    type: "text",
    section: "Provider",
    defaultValue: "lmstudio-community/Meta-Llama-3-8B-Instruct-GGUF",
  },
  {
    key: "OLLAMA_BASE_URL",
    label: "Ollama Base URL",
    description: "HTTP Endpoint fuer Ollama",
    type: "text",
    section: "Provider",
    defaultValue: "http://localhost:11434",
  },
  {
    key: "OLLAMA_MODEL",
    label: "Ollama Model",
    description: "Modelname fuer Ollama",
    type: "text",
    section: "Provider",
    defaultValue: "llama3",
  },
  {
    key: "OPENAI_API_KEY",
    label: "OpenAI API Key",
    description: "Schluessel fuer OpenAI API",
    type: "password",
    section: "Provider",
    defaultValue: "",
  },
  {
    key: "OPENROUTER_API_KEY",
    label: "OpenRouter API Key",
    description: "Schluessel fuer OpenRouter API",
    type: "password",
    section: "Provider",
    defaultValue: "",
  },
  {
    key: "LM_STUDIO_API_KEY",
    label: "LM Studio API Key",
    description: "Optionaler Schluessel fuer LM Studio Proxy/API",
    type: "password",
    section: "Provider",
    defaultValue: "",
  },
  {
    key: "CLAUDE_API_KEY",
    label: "Claude API Key",
    description: "Anthropic API Key fuer Claude",
    type: "password",
    section: "Provider",
    defaultValue: "",
  },
  {
    key: "CLAUDE_MODEL",
    label: "Claude Model",
    description: "Modelname fuer Claude",
    type: "text",
    section: "Provider",
    defaultValue: "claude-3-5-sonnet-20241022",
  },
  {
    key: "AUTO_UPDATE_ENABLED",
    label: "Auto Update Check",
    description: "Prueft regelmaessig auf neue Commits im Git-Repo (kein automatisches Pull).",
    type: "select",
    section: "API",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AUTO_UPDATE_REPO_URL",
    label: "Update Repo URL",
    description: "Remote-Repository fuer Update-Pruefung.",
    type: "text",
    section: "API",
    defaultValue: "https://github.com/davidduckwitz/ducKI-Agent",
  },
  {
    key: "AUTO_UPDATE_BRANCH",
    label: "Update Branch",
    description: "Branch fuer Update-Pruefung und manuelles Pull.",
    type: "text",
    section: "API",
    defaultValue: "main",
  },
  {
    key: "AUTO_UPDATE_INTERVAL_MIN",
    label: "Update Check Interval (min)",
    description: "Intervall fuer automatische Update-Checks.",
    type: "number",
    section: "API",
    defaultValue: "5",
  },
  {
    key: "AUTO_UPDATE_REQUIRE_CLEAN_WORKTREE",
    label: "Require Clean Worktree",
    description: "Erlaubt Update nur bei sauberem Git-Worktree.",
    type: "select",
    section: "API",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AUTO_UPDATE_WORKDIR",
    label: "Update Working Directory",
    description: "Optionaler Pfad zum Git-Root fuer Update-Befehle.",
    type: "text",
    section: "API",
    defaultValue: "../..",
  },
  {
    key: "DEFAULT_SPEECH_TO_TEXT_PROVIDER",
    label: "Default STT Provider",
    description: "Standard Speech-to-Text Provider fuer lokale Audio-Transkription",
    type: "select",
    section: "Speech",
    defaultValue: "nodejs-whisper",
    options: [
      { label: "faster-whisper Server (schnell, CUDA/CPU, Live-Text)", value: "faster-whisper" },
      { label: "Local Command", value: "local" },
      { label: "nodejs-whisper", value: "nodejs-whisper" },
      { label: "OpenAI", value: "openai" },
      { label: "Ollama", value: "ollama" },
      { label: "Silero", value: "silero" },
    ],
  },
  {
    key: "DISCORD_VOICE_STT_PROVIDER",
    label: "Discord Voice STT Provider",
    description: "Provider fuer eingehende Discord-Sprachnachrichten",
    type: "select",
    section: "Speech",
    defaultValue: "nodejs-whisper",
    options: [
      { label: "Local Command", value: "local" },
      { label: "nodejs-whisper", value: "nodejs-whisper" },
      { label: "OpenAI", value: "openai" },
      { label: "Ollama", value: "ollama" },
      { label: "Silero", value: "silero" },
    ],
  },
  {
    key: "DISCORD_VOICE_STT_MODEL",
    label: "Discord STT Model",
    description: "Optionales Modell fuer den gewaehlten Discord-STT-Provider",
    type: "text",
    section: "Speech",
    defaultValue: "base",
  },
  {
    key: "LOCAL_STT_COMMAND",
    label: "Local STT Command",
    description: "Ausfuehrbares Kommando fuer lokalen STT-Aufruf (z. B. whisper-cli.exe)",
    type: "text",
    section: "Speech",
    defaultValue: "C:/tools/whispercpp/whisper-cli.exe",
  },
  {
    key: "LOCAL_STT_ARGS",
    label: "Local STT Arguments",
    description: "Argumente mit Platzhaltern wie {input}, {output}, {outputBase}, {language}",
    type: "textarea",
    section: "Speech",
    defaultValue: "-m C:/tools/whispercpp/models/ggml-base.bin -f {input} -otxt -of {outputBase} -l de",
  },
  {
    key: "LOCAL_STT_WORKDIR",
    label: "Local STT Working Directory",
    description: "Optionales Arbeitsverzeichnis fuer das lokale STT-Kommando",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "LOCAL_STT_TIMEOUT_MS",
    label: "Local STT Timeout (ms)",
    description: "Timeout fuer lokale STT-Kommandos",
    type: "number",
    section: "Speech",
    defaultValue: "180000",
  },
  {
    key: "LOCAL_STT_INPUT_EXT",
    label: "Local STT Input Extension",
    description: "Dateiendung fuer temporaere Eingabedatei (z. B. ogg, wav)",
    type: "text",
    section: "Speech",
    defaultValue: "ogg",
  },
  {
    key: "DISCORD_VOICE_STT_COMMAND",
    label: "Discord STT Command Override",
    description: "Optionales Command-Override nur fuer Discord Voice",
    type: "text",
    section: "Speech",
    defaultValue: "C:/tools/whispercpp/whisper-cli.exe",
  },
  {
    key: "DISCORD_VOICE_STT_ARGS",
    label: "Discord STT Arguments Override",
    description: "Optionales Args-Override nur fuer Discord Voice",
    type: "textarea",
    section: "Speech",
    defaultValue: "-m C:/tools/whispercpp/models/ggml-base.bin -f {input} -otxt -of {outputBase} -l de",
  },
  {
    key: "DISCORD_VOICE_STT_TIMEOUT_MS",
    label: "Discord STT Timeout (ms)",
    description: "Optionales Timeout-Override fuer Discord Voice",
    type: "number",
    section: "Speech",
    defaultValue: "180000",
  },
  {
    key: "NODEJS_WHISPER_MODEL_NAME",
    label: "nodejs-whisper Model",
    description: "Whisper-Modellname (tiny, base, small, medium, large, ...)",
    type: "text",
    section: "Speech",
    defaultValue: "base",
  },
  {
    key: "NODEJS_WHISPER_MODEL_ROOT_PATH",
    label: "nodejs-whisper Model Root Path",
    description: "Optionales Verzeichnis der ggml-Modelle",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "NODEJS_WHISPER_AUTO_DOWNLOAD",
    label: "nodejs-whisper Auto Download",
    description: "Lade fehlende Modelle automatisch herunter",
    type: "select",
    section: "Speech",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "NODEJS_WHISPER_USE_CUDA",
    label: "nodejs-whisper CUDA",
    description: "Aktiviert CUDA-Build fuer whisper.cpp (falls verfuegbar)",
    type: "select",
    section: "Speech",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "NODEJS_WHISPER_LANGUAGE",
    label: "nodejs-whisper Language",
    description: "Sprache fuer Erkennung (de, en, auto)",
    type: "text",
    section: "Speech",
    defaultValue: "auto",
  },
  {
    key: "NODEJS_WHISPER_TIMEOUT_MS",
    label: "nodejs-whisper Timeout (ms)",
    description: "Maximale Laufzeit fuer nodejs-whisper",
    type: "number",
    section: "Speech",
    defaultValue: "180000",
  },
  {
    key: "NODEJS_WHISPER_INPUT_EXT",
    label: "nodejs-whisper Input Extension",
    description: "Dateiendung fuer temporaere Audiodatei",
    type: "text",
    section: "Speech",
    defaultValue: "ogg",
  },
  {
    key: "DEFAULT_TEXT_TO_SPEECH_PROVIDER",
    label: "Default TTS Provider",
    description: "Server-seitiger Text-to-Speech Provider, der genutzt wird wenn der Voice-Tab nicht auf 'Web Speech API' steht.",
    type: "select",
    section: "Speech",
    defaultValue: "chatterbox",
    options: [
      { label: "Chatterbox Multilingual V3 (lokal, Emotion-Regler)", value: "chatterbox" },
      { label: "Qwen3-TTS (lokal, Stimmklon, 10 Sprachen)", value: "qwen3-tts" },
      { label: "Pocket TTS (lokal, CPU, Streaming, 7 Sprachen)", value: "pocket-tts" },
      { label: "Breeze (Cloud, Streaming, freie Emotion-Steuerung)", value: "breeze" },
      { label: "OpenAI TTS (Cloud)", value: "openai" },
      { label: "ElevenLabs (Cloud)", value: "elevenlabs" },
      { label: "Piper (lokal, self-hosted)", value: "piper" },
      { label: "Eigenes lokales Kommando (self-hosted)", value: "local" },
    ],
  },
  {
    key: "CHATTERBOX_SERVER_URL",
    label: "Chatterbox Server-URL",
    description: "Adresse des lokalen Chatterbox-Inferenz-Servers (apps/server/scripts/chatterbox_server.py).",
    type: "text",
    section: "Speech",
    defaultValue: "http://127.0.0.1:8890",
  },
  {
    key: "CHATTERBOX_DEFAULT_VOICE",
    label: "Chatterbox Standard-Stimme",
    description:
      "Name einer Referenzstimme aus der Bibliothek (siehe 'Referenzstimmen' unten, Upload moeglich). Leer = 'cryptnana-1', falls vorhanden, sonst eingebaute Standardstimme. Ueberschreibbar im Voice-Tab (dort als Dropdown).",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "CHATTERBOX_EMOTION_EXAGGERATION",
    label: "Chatterbox Emotion-Exaggeration (0-1)",
    description: "Staerke des Emotion-Reglers, sofern kein Preset im Voice-Tab gewaehlt ist. Hoeher = ausdrucksstaerker.",
    type: "number",
    section: "Speech",
    defaultValue: "0.5",
  },
  {
    key: "POCKET_TTS_SERVER_URL",
    label: "Pocket TTS Server-URL",
    description: "Adresse des lokalen Pocket-TTS-Servers (apps/server/scripts/pocket_tts_server.py).",
    type: "text",
    section: "Speech",
    defaultValue: "http://127.0.0.1:8893",
  },
  {
    key: "POCKET_TTS_DEFAULT_VOICE",
    label: "Pocket TTS Standard-Stimme",
    description:
      "Eingebaute Stimme (z.B. juergen, alba, estelle) oder Name einer Referenzaufnahme aus der Bibliothek. Leer = Standardstimme der jeweiligen Sprache. Ueberschreibbar im Voice-Tab.",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "QWEN_TTS_SERVER_URL",
    label: "Qwen3-TTS Server-URL",
    description: "Adresse des lokalen Qwen3-TTS-Inferenz-Servers (apps/server/scripts/qwen3_tts_server.py).",
    type: "text",
    section: "Speech",
    defaultValue: "http://127.0.0.1:8892",
  },
  {
    key: "QWEN_TTS_MODEL",
    label: "Qwen3-TTS Modell",
    description:
      "Base = Stimmklon aus Referenz-.wav (voices/), CustomVoice = feste Sprecher. Nur 1.7B-CustomVoice versteht Stil-Anweisungen. Wirkt nach Server-Neustart; erster Start laedt die Gewichte von Hugging Face.",
    type: "select",
    section: "Speech",
    defaultValue: "Qwen/Qwen3-TTS-12Hz-0.6B-Base",
    options: [
      { label: "0.6B Base (Stimmklon, kleinster VRAM-Bedarf)", value: "Qwen/Qwen3-TTS-12Hz-0.6B-Base" },
      { label: "0.6B CustomVoice (feste Sprecher)", value: "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice" },
      { label: "1.7B Base (Stimmklon, bessere Qualitaet)", value: "Qwen/Qwen3-TTS-12Hz-1.7B-Base" },
      { label: "1.7B CustomVoice (feste Sprecher + Stil-Anweisung)", value: "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice" },
    ],
  },
  {
    key: "QWEN_TTS_DEFAULT_VOICE",
    label: "Qwen3-TTS Standard-Stimme",
    description:
      "Base: Name einer Referenzstimme aus der Bibliothek (Upload unter 'Referenzstimmen'), leer = 'cryptnana-1' bzw. erste vorhandene. CustomVoice: Sprecher wie Ryan, Aiden, Vivian. Ueberschreibbar im Voice-Tab.",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "BREEZE_API_KEY",
    label: "Breeze API Key",
    description: "Schluessel fuer die Breeze TTS 2 API (https://breezeblue.ai/breeze-tts-2).",
    type: "password",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "BREEZE_DEFAULT_VOICE_ID",
    label: "Breeze Standard-Stimme",
    description: "Standard-Stimme (Voice-ID aus der Voice Galaxy) fuer Breeze. Ueberschreibbar im Voice-Tab.",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "BREEZE_WS_URL",
    label: "Breeze WebSocket-URL",
    description: "Streaming-Endpunkt der Breeze-API. Nur aendern, wenn Breeze eine abweichende URL vorgibt.",
    type: "text",
    section: "Speech",
    defaultValue: "wss://api.breezeblue.ai/v1/tts/stream",
  },
  {
    key: "OPENAI_TTS_MODEL",
    label: "OpenAI TTS Model",
    description: "Modellname fuer OpenAI Text-to-Speech (tts-1 = schneller, tts-1-hd = hoehere Qualitaet)",
    type: "select",
    section: "Speech",
    defaultValue: "tts-1",
    options: [
      { label: "tts-1 (schnell)", value: "tts-1" },
      { label: "tts-1-hd (hohe Qualitaet)", value: "tts-1-hd" },
      { label: "gpt-4o-mini-tts (unterstuetzt Emotion/Sprechstil-Anweisungen)", value: "gpt-4o-mini-tts" },
    ],
  },
  {
    key: "OPENAI_TTS_VOICE",
    label: "OpenAI TTS Voice",
    description: "Standard-Stimme fuer OpenAI TTS (z. B. alloy, echo, fable, onyx, nova, shimmer). Ueberschreibbar im Voice-Tab.",
    type: "text",
    section: "Speech",
    defaultValue: "alloy",
  },
  {
    key: "ELEVENLABS_API_KEY",
    label: "ElevenLabs API Key",
    description: "Schluessel fuer die ElevenLabs Text-to-Speech API",
    type: "password",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "ELEVENLABS_VOICE_ID",
    label: "ElevenLabs Voice-ID",
    description: "Standard-Stimme (Voice-ID) fuer ElevenLabs. Ueberschreibbar im Voice-Tab.",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "ELEVENLABS_MODEL",
    label: "ElevenLabs Model",
    description: "Modellname fuer ElevenLabs TTS (z. B. eleven_multilingual_v2)",
    type: "text",
    section: "Speech",
    defaultValue: "eleven_multilingual_v2",
  },
  {
    key: "ELEVENLABS_STABILITY",
    label: "ElevenLabs Stability (0-1)",
    description: "Niedriger = ausdrucksstaerker/emotionaler, hoeher = gleichmaessiger und stabiler.",
    type: "number",
    section: "Speech",
    defaultValue: "0.5",
  },
  {
    key: "ELEVENLABS_SIMILARITY_BOOST",
    label: "ElevenLabs Similarity Boost (0-1)",
    description: "Wie stark die Ausgabe der Original-Stimme angeglichen wird.",
    type: "number",
    section: "Speech",
    defaultValue: "0.75",
  },
  {
    key: "PIPER_EXECUTABLE_PATH",
    label: "Piper Executable Path",
    description: "Pfad zur Piper-Programmdatei (https://github.com/rhasspy/piper), oder 'piper' wenn im PATH.",
    type: "text",
    section: "Speech",
    defaultValue: "piper",
  },
  {
    key: "PIPER_MODEL_PATH",
    label: "Piper Voice Model",
    description: "Pfad zu einer heruntergeladenen .onnx-Stimmdatei (z. B. von https://huggingface.co/rhasspy/piper-voices). Ueberschreibbar im Voice-Tab.",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "PIPER_LENGTH_SCALE",
    label: "Piper Tempo (Length Scale)",
    description: "Sprechgeschwindigkeit. Kleiner als 1 = schneller, groesser als 1 = langsamer.",
    type: "number",
    section: "Speech",
    defaultValue: "1",
  },
  {
    key: "PIPER_NOISE_SCALE",
    label: "Piper Ausdrucksvarianz (Noise Scale)",
    description: "Hoeher = ausdrucksstaerkere/variablere Betonung, niedriger = gleichmaessiger.",
    type: "number",
    section: "Speech",
    defaultValue: "0.667",
  },
  {
    key: "PIPER_NOISE_W",
    label: "Piper Phonemdauer-Varianz (Noise W)",
    description: "Steuert die Variation der Phonemlaengen - hoeher wirkt natuerlicher/weniger monoton.",
    type: "number",
    section: "Speech",
    defaultValue: "0.8",
  },
  {
    key: "PIPER_SENTENCE_SILENCE",
    label: "Piper Satzpause (Sekunden)",
    description: "Kuenstliche Pause zwischen Saetzen.",
    type: "number",
    section: "Speech",
    defaultValue: "0.2",
  },
  {
    key: "PIPER_SPEAKER_ID",
    label: "Piper Sprecher-ID",
    description: "Nur fuer Multi-Speaker-Modelle: Index des gewuenschten Sprechers. Leer lassen bei Single-Speaker-Modellen.",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "LOCAL_TTS_COMMAND",
    label: "Local TTS Command",
    description: "Ausfuehrbares Kommando fuer beliebige lokale TTS-Engines (z. B. Piper direkt oder eine andere self-hosted Engine).",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "LOCAL_TTS_ARGS",
    label: "Local TTS Arguments",
    description: "Argumente mit Platzhaltern wie {textFile}, {output}, {model}, {voice}. Der Text wird zusaetzlich immer auf STDIN gepiped (z. B. fuer Piper).",
    type: "textarea",
    section: "Speech",
    defaultValue: "--output_file {output}",
  },
  {
    key: "LOCAL_TTS_MODEL",
    label: "Local TTS Model",
    description: "Optionaler Wert fuer den {model}-Platzhalter in Local TTS Arguments (z. B. Pfad zu einer Stimmdatei).",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "LOCAL_TTS_WORKDIR",
    label: "Local TTS Working Directory",
    description: "Optionales Arbeitsverzeichnis fuer das lokale TTS-Kommando.",
    type: "text",
    section: "Speech",
    defaultValue: "",
  },
  {
    key: "LOCAL_TTS_TIMEOUT_MS",
    label: "Local TTS Timeout (ms)",
    description: "Maximale Laufzeit fuer das lokale TTS-Kommando.",
    type: "number",
    section: "Speech",
    defaultValue: "60000",
  },
  {
    key: "LOCAL_TTS_OUTPUT_EXT",
    label: "Local TTS Output Extension",
    description: "Dateiendung der erzeugten Audiodatei (wav, mp3, ogg, flac).",
    type: "text",
    section: "Speech",
    defaultValue: "wav",
  },
  {
    key: "AGENT_MAX_ITERATIONS",
    label: "Max Iterations (Full Mode)",
    description: "Maximale Agent-Schleifen pro Anfrage im Full-Mode. Light-/Chatbot-Mode nutzen eigene, niedrigere Obergrenzen (siehe unten). Gilt NICHT fuer Coding-Laeufe: die haben eigene Budgets und ueberstimmen diese Setting (Coding-Area-Chat & Plan-Umsetzung -> AGENT_CODING_MAX_ITERATIONS; Chat-Plan-Umsetzung 'Umsetzen' -> CODING_AGENT_MAX_ITERATIONS_-Tiers).",
    type: "number",
    section: "Agent",
    defaultValue: "50",
  },
  {
    key: "AGENT_LIGHTWEIGHT_MAX_ITERATIONS",
    label: "Max Iterations (Lightweight)",
    description: "Iterations-Obergrenze im Lightweight-Mode (kurze, einfache Anfragen). Wird nie ueber Max Iterations (Full) hinaus angehoben. Vorher fest 10.",
    type: "number",
    section: "Agent",
    defaultValue: "10",
  },
  {
    key: "AGENT_CHATBOT_MAX_ITERATIONS",
    label: "Max Iterations (Chatbot)",
    description: "Iterations-Obergrenze im Chatbot-Mode (triviale Anfragen). Tool-Roundtrips (Task/Browser/Datum) heben die Untergrenze automatisch an. Vorher fest 5.",
    type: "number",
    section: "Agent",
    defaultValue: "5",
  },
  {
    key: "AGENT_COST_BUDGET_USD",
    label: "Kostenbudget pro Lauf (USD)",
    description: "Warnt (bzw. stoppt) sobald die geschaetzten LLM-Kosten eines Laufs diesen Betrag erreichen. 0 = nur mitzaehlen, keine Grenze. Lokale Modelle kosten 0.",
    type: "number",
    section: "Agent",
    defaultValue: "0",
  },
  {
    key: "AGENT_COST_GOVERNOR_STOP",
    label: "Bei Budget-Ueberschreitung stoppen",
    description: "Aus (Standard) = nur warnen und weiterarbeiten. Aktiv = Lauf beim Erreichen des Budgets abbrechen. Der Agent trifft keine autonome Kostenentscheidung ohne diese Freigabe.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv (stoppen)", value: "true" },
      { label: "Aus (nur warnen)", value: "false" },
    ],
  },
  {
    key: "AGENT_ENABLE_VISION",
    label: "Vision-Analyse (Observer)",
    description: "Aktiviert das analyze_ui_layout-Tool zur visuellen Analyse von Screenshots. Benoetigt ein vision-faehiges Modell im aktiven Provider (z. B. multimodales GGUF in LM Studio). Aus = Tool meldet sich deaktiviert.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_NATIVE_TOOLS_ENABLED",
    label: "Natives Tool-Calling",
    description: "Aktiv (Standard) = das Modell ruft Tools ueber sein natives JSON-Function-Calling auf. Aus = immer das [TOOL:...]-Textformat verwenden, bei dem Datei-Inhalt woertlich zwischen Markern steht statt als escapetes JSON-Argument. Kleine lokale Modelle (z. B. LM Studio) lassen bei nativem Calling oft das content-Argument beim Schreiben groesser Dateien einfach weg - dann hilft nur Aus. Narrows nur ein, was der Provider ohnehin unterstuetzt; erzwingt nichts.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus (Textformat erzwingen)", value: "false" },
    ],
  },
  {
    key: "AGENT_CODING_MAX_ITERATIONS",
    label: "Coding: Max Iterations",
    description: "Iterations-Budget fuer Coding-Laeufe (Coding-Area-Chat & CodingWorkspace-Plan-Ausfuehrung). Coding ist mehrstufig (schreiben -> pruefen -> fixen); der normale Modus-Cap (5-10) reicht fuer grosse Tasks nicht. Betrifft NUR Coding, nicht den normalen Chat. Vorrang: Diese Setting ueberstimmt AGENT_MAX_ITERATIONS fuer Coding-Area-Chat und CodingWorkspace-Plan-Umsetzung; die Chat-Plan-Umsetzung ('Umsetzen') nutzt stattdessen die CODING_AGENT_MAX_ITERATIONS_-Tiers (einfach/mittel/komplex).",
    type: "number",
    section: "Agent",
    defaultValue: "60",
  },
  {
    key: "AGENT_CODING_MAX_IDENTICAL_VERIFY_FAILURES",
    label: "Coding: Max identische Verify-Fehlschlaege",
    description: "Wie viele Coding-Versuche in Folge mit EXAKT demselben Verifikationsfehler erlaubt sind, bevor der Lauf als nicht-konvergierend abgebrochen wird (statt den Rest des Attempt-Budgets an einer erwiesenermassen wirkungslosen Korrektur zu verbrennen). Erhoehen, wenn ein Lauf zu frueh aufgibt, obwohl noch Aussicht auf Konvergenz besteht. Default 3.",
    type: "number",
    section: "Agent",
    defaultValue: "3",
  },
  {
    key: "AGENT_CODING_ENABLE_REFLECTION",
    label: "Coding: Reflection",
    description: "Qualitaets-Reflection waehrend Coding-Laeufen. Standard aus: auf langen Code-Antworten mit lokalem Modell laufen diese Pässe regelmaessig in den Timeout. Nur bei schnellen Modellen sinnvoll zu aktivieren.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus (empfohlen)", value: "false" },
    ],
  },
  {
    key: "AGENT_CODING_ENABLE_VERIFY",
    label: "Coding: Verify",
    description: "Verify-Pass waehrend Coding-Laeufen. Standard aus (gleicher Grund wie Reflection). Fuer Code liefert der eingebaute Typecheck/Build meist die bessere Pruefung.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus (empfohlen)", value: "false" },
    ],
  },
  {
    key: "AGENT_MAX_TOOL_RESULT_CHARS",
    label: "Max. Tool-Ergebnis (Zeichen)",
    description: "Harte Obergrenze fuer das serialisierte JSON eines einzelnen Tool-Ergebnisses (z. B. eine Datei-read), bevor es in die Konversation aufgenommen wird. War frueher fest auf 8000 verdrahtet - ein grosser Read wurde immer auf 8KB gekappt, egal was das Tool tatsaechlich gelesen hat. Gilt fuer den normalen Chat-Agent; Coding-Laeufe nutzen die hoehere Coding-Agent-Variante darunter.",
    type: "number",
    section: "Agent",
    defaultValue: "20000",
  },
  {
    key: "AGENT_MAX_TOOL_FIELD_CHARS",
    label: "Max. Tool-Ergebnis-Feld (Zeichen)",
    description: "Obergrenze fuer ein einzelnes String-Feld innerhalb eines Tool-Ergebnisses (z. B. der Dateiinhalt), bevor das gesamte Ergebnis erneut gegen die Ergebnis-Obergrenze geprueft wird. Verhindert, dass ein einzelnes riesiges Feld das komplette Budget verbraucht.",
    type: "number",
    section: "Agent",
    defaultValue: "10000",
  },
  {
    key: "AGENT_TOOL_RESULT_PREVIEW_CHARS",
    label: "Tool-Ergebnis Vorschau (Zeichen)",
    description: "Laenge der Inline-Vorschau, wenn ein Tool-Ergebnis auch nach Feld-Kuerzung noch zu gross ist - der Rest wird ueber tool_staging nachgelesen.",
    type: "number",
    section: "Agent",
    defaultValue: "3000",
  },
  {
    key: "AGENT_MAX_CONTEXT_CHARS",
    label: "Max. Kontext-Budget (Zeichen)",
    description: "Gesamtbudget an Zeichen, gegen das der Run-Loop die Verlaufsnachrichten auswaehlt - relevant fuer Modelle, deren echtes Kontextfenster unbekannt ist (bei bekannten Modellen wird das Budget stattdessen aus deren echtem Token-Fenster abgeleitet). Nur im Full-Mode wirksam.",
    type: "number",
    section: "Agent",
    defaultValue: "120000",
  },
  {
    key: "AGENT_FS_READ_DEFAULT_LINES",
    label: "Datei-Read: Standard-Zeilenlimit",
    description: "Wie viele Zeilen das filesystem-Tool bei action:read zurueckgibt, wenn das Modell kein eigenes 'limit' angibt.",
    type: "number",
    section: "Agent",
    defaultValue: "4000",
  },
  {
    key: "AGENT_FS_READ_MAX_BYTES",
    label: "Datei-Read: Byte-Obergrenze",
    description: "Byte-Obergrenze fuer action:read, wenn das Modell kein eigenes 'maxBytes' angibt.",
    type: "number",
    section: "Agent",
    defaultValue: "1048576",
  },
  {
    key: "AGENT_FS_READ_MAX_LINE_CHARS",
    label: "Datei-Read: Max. Zeilenlaenge",
    description: "Laengste einzelne Zeile, die action:read unveraendert zurueckgibt, bevor sie gekappt wird (z. B. bei minifizierten Dateien).",
    type: "number",
    section: "Agent",
    defaultValue: "4000",
  },
  {
    key: "AGENT_FS_GLOB_MAX_RESULTS",
    label: "Glob: Max. Treffer",
    description: "Standard-Obergrenze fuer Treffer bei action:glob, wenn das Modell kein eigenes 'maxResults' angibt.",
    type: "number",
    section: "Agent",
    defaultValue: "2000",
  },
  {
    key: "AGENT_FS_GREP_MAX_RESULTS",
    label: "Grep: Max. Treffer",
    description: "Standard-Obergrenze fuer Treffer bei action:grep, wenn das Modell kein eigenes 'maxResults' angibt.",
    type: "number",
    section: "Agent",
    defaultValue: "1500",
  },
  {
    key: "AGENT_CODING_MAX_TOOL_RESULT_CHARS",
    label: "Coding: Max. Tool-Ergebnis (Zeichen)",
    description: "Wie AGENT_MAX_TOOL_RESULT_CHARS, aber nur fuer Coding-Laeufe (Coding-Area-Chat mit [CODING_CONTEXT] und der dedizierte CodingAgent). Hoeher als der Chat-Standard, weil Coding regelmaessig ganze Dateien mittlerer Groesse sehen muss.",
    type: "number",
    section: "Agent",
    defaultValue: "60000",
  },
  {
    key: "AGENT_CODING_MAX_TOOL_FIELD_CHARS",
    label: "Coding: Max. Tool-Ergebnis-Feld (Zeichen)",
    description: "Wie AGENT_MAX_TOOL_FIELD_CHARS, aber fuer Coding-Laeufe.",
    type: "number",
    section: "Agent",
    defaultValue: "30000",
  },
  {
    key: "AGENT_CODING_MAX_CONTEXT_CHARS",
    label: "Coding: Max. Kontext-Budget (Zeichen)",
    description: "Wie AGENT_MAX_CONTEXT_CHARS, aber fuer Coding-Laeufe - hoeher angesetzt, damit ein grosser Datei-Read nicht wieder aus dem Kontext herausfaellt.",
    type: "number",
    section: "Agent",
    defaultValue: "200000",
  },
  {
    key: "AGENT_CODING_MAX_CONTEXT_MESSAGES",
    label: "Coding: Max. Nachrichten im Kontext",
    description: "Wie viele Verlaufs-Nachrichten ein Coding-Lauf (CodingAgent und Coding-Area-Chat) dem Modell mitschickt. Jeder Tool-Aufruf kostet zwei Nachrichten - beim alten Wert 60 verlor das Modell nach ca. 30 Aufrufen die gelesenen Dateien aus dem Blick und editierte aus dem Gedaechtnis. Das Zeichen-Budget oben (bzw. das echte Kontextfenster bekannter Modelle) begrenzt zusaetzlich.",
    type: "number",
    section: "Agent",
    defaultValue: "400",
  },
  {
    key: "AGENT_CODING_MAX_CONTEXT_MESSAGE_CHARS",
    label: "Coding: Max. Zeichen pro Nachricht",
    description: "Obergrenze fuer eine einzelne Nicht-Tool-Nachricht (Antworten, Prompts) im Coding-Kontext. Tool-Ergebnisse werden nie gekuerzt, sondern ggf. per Pruning (unten) ersetzt. Frueher 12000.",
    type: "number",
    section: "Agent",
    defaultValue: "40000",
  },
  {
    key: "AGENT_CODING_PRUNE_TOOL_OUTPUTS",
    label: "Coding: Alte Tool-Ausgaben kuerzen statt Verlauf abschneiden",
    description: "Wird der Kontext zu gross, werden zuerst ALTE grosse Tool-Ausgaben (z. B. frueher gelesene Dateien) durch einen kurzen Hinweis ersetzt - Ziel, Begruendungen und Ablauf der Tool-Aufrufe bleiben sichtbar (opencode-Prinzip). Gekuerzt wird schubweise, damit der Prompt-Cache stabil bleibt. Aus = altes Verhalten (aelteste Nachrichten fallen komplett heraus).",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_CODING_PRUNE_PROTECT_CHARS",
    label: "Coding: Geschuetzte Tool-Ausgaben (Zeichen)",
    description: "So viele Zeichen der NEUESTEN Tool-Ausgaben bleiben beim Pruning immer vollstaendig erhalten. Ab Ueberschreitung wird auf 60% dieses Werts gekuerzt.",
    type: "number",
    section: "Agent",
    defaultValue: "160000",
  },
  {
    key: "AGENT_CODING_FS_READ_DEFAULT_LINES",
    label: "Coding: Datei-Read Standard-Zeilenlimit",
    description: "Wie AGENT_FS_READ_DEFAULT_LINES, aber fuer Coding-Laeufe.",
    type: "number",
    section: "Agent",
    defaultValue: "8000",
  },
  {
    key: "AGENT_CODING_FS_READ_MAX_BYTES",
    label: "Coding: Datei-Read Byte-Obergrenze",
    description: "Wie AGENT_FS_READ_MAX_BYTES, aber fuer Coding-Laeufe.",
    type: "number",
    section: "Agent",
    defaultValue: "2097152",
  },
  {
    key: "AGENT_TIMEOUT_MS",
    label: "Timeout (ms)",
    description: "Inaktivitaets-Timeout fuer einen Agent-Run; wird bei Fortschritt zurueckgesetzt.",
    type: "number",
    section: "Agent",
    defaultValue: "600000",
  },
  {
    key: "AGENT_TOOL_TIMEOUT_SHELL_MS",
    label: "Shell Tool Timeout (ms)",
    description: "Maximale Laufzeit fuer Shell-Tool-Aufrufe.",
    type: "number",
    section: "Agent",
    defaultValue: "120000",
  },
  {
    key: "AGENT_TOOL_TIMEOUT_HTTP_MS",
    label: "HTTP Tool Timeout (ms)",
    description: "Maximale Laufzeit fuer HTTP-Tool-Aufrufe.",
    type: "number",
    section: "Agent",
    defaultValue: "60000",
  },
  {
    key: "AGENT_TOOL_TIMEOUT_BROWSER_MS",
    label: "Browser Tool Timeout (ms)",
    description: "Maximale Laufzeit fuer Browser-Automation und Waits.",
    type: "number",
    section: "Agent",
    defaultValue: "120000",
  },
  {
    key: "AGENT_TOOL_TIMEOUT_GIT_MS",
    label: "Git Tool Timeout (ms)",
    description: "Maximale Laufzeit fuer Git-Operationen.",
    type: "number",
    section: "Agent",
    defaultValue: "120000",
  },
  {
    key: "AGENT_QUALITY_PASS_TIMEOUT_MS",
    label: "Quality Pass Timeout (ms)",
    description: "Timeout pro Qualitaets-Durchlauf: Reflection, Meta-Reflection und Verify/Critic. Ein haengender lokaler Modell-Aufruf wird nach dieser Zeit abgebrochen, damit der Turn trotzdem abschliesst. Erhoehen, wenn 'Reflection skipped (timeout)' erscheint. Default 45000.",
    type: "number",
    section: "Agent",
    defaultValue: "45000",
  },
  {
    key: "AGENT_MAX_TOOL_FAILURES",
    label: "Max Tool Failures",
    description: "Nach dieser Anzahl aufeinanderfolgender Tool-Fehler stoppt der Agent.",
    type: "number",
    section: "Agent",
    defaultValue: "3",
  },
  {
    key: "AGENT_MAX_REPEATED_TOOL_CALL",
    label: "Max Repeated Tool Calls",
    description: "Grenze fuer identische Tool-Aufrufe, bevor Guardrail stoppt.",
    type: "number",
    section: "Agent",
    defaultValue: "3",
  },
  {
    key: "AGENT_STALE_READ_STREAK",
    label: "Max identische Lese-Iterationen",
    description: "Wie viele Iterationen in Folge exakt dieselben Lese-Aufrufe (ohne Aenderung dazwischen) erlaubt sind, bevor der Lauf als Endlosschleife abgebrochen wird. Schuetzt vor einem Modell, das dieselbe Datei immer wieder liest. Erhoehen, wenn lange Erkundungsphasen faelschlich abgebrochen werden. Default 4.",
    type: "number",
    section: "Agent",
    defaultValue: "4",
  },
  {
    key: "AGENT_SELF_REPAIR",
    label: "Self Repair",
    description: "Versucht fehlgeschlagene Tool-Aufrufe automatisch zu korrigieren (Schema-Abgleich, sonst LLM-Korrektur) und sofort erneut auszufuehren, bevor der Fehler gezaehlt wird.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_SELF_REPAIR_MAX_ATTEMPTS",
    label: "Self Repair Max Attempts",
    description: "Maximale Korrektur-Versuche pro fehlgeschlagenem Tool-Aufruf (0 = deaktiviert).",
    type: "number",
    section: "Agent",
    defaultValue: "1",
  },
  {
    key: "AGENT_AUTO_MEMORY",
    label: "Auto Memory",
    description: "Speichert Erkenntnisse aus erfolgreichen Tool-Operationen automatisch.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_ENABLE_REFLECTION",
    label: "Enable Reflection",
    description: "Aktiviert Qualitaetspruefung der finalen Antwort mit optionaler Verbesserung.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_REFLECTION_MAX_RETRIES",
    label: "Reflection Max Retries",
    description: "Maximale Anzahl Reflection-Verbesserungsdurchlaeufe pro Run.",
    type: "number",
    section: "Agent",
    defaultValue: "1",
  },
  {
    key: "AGENT_ENABLE_VERIFY",
    label: "Verifikation (Critic)",
    description: "Prueft die finale Antwort gegen konkrete Akzeptanzkriterien (pro Constraint bestanden/fehlgeschlagen) statt nur einer unscharfen Qualitaetsnote. Standard: aus.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_VERIFY_MAX_FIX_ATTEMPTS",
    label: "Verify Max Fix Attempts",
    description: "Maximale Korrektur-Durchlaeufe nach fehlgeschlagener Verifikation (0-3). 0 = nur pruefen und melden, keine Neuformulierung.",
    type: "number",
    section: "Agent",
    defaultValue: "1",
  },
  {
    key: "AGENT_VERIFY_DERIVE_CONSTRAINTS",
    label: "Kriterien automatisch ableiten",
    description: "Leitet ohne explizite Vorgaben eine Akzeptanz-Checkliste aus der Nutzeranfrage ab. Aus = Verifikation wird ohne Kriterien uebersprungen.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_CHECKLIST_ENABLED",
    label: "Session-Checkliste",
    description: "Leitet bei mehrstufigen Aufgaben eine Checkliste aus dem Plan ab, injiziert pro Iteration den aktuellen Schritt und verifiziert jeden Schritt vor Abschluss. Zeigt den Fortschritt (erledigt/offen/unbestaetigt) im Chat. Standard: aus.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_CHECKLIST_MIN_COMPLEXITY",
    label: "Checkliste ab Komplexitaet",
    description: "Ab welcher geschaetzten Plan-Komplexitaet die Checkliste aktiv wird. Triviale Anfragen bekommen nie eine Checkliste.",
    type: "select",
    section: "Agent",
    defaultValue: "medium",
    options: [
      { label: "Niedrig", value: "low" },
      { label: "Mittel", value: "medium" },
      { label: "Hoch", value: "high" },
    ],
  },
  {
    key: "AGENT_CHECKLIST_MAX_ITEM_ATTEMPTS",
    label: "Checkliste: max. Versuche pro Schritt",
    description: "Wie oft ein fehlgeschlagener Checklisten-Schritt wiederholt wird, bevor er uebersprungen wird (1-5). Jeder Wiederholung wird eine konkrete Reparatur-Anweisung mitgegeben. Standard: 3 (zwei echte Reparaturversuche) - hoehere Werte helfen kleineren Modellen, kosten aber mehr Tokens.",
    type: "number",
    section: "Agent",
    defaultValue: "3",
  },
  {
    key: "AGENT_CHECKLIST_SKIPPED_POLICY",
    label: "Checkliste: nicht bestaetigte Schritte",
    description: "Verhalten, wenn ein Schritt nicht hart verifizierbar ist. 'Weich' akzeptiert und markiert ihn als unbestaetigt; 'Strikt' wiederholt wie einen Fehler.",
    type: "select",
    section: "Agent",
    defaultValue: "soft",
    options: [
      { label: "Weich (akzeptieren)", value: "soft" },
      { label: "Strikt (wiederholen)", value: "strict" },
    ],
  },
  {
    key: "AGENT_RUN_JOURNAL_ENABLED",
    label: "Run-Journal",
    description: "Agent merkt sich waehrend eines Laufs (unabhaengig von der Checkliste), welche Aktionen er bereits ausgefuehrt hat (Dateien geschrieben, APIs aufgerufen, Tools genutzt), und bekommt das pro Iteration als kurze Erinnerung im Prompt, um Doppelarbeit zu vermeiden. Rein im Arbeitsspeicher, nicht persistiert. Standard: an.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_REFLECTION_STORE_MEMORY",
    label: "Reflection -> Memory",
    description: "Speichert Reflection-Erkenntnisse (Issues/Qualitaet) als lernbare Long-Term Memory.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_REFLECTION_META_REVIEW",
    label: "Meta Reflection",
    description: "Fuehrt nach Reflection eine zweite Reflexion ueber das bereits verbesserte Ergebnis aus.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_REFLECTION_POST_ITERATION",
    label: "Post-Iteration Assessment",
    description: "Bewertet Antwortqualitaet auch nach Iteration-Limit (fuer Lernen, keine Verbesserung mehr möglich).",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_REFLECTION_POST_ITERATION_MIN_QUALITY",
    label: "Post-Iteration Min Quality",
    description: "Speichere Learnings nur wenn Qualitaet <= diesem Level ist (poor, adequate, good, excellent).",
    type: "select",
    section: "Agent",
    defaultValue: "adequate",
    options: [
      { label: "Poor (Alle Fehler)", value: "poor" },
      { label: "Adequate (Gute Balance)", value: "adequate" },
      { label: "Good (Nur sehr schlecht)", value: "good" },
      { label: "Excellent (Nie speichern)", value: "excellent" },
    ],
  },
  {
    key: "AGENT_AUTO_SKILL_SELECTION",
    label: "Auto Skill Selection",
    description: "Automatische Skill-Auswahl anhand Anfrage-Relevanz.",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "AGENT_SKILL_BEHAVIOR",
    label: "Skill Behavior",
    description: "Automatic: Agent waehlt relevante Skills aus aktivierten Skills. Active Skills: Alle aktivierten Skills werden voll geladen.",
    type: "select",
    section: "Agent",
    defaultValue: "automatic",
    options: [
      { label: "Auto Skills = Automatic", value: "automatic" },
      { label: "Active Skills = All Activated full loaded", value: "active" },
    ],
  },
  {
    key: "AGENT_AUTO_SKILL_FALLBACK_NONE",
    label: "Auto Skill Fallback",
    description: "Wenn im Automatic-Mode kein passender Skill gefunden wird: Keine Skills laden (Aktiv) oder alle aktivierten Skills laden (Aus).",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "No auto-selection => no skill loaded", value: "true" },
      { label: "No auto-selection => load all activated skills", value: "false" },
    ],
  },
  {
    key: "AGENT_AUTO_SKILL_THRESHOLD",
    label: "Auto Skill Threshold",
    description: "Mindest-Score (0.0-1.0), damit ein Skill automatisch geladen wird.",
    type: "number",
    section: "Agent",
    defaultValue: "0.78",
  },
  {
    key: "AGENT_AUTO_SKILL_MARGIN",
    label: "Auto Skill Margin",
    description: "Mindestabstand zum zweitbesten Skill, um Ambiguitaet zu vermeiden.",
    type: "number",
    section: "Agent",
    defaultValue: "0.2",
  },
  {
    key: "AGENT_AUTO_SKILL_MIN_INPUT_LEN",
    label: "Auto Skill Min Input Length",
    description: "Mindest-Laenge der Anfrage fuer Auto-Skill-Auswahl.",
    type: "number",
    section: "Agent",
    defaultValue: "20",
  },
  {
    key: "AGENT_AUTO_SKILL_MIN_OVERLAP",
    label: "Auto Skill Min Overlap",
    description: "Mindestens benoetigte Token-Ueberschneidung zwischen Anfrage und Skill.",
    type: "number",
    section: "Agent",
    defaultValue: "2",
  },
  {
    key: "AUDIO_ENABLED",
    label: "Audio Tab Enabled",
    description:
      "Aktiviert den Audio-Tab (Sprach-Workspace mit Visualisierung, Live-Transkript und sprachgesteuerter Browser-Automation).",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Deaktiviert", value: "false" },
      { label: "Aktiviert", value: "true" },
    ],
  },
  {
    key: "CODING_ENABLED",
    label: "Coding Area Enabled",
    description: "Aktiviert den Coding-Bereich (Menuepunkt + Coding-Workspace mit Chat und Editor).",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "PLUGIN_CREATION_ENABLED",
    label: "Plugin-Erstellung durch Agent",
    description: "Erlaubt dem Plugin-Builder, sandboxed Plugins zu erzeugen. Widget-Plugins erhalten eine feste Systemstruktur; der Agent fuellt nur die freigegebenen Widget-Dateien. Neue Plugins bleiben bis zur manuellen Freigabe deaktiviert. Benoetigt zusaetzlich 'Coding Area Enabled'.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "SKILL_CREATION_ENABLED",
    label: "Skill-Erstellung durch Agent",
    description: "Erlaubt dem internen Builder, Skills atomar nach dem Skill-Loader-Format zu erstellen. Frontmatter und Struktur werden vom System erzeugt und vor der Installation mit dem echten Loader-Validator geprüft.",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "BUILDER_AGENT_MODE",
    label: "Agent-Builder Modus",
    description: "Legt fest, ob der Agent Builder nur auf Befehl verwenden, selbst passende Plugins oder Skills vorschlagen oder sie autonom bauen und testen darf. Aktivierung bleibt bei Plugins immer manuell.",
    type: "select",
    section: "Agent",
    defaultValue: "manual",
    options: [
      { label: "Nur auf Befehl", value: "manual" },
      { label: "Vorschlagen", value: "suggest" },
      { label: "Autonom bauen", value: "autonomous" },
    ],
  },
  {
    key: "PLAN_MODE_ENABLED",
    label: "Plan-Modus aktiviert",
    description: "Aktiviere Plan-Modus fuer strukturierte Planung ohne Tool-Ausfuehrung",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "PLAN_MODE_AUTO_SAVE",
    label: "Plans automatisch speichern",
    description: "Speichere erstellte Pläne automatisch in der Datenbank",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "PLAN_MODE_AUTO_EXECUTE",
    label: "Auto-Execution nach Plan-Refinement",
    description: "Starte automatisch Umsetzung nach Plan-Verbesserung",
    type: "select",
    section: "Agent",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "PLAN_MODE_MARKDOWN_PATH",
    label: "Plan Markdown Verzeichnis",
    description: "Pfad zum Speichern von Plan-Markdown-Dateien (relativ zu shared-workspace)",
    type: "text",
    section: "Agent",
    defaultValue: "plans",
  },
  {
    key: "EXECUTION_MODE_AUTO_CREATE_PROJECT",
    label: "Auto-Project-Erstellung bei Umsetzung",
    description: "Erstelle automatisch ein Projekt beim Umsetzung-Start",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "EXECUTION_MODE_VALIDATION_INTERVAL",
    label: "Validierungs-Intervall (Sekunden)",
    description: "Wie oft LLM Ergebnisse überprüft (während Umsetzung)",
    type: "number",
    section: "Agent",
    defaultValue: "30",
  },
  {
    key: "EXECUTION_MODE_MAX_RETRIES",
    label: "Max. Wiederholungsversuche",
    description: "Maximale Versuche, Task wiederzuholeb wenn fehlgeschlagen",
    type: "number",
    section: "Agent",
    defaultValue: "3",
  },
  {
    key: "EXECUTION_MODE_TIMEOUT_MINUTES",
    label: "Execution Timeout (Minuten)",
    description: "Maximale Ausführungszeit bis Sicherheitstimeout",
    type: "number",
    section: "Agent",
    defaultValue: "30",
  },
  {
    key: "EXECUTION_MODE_UPDATE_PLAN_FILE",
    label: "Plan-Datei während Ausführung updaten",
    description: "Markiere fertige Schritte in der Plan-Markdown-Datei",
    type: "select",
    section: "Agent",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "MEMORY_AUTO_APPROVE",
    label: "Gelerntes automatisch freigeben",
    description:
      "Aktiv: Was der Agent selbst lernt, ist sofort wieder abrufbar. Aus: Jeder automatische Lerneintrag landet als 'pending' im Memory-Browser und wirkt erst nach manueller Freigabe.",
    type: "select",
    section: "Memory",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus (manuelle Freigabe)", value: "false" },
    ],
  },
  {
    key: "MEMORY_SHORT_TERM_LIMIT",
    label: "Short-Term Memory Limit",
    description: "Maximale Anzahl kurzzeitiger Memory-Eintraege",
    type: "number",
    section: "Memory",
    defaultValue: "50",
  },
  {
    key: "MEMORY_IMPORTANCE_THRESHOLD",
    label: "Memory Importance Threshold",
    description: "Mindest-Relevanz zum Speichern in Memory",
    type: "number",
    section: "Memory",
    defaultValue: "2",
  },
  {
    key: "AGENT_MEMORY_CHAR_LIMIT",
    label: "Agent Memory Char Limit",
    description: "Max. Zeichen ueber alle Agent-Memory-Eintraege (target=memory), bevor neue Schreibungen abgelehnt werden.",
    type: "number",
    section: "Memory",
    defaultValue: "2200",
  },
  {
    key: "USER_MEMORY_CHAR_LIMIT",
    label: "User Memory Char Limit",
    description: "Max. Zeichen ueber alle User-Profil-Memory-Eintraege (target=user), bevor neue Schreibungen abgelehnt werden.",
    type: "number",
    section: "Memory",
    defaultValue: "1375",
  },
  {
    key: "WIKI_ENABLED",
    label: "LLM Wiki Enabled",
    description: "Aktiviert/deaktiviert LLM-Wiki komplett. Bei Aus keine Ingestion, kein Auto-Lernen.",
    type: "select",
    section: "Memory",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "WIKI_SHARED_SOURCE_PATH",
    label: "Wiki Source Path",
    description: "Relativer Pfad unter shared-workspace, Standard: llm-wiki",
    type: "text",
    section: "Memory",
    defaultValue: "llm-wiki",
  },
  {
    key: "WIKI_SHARED_SOURCE_AUTO_MEMORY",
    label: "Wiki Auto Memory",
    description: "Erzeugt aus ingestierten Wiki-Dateien automatisch semantic Memory-Eintraege.",
    type: "select",
    section: "Memory",
    defaultValue: "true",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "WIKI_AUTO_APPROVE",
    label: "Wiki Auto Approve",
    description: "Neue Wiki-Chunks direkt als approved markieren (sonst candidate).",
    type: "select",
    section: "Memory",
    defaultValue: "false",
    options: [
      { label: "Aktiv", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "WIKI_SHARED_SOURCE_MAX_FILE_SIZE_KB",
    label: "Wiki Max File Size (KB)",
    description: "Dateien groesser als dieser Wert werden beim Ingest ignoriert.",
    type: "number",
    section: "Memory",
    defaultValue: "256",
  },
  {
    key: "WIKI_INGEST_INTERVAL_MS",
    label: "Wiki Ingest Interval (ms)",
    description: "Scan-Intervall fuer shared-workspace/llm-wiki.",
    type: "number",
    section: "Memory",
    defaultValue: "30000",
  },
  {
    key: "WIKI_CHUNK_SIZE_CHARS",
    label: "Wiki Chunk Size (chars)",
    description: "Maximale Groesse eines Wiki-Textchunks.",
    type: "number",
    section: "Memory",
    defaultValue: "1400",
  },
  {
    key: "WIKI_CHUNK_OVERLAP_CHARS",
    label: "Wiki Chunk Overlap (chars)",
    description: "Ueberlappung zwischen zwei Chunks fuer bessere Treffer.",
    type: "number",
    section: "Memory",
    defaultValue: "200",
  },
  {
    key: "DATABASE_ENGINE",
    label: "Database Engine",
    description: "Wählen Sie zwischen SQLite (lokal) und MySQL/MariaDB (netzwerk). SQLite ist das Fallback.",
    type: "select",
    section: "Database",
    defaultValue: "sqlite",
    options: [
      { label: "SQLite (lokal)", value: "sqlite" },
      { label: "MySQL/MariaDB (Netzwerk)", value: "mysql" },
    ],
  },
  {
    key: "DATABASE_URL",
    label: "Database Connection URL",
    description: "SQLite: file:./storage/ducki.db | MySQL: mysql://user:password@host:port/database",
    type: "text",
    section: "Database",
    defaultValue: "file:./storage/ducki.db",
  },
  {
    key: "DB_URL",
    label: "Fallback Database URL",
    description: "Alternativer URL für Datenbankverbindung (wird vor DATABASE_URL geprüft). Leer lassen zum Überspringen.",
    type: "text",
    section: "Database",
    defaultValue: "",
  },
  {
    key: "CRYPTO_PAYMENT_ENABLED",
    label: "Crypto Payment modul",
    description: "Aktiviert die Kryptowährungs-Verwaltung in der Sidebar",
    type: "select",
    section: "Crypto",
    defaultValue: "false",
    options: [
      { label: "Aktiviert", value: "true" },
      { label: "Deaktiviert", value: "false" },
    ],
  },
  {
    key: "CRYPTO_AUTO_SYNC_ENABLED",
    label: "Auto-Synchronisierung",
    description: "Automatisches Synchronisieren von Transaktionen im Hintergrund",
    type: "select",
    section: "Crypto",
    defaultValue: "true",
    options: [
      { label: "An", value: "true" },
      { label: "Aus", value: "false" },
    ],
  },
  {
    key: "CRYPTO_REFRESH_INTERVAL_SECONDS",
    label: "Aktualisierungsintervall (Sekunden)",
    description: "Wie oft die Portfolio-Daten aktualisiert werden (min. 60)",
    type: "number",
    section: "Crypto",
    defaultValue: "300",
  },
  // Browser Configuration Settings
  {
    key: "BROWSER_HEADLESS_MODE",
    label: "Headless Mode",
    description: "Run browser in headless mode (no visible window)",
    type: "select",
    section: "Browser",
    defaultValue: "true",
    options: [
      { label: "Enabled", value: "true" },
      { label: "Disabled (Show Window)", value: "false" },
    ],
  },
  {
    key: "BROWSER_REUSE_SESSION",
    label: "Shared Session wiederverwenden",
    description: "Alle Agenten teilen sich eine Browser-Session statt bei jedem Lauf einen eigenen Browser zu starten. Deaktivieren, um für jeden Lauf einen frischen Browser zu erzwingen.",
    type: "select",
    section: "Browser",
    defaultValue: "true",
    options: [
      { label: "Enabled (geteilte Session)", value: "true" },
      { label: "Disabled (immer neuer Browser)", value: "false" },
    ],
  },
  {
    key: "BROWSER_VIEWPORT_WIDTH",
    label: "Viewport Width (px)",
    description: "Browser window width for screenshots (800-2560)",
    type: "number",
    section: "Browser",
    defaultValue: "1440",
  },
  {
    key: "BROWSER_VIEWPORT_HEIGHT",
    label: "Viewport Height (px)",
    description: "Browser window height for screenshots (600-1440)",
    type: "number",
    section: "Browser",
    defaultValue: "1024",
  },
  {
    key: "BROWSER_CUSTOM_EXECUTABLE_PATH",
    label: "Custom Browser Path",
    description: "Path to Chrome/Edge executable (leave empty for auto-detect)",
    type: "text",
    section: "Browser",
    defaultValue: "",
  },
  {
    key: "BROWSER_USER_AGENT",
    label: "Custom User Agent",
    description: "Custom user agent string (leave empty for Chrome default)",
    type: "text",
    section: "Browser",
    defaultValue: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  },
  {
    key: "BROWSER_SCREENSHOT_FORMAT",
    label: "Screenshot Format",
    description: "Bildformat für Screenshots. JPEG wird empfohlen: viele lokale Vision-Modelle (z.B. llama.cpp-basierte Qwen-VL Server) können WebP nicht dekodieren, wodurch Screenshots vom Modell nicht erkannt wurden. PNG bietet verlustfreie Qualität bei größerer Dateigröße.",
    type: "select",
    section: "Browser",
    defaultValue: "jpeg",
    options: [
      { label: "JPEG (Recommended)", value: "jpeg" },
      { label: "PNG (Lossless, größer)", value: "png" },
      { label: "WebP (nicht von allen Vision-Modellen unterstützt)", value: "webp" },
    ],
  },
  {
    key: "BROWSER_SCREENSHOT_QUALITY",
    label: "Screenshot Quality (0-100)",
    description: "Compression quality for screenshots (higher = larger file, better quality)",
    type: "number",
    section: "Browser",
    defaultValue: "80",
  },
  {
    key: "BROWSER_DISABLE_IMAGES",
    label: "Disable Images",
    description: "Don't load images (faster page load, no screenshots of images)",
    type: "select",
    section: "Browser",
    defaultValue: "false",
    options: [
      { label: "Enabled", value: "true" },
      { label: "Disabled", value: "false" },
    ],
  },
  {
    key: "BROWSER_BLOCK_RESOURCES",
    label: "Block Resources",
    description: "Block ads, tracking, or all external resources for faster load",
    type: "select",
    section: "Browser",
    defaultValue: "tracking",
    options: [
      { label: "None", value: "none" },
      { label: "Tracking Scripts Only", value: "tracking" },
      { label: "Ads + Tracking", value: "ads" },
      { label: "All External", value: "all" },
    ],
  },
  {
    key: "BROWSER_DISABLE_AUTOMATION",
    label: "Hide Automation Detection",
    description: "Hide navigator.webdriver to avoid anti-bot detection",
    type: "select",
    section: "Browser",
    defaultValue: "true",
    options: [
      { label: "Enabled", value: "true" },
      { label: "Disabled", value: "false" },
    ],
  },
  {
    key: "BROWSER_COOKIE_DETECTION",
    label: "Auto-Dismiss Cookie Banners",
    description: "Automatically detect and dismiss cookie consent banners",
    type: "select",
    section: "Browser",
    defaultValue: "false",
    options: [
      { label: "Enabled", value: "true" },
      { label: "Disabled", value: "false" },
    ],
  },
  {
    key: "BROWSER_PROXY_URL",
    label: "Proxy URL (Optional)",
    description: "Route browser traffic through HTTP/HTTPS proxy (e.g., http://proxy:8080)",
    type: "text",
    section: "Browser",
    defaultValue: "",
  },
];

const SECTIONS: Array<SettingField["section"]> = ["Provider", "API", "Speech", "Agent", "Memory", "Database", "Browser", "Crypto"];
type SettingsTab = SettingField["section"] | "Other" | "Theme" | "Overview" | "Chat Cleanup" | "LLM Provider Config" | "Credentials" | "Character" | "Pets" | "Backend" | "Voice" | "Cloud-Backup" | "Bots";

type SettingsNavItem = { id: string; icon: LucideIcon; tab?: SettingsTab; route?: string };

const SETTINGS_NAV_GROUPS: Array<{ id: string; items: SettingsNavItem[] }> = [
  { id: "personal", items: [
    { id: "overview", icon: SettingsIcon, tab: "Overview" },
    { id: "appearance", icon: Palette, tab: "Theme" },
    { id: "pets", icon: Sparkles, tab: "Pets" },
    { id: "voice", icon: Send, tab: "Voice" },
  ] },
  { id: "ai", items: [
    { id: "models", icon: Cpu, tab: "Provider" },
    { id: "providerConfig", icon: Sliders, tab: "LLM Provider Config" },
    { id: "credentials", icon: Lock, tab: "Credentials" },
    { id: "agent", icon: Sparkles, tab: "Agent" },
    { id: "bots", icon: Bot, tab: "Bots" },
  ] },
  { id: "system", items: [
    { id: "data", icon: Database, tab: "Database" },
    { id: "memory", icon: BookOpen, tab: "Memory" },
    { id: "backup", icon: CloudUpload, tab: "Cloud-Backup" },
    { id: "browser", icon: Monitor, tab: "Browser" },
    { id: "backend", icon: Server, tab: "Backend" },
    { id: "cleanup", icon: Trash2, tab: "Chat Cleanup" },
    { id: "other", icon: SettingsIcon, tab: "Other" },
  ] },
  { id: "management", items: [
    { id: "tools", icon: Wrench, route: "/tools" },
    { id: "skills", icon: BookOpen, route: "/skills" },
    { id: "plugins", icon: Puzzle, route: "/plugins" },
    { id: "mcp", icon: PlugZap, route: "/mcp" },
    { id: "gateway", icon: Send, route: "/gateway" },
    { id: "logs", icon: ScrollText, route: "/logs" },
  ] },
];

const TAB_ICON_LOOKUP: Record<string, LucideIcon> = {
  ...TAB_ICONS,
  Theme: Palette,
  Character: Palette,
  Backend: Server,
  "Cloud-Backup": CloudUpload,
  "Chat Cleanup": Trash2,
  Bots: Bot,
  "LLM Provider Config": Sliders,
  Credentials: Lock,
  Skills: Sparkles,
  Crypto: Wallet,
  Other: SettingsIcon,
};

const THEME_MODE_ICONS: Record<ThemeMode, typeof Monitor> = {
  system: Monitor,
  light: Sun,
  dark: Moon,
};

function ThemeSettingsTab() {
  const { t } = useI18n();
  const {
    mode, setMode, accent, setAccent,
    lightBackground, setLightBackground, darkBackground, setDarkBackground,
    lightCard, setLightCard, darkCard, setDarkCard,
    font, setFont, fontSize, setFontSize, radius, setRadius, resetCustomization,
  } = useTheme();

  return (
    <div className="space-y-6">
      <div>
        <h3 className="text-sm font-semibold mb-1">{t("themeSettings.modeTitle")}</h3>
        <p className="text-xs text-muted-foreground mb-3">{t("themeSettings.modeDescription")}</p>
        <div className="flex flex-wrap gap-2">
          {THEME_MODES.map((value) => {
            const Icon = THEME_MODE_ICONS[value];
            const isActive = mode === value;
            return (
              <button
                key={value}
                type="button"
                onClick={() => setMode(value)}
                className={isActive ? "btn-primary flex items-center gap-2" : "btn-secondary flex items-center gap-2"}
              >
                <Icon className="w-4 h-4" />
                {t(`themeSettings.mode.${value}`)}
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <h3 className="text-sm font-semibold mb-1">{t("themeSettings.accentTitle")}</h3>
        <p className="text-xs text-muted-foreground mb-3">{t("themeSettings.accentDescription")}</p>
        <div className="flex flex-wrap gap-3">
          {ACCENT_COLORS.map((value) => {
            const isActive = accent === value;
            return (
              <button
                key={value}
                type="button"
                onClick={() => setAccent(value)}
                title={t(`themeSettings.accent.${value}`)}
                className={cn(
                  "relative w-10 h-10 rounded-full border-2 transition",
                  ACCENT_SWATCH_CLASS[value],
                  isActive ? "border-white" : "border-transparent hover:border-gray-500"
                )}
              >
                {isActive && (
                  <Check className="w-4 h-4 text-white absolute inset-0 m-auto drop-shadow" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      <div className="border-t border-border pt-6">
        <h3 className="text-sm font-semibold mb-1">{t("themeSettings.backgroundTitle")}</h3>
        <p className="text-xs text-muted-foreground mb-3">{t("themeSettings.backgroundDescription")}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {([
            ["pageLight", lightBackground, setLightBackground],
            ["pageDark", darkBackground, setDarkBackground],
            ["cardLight", lightCard, setLightCard],
            ["cardDark", darkCard, setDarkCard],
          ] as const).map(([label, value, onChange]) => (
            <label key={label} className="flex items-center gap-3 rounded-xl border border-border bg-card p-3">
              <input
                type="color"
                value={value}
                onChange={(event) => onChange(event.target.value)}
                className="h-11 w-11 shrink-0 cursor-pointer rounded-lg border border-border bg-transparent p-1"
                aria-label={t(`themeSettings.background.${label}`)}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium">{t(`themeSettings.background.${label}`)}</span>
                <span className="block font-mono text-xs uppercase text-muted-foreground">{value}</span>
              </span>
            </label>
          ))}
        </div>
      </div>

      <div className="border-t border-border pt-6">
        <h3 className="text-sm font-semibold mb-1">{t("themeSettings.fontTitle")}</h3>
        <p className="text-xs text-muted-foreground mb-3">{t("themeSettings.fontDescription")}</p>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {THEME_FONTS.map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setFont(value as ThemeFont)}
              style={{ fontFamily: THEME_FONT_STACKS[value] }}
              className={cn(
                "rounded-xl border px-3 py-3 text-left transition-colors",
                font === value ? "border-primary bg-primary/10 ring-1 ring-primary" : "border-border bg-card hover:bg-accent"
              )}
            >
              <span className="block text-sm font-semibold">{t(`themeSettings.font.${value}`)}</span>
              <span className="mt-1 block text-xs text-muted-foreground">Aa Bb 123</span>
            </button>
          ))}
        </div>
      </div>

      <div className="border-t border-border pt-6">
        <h3 className="text-sm font-semibold mb-1">{t("themeSettings.layoutTitle")}</h3>
        <p className="text-xs text-muted-foreground mb-4">{t("themeSettings.layoutDescription")}</p>
        <div className="grid gap-5 sm:grid-cols-2">
          <label>
            <span className="mb-2 flex items-center justify-between text-sm font-medium">
              {t("themeSettings.fontSize")}<span className="text-xs text-muted-foreground">{fontSize}px</span>
            </span>
            <input
              type="range"
              min="14"
              max="19"
              step="1"
              value={fontSize}
              onChange={(event) => setFontSize(Number(event.target.value))}
              className="w-full accent-primary"
            />
          </label>
          <label>
            <span className="mb-2 flex items-center justify-between text-sm font-medium">
              {t("themeSettings.radius")}<span className="text-xs text-muted-foreground">{radius}px</span>
            </span>
            <input
              type="range"
              min="0"
              max="20"
              step="2"
              value={radius}
              onChange={(event) => setRadius(Number(event.target.value))}
              className="w-full accent-primary"
            />
          </label>
        </div>
      </div>

      <div className="flex justify-end border-t border-border pt-4">
        <button type="button" onClick={resetCustomization} className="btn-secondary flex items-center gap-2 text-sm">
          <RotateCcw className="h-4 w-4" />
          {t("themeSettings.reset")}
        </button>
      </div>
    </div>
  );
}

export function Settings() {
  const { t } = useI18n();
  const { setSetupModalOpen } = useAppStore();
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: settings = [] } = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.settings.list() as Promise<Setting[]>,
    staleTime: 0,
    refetchOnMount: true,
    gcTime: 0,
  });
  const { data: providerCatalog = [] } = useQuery({
    queryKey: ["provider-models", "providers"],
    queryFn: api.providerModels.listProviders,
  });

  const [edits, setEdits] = useState<Record<string, string>>({});
  const [activeTab, setActiveTab] = useState<SettingsTab>("Overview");
  const [openSection, setOpenSection] = useState<{ name: string; fields: SettingField[] } | null>(null);

  const save = useMutation({
    mutationFn: ({ key, value }: { key: string; value: string }) =>
      api.settings.set(key, value),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["settings"] });
      // Force refetch immediately
      void qc.refetchQueries({ queryKey: ["settings"] });
    },
  });

  const settingsMap = new Map((settings as Setting[]).map((entry) => [entry.key, entry.value]));
  const selectedProvider = edits.DEFAULT_PROVIDER ?? settingsMap.get("DEFAULT_PROVIDER") ?? "lmstudio";
  const selectedProviderMeta = providerCatalog.find((provider) => provider.id === selectedProvider);
  const { data: selectedModels } = useQuery({
    queryKey: ["provider-models", selectedProvider],
    queryFn: () => api.providerModels.getModels(selectedProvider),
    enabled: Boolean(selectedProvider),
    retry: false,
  });
  const pluginFields: SettingField[] = providerCatalog
    .filter((provider) => provider.pluginName)
    .flatMap((provider) => [
      ...(provider.baseUrlSetting ? [{ key: provider.baseUrlSetting, label: `${provider.name} Base URL`, description: "API endpoint", type: "text" as const, section: "Provider" as const, defaultValue: provider.defaultBaseUrl ?? "" }] : []),
      ...(provider.apiKeySetting ? [{ key: provider.apiKeySetting, label: `${provider.name} API Key`, description: "API credential", type: "password" as const, section: "Provider" as const, defaultValue: "" }] : []),
      { key: provider.modelSetting, label: `${provider.name} Model`, description: "Vom Provider gemeldetes Modell", type: "text" as const, section: "Provider" as const, defaultValue: provider.defaultModel ?? "" },
    ]);
  const allFields = [...PREDEFINED_FIELDS, ...pluginFields];
  const providerMetas = [
    ...PROVIDER_META,
    ...providerCatalog.filter((provider) => provider.pluginName).map((provider) => ({
      id: provider.id, label: provider.name, emoji: provider.icon ?? "🔌",
      description: provider.description ?? `LLM-Provider aus Plugin ${provider.pluginName}`,
      color: "blue" as const,
    })),
  ];
  const predefinedKeys = new Set(allFields.map((field) => field.key));
  const customSettings = (settings as Setting[]).filter((entry) => !predefinedKeys.has(entry.key));
  const tabs: SettingsTab[] = customSettings.length > 0 ? ["Theme", "Character", ...SECTIONS, "Bots", "Voice", "Backend", "Cloud-Backup", "LLM Provider Config", "Credentials", "Chat Cleanup", "Other"] : ["Theme", "Character", ...SECTIONS, "Bots", "Voice", "Backend", "Cloud-Backup", "LLM Provider Config", "Credentials", "Chat Cleanup"];
  const settingsSearch = edits.__settingsSearch ?? "";
  const visibleSettingsNav = useMemo(() => SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => !settingsSearch || `${t(`settingsNavigation.items.${item.id}.label`)} ${t(`settingsNavigation.items.${item.id}.description`)}`.toLocaleLowerCase().includes(settingsSearch.toLocaleLowerCase())),
  })).filter((group) => group.items.length > 0), [settingsSearch]);

  const getDisplayValue = (field: SettingField): string =>
    edits[field.key] ?? settingsMap.get(field.key) ?? field.defaultValue;

  const renderField = (field: SettingField) => {
    const value = getDisplayValue(field);
    const providerOptions = providerCatalog.map((provider) => ({ label: provider.name, value: provider.id }));
    const isSelectedModel = selectedProviderMeta?.modelSetting === field.key;
    const effectiveType: SettingFieldType = isSelectedModel && (selectedModels?.models.length ?? 0) > 0 ? "select" : field.type;
    const effectiveOptions = field.key === "DEFAULT_PROVIDER" && providerOptions.length > 0
      ? providerOptions
      : isSelectedModel
        ? selectedModels?.models.map((model) => ({ label: model.name, value: model.id }))
        : field.options;

    return (
      <div key={field.key} className="space-y-1 border-b border-border pb-3 last:border-b-0 last:pb-0">
        <label className="text-sm text-foreground block">{field.label}</label>
        <p className="text-xs text-muted-foreground">{field.description}</p>
        <p className="text-xs text-muted-foreground/70 font-mono">{field.key}</p>

        <div className="flex gap-2 items-start">
          {effectiveType === "textarea" && (
            <textarea
              className="input flex-1 min-h-28"
              value={value}
              onChange={(e) =>
                setEdits((ed) => ({ ...ed, [field.key]: e.target.value }))
              }
            />
          )}

          {effectiveType === "select" && (
            <select
              className="input flex-1"
              value={value}
              onChange={(e) =>
                setEdits((ed) => ({ ...ed, [field.key]: e.target.value }))
              }
            >
              {effectiveOptions?.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          )}

          {(effectiveType === "text" || effectiveType === "password" || effectiveType === "number") && (
            <input
              className="input flex-1"
              type={effectiveType}
              value={value}
              onChange={(e) =>
                setEdits((ed) => ({ ...ed, [field.key]: e.target.value }))
              }
            />
          )}

          <button
            onClick={() => saveField(field.key, value)}
            className="btn-primary flex items-center gap-1"
            disabled={save.isPending}
          >
            <Save className="w-4 h-4" />
          </button>
        </div>
      </div>
    );
  };

  const renderSectionCard = (name: string, icon: LucideIcon, fields: SettingField[]) => {
    const Icon = icon;
    const configuredCount = fields.filter((field) => {
      const value = getDisplayValue(field);
      return value !== "" && value !== field.defaultValue;
    }).length;
    return (
      <button
        key={name}
        type="button"
        onClick={() => setOpenSection({ name, fields })}
        className="card group flex min-h-28 w-full items-center gap-4 p-4 text-left transition-colors hover:border-primary/60 hover:bg-accent/40"
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <Icon className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{name}</span>
          <span className="mt-1 block text-xs text-muted-foreground">{fields.length} Einstellungen · {configuredCount} angepasst</span>
        </span>
        <span className="text-sm font-medium text-primary opacity-80 transition-transform group-hover:translate-x-0.5">Bearbeiten →</span>
      </button>
    );
  };

  const saveField = (key: string, value: string): void => {
    save.mutate({ key, value });
  };

  const saveAll = (): void => {
    for (const field of allFields) {
      save.mutate({ key: field.key, value: getDisplayValue(field) });
    }
  };

  return (
    <div className="flex min-h-full flex-col gap-4 p-3 sm:p-6 lg:flex-row">
      <aside className="w-full shrink-0 space-y-3 lg:w-64">
        <div>
          <h1 className="text-2xl font-bold">{t("settingsPage.title")}</h1>
          <p className="mt-1 text-sm text-muted-foreground">Alles rund um deinen DucKI-Arbeitsbereich.</p>
        </div>
        <label className="relative block">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input className="input w-full pl-9" value={settingsSearch} onChange={(event) => setEdits((current) => ({ ...current, __settingsSearch: event.target.value }))} placeholder="Einstellungen durchsuchen …" aria-label="Einstellungen durchsuchen" />
        </label>
        <nav className="card space-y-4 p-2 lg:sticky lg:top-4" aria-label="Settings-Navigation">
          {visibleSettingsNav.map((group) => (
            <div key={group.id}>
              <p className="px-2 pb-1 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t(`settingsNavigation.groups.${group.id}`)}</p>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const active = item.route ? location.pathname === item.route || location.pathname.startsWith(`${item.route}/`) : activeTab === item.tab;
                  const Icon = item.icon;
                  const label = t(`settingsNavigation.items.${item.id}.label`);
                  const description = t(`settingsNavigation.items.${item.id}.description`);
                  return <button key={item.id} type="button" onClick={() => item.route ? navigate(item.route) : setActiveTab(item.tab!)} className={cn("flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors", active ? "bg-primary text-primary-foreground" : "hover:bg-accent")}>
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="min-w-0"><span className="block truncate text-sm font-medium">{label}</span><span className={cn("block truncate text-xs", active ? "text-primary-foreground/75" : "text-muted-foreground")}>{description}</span></span>
                  </button>;
                })}
              </div>
            </div>
          ))}
        </nav>
      </aside>

      <main className="min-w-0 flex-1 space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        <div className="flex items-center gap-2">
          <button onClick={() => setSetupModalOpen(true)} className="btn-secondary flex items-center gap-2">
            <Sparkles className="w-4 h-4" />
            {t("setupWizard.openButton")}
          </button>
          <button onClick={saveAll} className="btn-primary flex items-center gap-2" disabled={save.isPending}>
            <Save className="w-4 h-4" />
            {t("settingsPage.saveAll")}
          </button>
        </div>
      </div>

      {activeTab === "Overview" && (
        <div className="space-y-4">
          <div>
            <h2 className="text-xl font-semibold">Willkommen in den Einstellungen</h2>
            <p className="mt-1 text-sm text-muted-foreground">Hier siehst du den wichtigsten Status deines Arbeitsbereichs und gelangst direkt zu den häufigsten Konfigurationen.</p>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {[
              { label: "Aktiver Provider", value: settingsMap.get("DEFAULT_PROVIDER") ?? "Nicht eingerichtet", tab: "Provider" as SettingsTab },
              { label: "Backend", value: "Verbindung verwalten", tab: "Backend" as SettingsTab },
              { label: "Unterwegs nutzen", value: "Sprachmodus vom Handy über Tailscale", tab: "Backend" as SettingsTab },
              { label: "Agent", value: "Verhalten und Limits", tab: "Agent" as SettingsTab },
              { label: "Sprache", value: "STT & TTS konfigurieren", tab: "Voice" as SettingsTab },
              { label: "Daten & Speicher", value: "Datenbank und Backups", tab: "Database" as SettingsTab },
              { label: "Oberfläche", value: "Theme und Animationen", tab: "Theme" as SettingsTab },
            ].map((card) => (
              <button key={card.label} type="button" onClick={() => setActiveTab(card.tab)} className="card space-y-2 p-4 text-left transition-colors hover:border-primary/60 hover:bg-accent/40">
                <p className="text-sm font-semibold">{card.label}</p>
                <p className="text-sm text-muted-foreground">{card.value}</p>
                <span className="text-xs font-medium text-primary">Öffnen →</span>
              </button>
            ))}
          </div>
          <DesktopUpdateCard />
        </div>
      )}

      {activeTab === "Theme" && (
        <div className="card space-y-3">
          <h2 className="text-lg font-semibold">{t("themeSettings.tabLabel")}</h2>
          <ThemeSettingsTab />
        </div>
      )}

      {activeTab === "Character" && (
        <div className="card space-y-3">
          <h2 className="text-lg font-semibold">🎨 Character & Animation</h2>
          <AnimationSettings />
        </div>
      )}

      {activeTab === "Pets" && (
        <div className="space-y-3">
          <div>
            <h2 className="text-xl font-semibold">Desk Pet</h2>
            <p className="mt-1 text-sm text-muted-foreground">Wähle deinen kleinen Begleiter und passe sein Verhalten, seine Größe und seine Reaktionen an.</p>
          </div>
          <div className="card">
            <PetSettingsPanel />
          </div>
          <div className="card">
            <AnimationSettings />
          </div>
        </div>
      )}

      {activeTab === "LLM Provider Config" && <ProviderConfigSettings />}

      {activeTab === "Backend" && (
        <div className="card space-y-3">
          <h2 className="text-lg font-semibold">Backend-Verbindung</h2>
          <BackendSettings />
        </div>
      )}

      {activeTab === "Backend" && <RemoteAccessSettings />}

      {activeTab === "Backend" && <ComponentsSettings />}

      {activeTab === "Database" && <DatabaseSettings />}

      {activeTab === "Cloud-Backup" && <CloudBackupSettings />}

      {activeTab === "Voice" && (
        <div className="card space-y-3">
          <h2 className="text-lg font-semibold">🎙️ Sprache (STT/TTS)</h2>
          <VoiceSettings />
        </div>
      )}

      {activeTab === "Agent" && (
        <div className="space-y-6">
          {/* Normal Agent Settings - from SUBSECTIONS */}
          <div className="space-y-4">
            {(SUBSECTIONS["Agent"] ?? []).map((group) => {
              const groupKeys = new Set(group.keys);
              const fields = PREDEFINED_FIELDS.filter((f) => f.section === "Agent" && groupKeys.has(f.key));
              if (fields.length === 0) return null;
              const Icon = group.icon;

              return (
                  renderSectionCard(group.name, Icon, fields)
              );
            })}
          </div>

          {/* Coding Agent Settings */}
          <div className="border-t border-border pt-6">
            <CodingAgentSettings settingsMap={settingsMap} />
          </div>
        </div>
      )}

      {activeTab === "Bots" && (
        <div className="space-y-6">
          <div className="card space-y-3">
            <BotsSettings settingsMap={settingsMap} />
          </div>
          <div className="card space-y-3">
            <BackgroundReviewSettings settingsMap={settingsMap} />
          </div>
        </div>
      )}

      {activeTab === "Credentials" && <SecretsSettings />}

      {activeTab === "Chat Cleanup" && (
        <div className="card space-y-3">
          <ChatCleanupSettings />
        </div>
      )}

      {activeTab === "Provider" && (
        <div className="space-y-4">
          <div className="card space-y-3 border-2 border-primary/40">
            <div className="flex items-center gap-2">
              <Cpu className="w-5 h-5 text-primary" />
              <h2 className="text-lg font-semibold">Aktiver Provider</h2>
            </div>
            {renderField(allFields.find((f) => f.key === "DEFAULT_PROVIDER") as SettingField)}
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {providerMetas.map((provider) => {
              const activeProviderValue = getDisplayValue(allFields.find((f) => f.key === "DEFAULT_PROVIDER") as SettingField);
              const isProviderActive = activeProviderValue === provider.id;
              const catalogEntry = providerCatalog.find((entry) => entry.id === provider.id);
              const providerFields = allFields.filter((field) =>
                PROVIDER_FIELD_MAP[field.key] === provider.id
                || catalogEntry?.modelSetting === field.key
                || catalogEntry?.baseUrlSetting === field.key
                || catalogEntry?.apiKeySetting === field.key
              );

              return (
                <div
                  key={provider.id}
                  className={cn(
                    "card border-2 space-y-3",
                    isProviderActive ? PROVIDER_BORDER_CLASS[provider.color] : "border-border"
                  )}
                >
                  <div className="flex items-start gap-3">
                    <div className="text-3xl leading-none">{provider.emoji}</div>
                    <div className="flex-1">
                      <div className="flex items-center gap-2">
                        <h3 className="font-semibold">{provider.label}</h3>
                        {isProviderActive && (
                          <span className="text-xs px-2 py-0.5 rounded-full bg-primary text-primary-foreground">
                            Aktiv
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">{provider.description}</p>
                    </div>
                  </div>
                  <div className="space-y-3 pt-2 border-t border-border">
                    {providerFields.map((field) => renderField(field))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {activeTab !== "Other" && activeTab !== "Theme" && activeTab !== "Overview" && activeTab !== "Pets" && activeTab !== "Chat Cleanup" && activeTab !== "Provider" && activeTab !== "Database" && activeTab !== "Backend" && activeTab !== "Cloud-Backup" && activeTab !== "Voice" && activeTab !== "Agent" && activeTab !== "Bots" && (
        <div className="space-y-4">
          {activeTab === "Speech" && <ChatterboxControls />}
          {activeTab === "Speech" && <QwenTtsControls />}
          {activeTab === "Speech" && <TtsVoiceLibrary />}
          {activeTab === "Speech" && <AiStorageCard />}
          {(SUBSECTIONS[activeTab] ?? []).map((group) => {
            const groupKeys = new Set(group.keys);
            const fields = PREDEFINED_FIELDS.filter((f) => f.section === activeTab && groupKeys.has(f.key));
            if (fields.length === 0) return null;
            const Icon = group.icon;

              return renderSectionCard(group.name, Icon, fields);
          })}

          {(() => {
            const grouped = new Set((SUBSECTIONS[activeTab] ?? []).flatMap((g) => g.keys));
            const rest = PREDEFINED_FIELDS.filter((f) => f.section === activeTab && !grouped.has(f.key));
            if (rest.length === 0) return null;
            return (
              <div className="card space-y-3">
                <h3 className="font-semibold">{activeTab}</h3>
                <div className="space-y-3">{rest.map((field) => renderField(field))}</div>
              </div>
            );
          })()}
        </div>
      )}

      {activeTab === "Other" && customSettings.length > 0 && (
        <div className="card space-y-3">
          <h2 className="text-lg font-semibold">{t("settingsPage.otherSettings")}</h2>
          {customSettings.map((setting) => (
            <div key={setting.key} className="space-y-1 border-b border-border pb-3 last:border-b-0 last:pb-0">
              <p className="text-xs text-muted-foreground/70 font-mono">{setting.key}</p>
              <div className="flex gap-2">
                <input
                  className="input flex-1"
                  value={edits[setting.key] ?? setting.value}
                  onChange={(e) => setEdits((ed) => ({ ...ed, [setting.key]: e.target.value }))}
                />
                <button
                  onClick={() => saveField(setting.key, edits[setting.key] ?? setting.value)}
                  className="btn-primary flex items-center gap-1"
                  disabled={save.isPending}
                >
                  <Save className="w-4 h-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {openSection && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpenSection(null); }}>
          <section className="flex max-h-[min(90vh,48rem)] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="settings-detail-title">
            <header className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
              <div>
                <h2 id="settings-detail-title" className="text-lg font-semibold">{openSection.name}</h2>
                <p className="mt-1 text-sm text-muted-foreground">Passe die zugehörigen Einstellungen an. Änderungen können einzeln gespeichert werden.</p>
              </div>
              <button type="button" onClick={() => setOpenSection(null)} className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground" aria-label="Details schließen">
                <X className="h-5 w-5" />
              </button>
            </header>
            <div className="space-y-4 overflow-y-auto p-5">
              {openSection.fields.map((field) => renderField(field))}
            </div>
            <footer className="flex justify-end border-t border-border px-5 py-3">
              <button type="button" onClick={() => setOpenSection(null)} className="btn-secondary">Schließen</button>
            </footer>
          </section>
        </div>
      )}

      {(settings as Setting[]).length === 0 && (
        <div className="text-center text-muted-foreground py-8">
          <SettingsIcon className="w-10 h-10 mx-auto mb-3 text-muted-foreground/60" />
          <p>{t("settingsPage.defaultsHint")}</p>
        </div>
      )}
      </main>
    </div>
  );
}
