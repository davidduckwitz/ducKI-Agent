import { Outlet, useLocation } from "react-router-dom";
import { useEffect, useRef, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  LayoutDashboard,
  MessageSquare,
  FolderOpen,
  CheckSquare,
  Share2,
  Brain,
  Settings,
  GitBranch,
  CalendarClock,
  Code2,
  Wallet,
  Bot,
  Users,
  AudioLines,
} from "lucide-react";
import { useAppStore } from "../../lib/store";
import { useI18n } from "../../lib/i18n";
import { useSettings, readFlag } from "../../lib/useSettings";
import { usePlugins, frontendPlugins } from "../../lib/usePlugins";
import { useSettingsChangeListener } from "../../lib/useServerQuery";
import { SetupWizardModal } from "../setup/SetupWizardModal";
import { PetLayer } from "../pet/PetLayer";
import { PluginOverlays } from "../plugins/PluginOverlays";
import { PluginWidgets } from "../plugins/PluginWidgets";
import { Sidebar } from "./Sidebar";
import { MobileTopBar } from "./MobileTopBar";
import { AppToolSidebar } from "./AppToolSidebar";
import { UpdateStatusBar } from "./UpdateStatusBar";
import { DesktopUpdateBanner } from "./DesktopUpdateBanner";
import { useUiStore } from "../../lib/uiStore";
import { FilePreviewModal } from "../chat/FilePreviewModal";
import type { NavGroup } from "./MoreNavSection";

/** Stable emoji-as-icon components keyed by emoji, so plugin nav items match the NavItem shape. */
const emojiIconCache = new Map<string, ComponentType<{ className?: string }>>();
function emojiIcon(emoji: string): ComponentType<{ className?: string }> {
  let Cached = emojiIconCache.get(emoji);
  if (!Cached) {
    Cached = ({ className }: { className?: string }) => (
      <span className={className} style={{ display: "inline-flex", alignItems: "center", justifyContent: "center" }}>{emoji}</span>
    );
    emojiIconCache.set(emoji, Cached);
  }
  return Cached;
}

export function Layout() {
  const { t } = useI18n();
  const {
    initSocket,
    disconnectSocket,
    connected,
    agentStatus,
    globalRunningAgents,
    setupModalOpen,
    setSetupModalOpen,
    runningTools,
    gatewayStatus,
    agentMetrics,
  } = useAppStore();
  const firstRunCheckDone = useRef(false);
  const location = useLocation();
  const setMobileNavOpen = useUiStore((s) => s.setMobileNavOpen);

  // Invalidate the shared settings cache when the server announces a change.
  useSettingsChangeListener();

  // A route change means the drawer did its job - leaving it open would hide the page.
  useEffect(() => setMobileNavOpen(false), [location.pathname, setMobileNavOpen]);

  // Agent metrics arrive via socket push (agent:metrics). This used to be a 1.5s poll
  // of /agents/live on every single page - 40 requests a minute on its own.
  const runningCount = globalRunningAgents;
  const gatewayActive = Boolean((gatewayStatus as { discord?: { active?: boolean } } | undefined)?.discord?.active);
  const bitcoinPuzzles = Number(
    (agentMetrics as { bitcoinPuzzles?: number } | undefined)?.bitcoinPuzzles ?? 0
  );

  const settingsQuery = useSettings();
  const codingEnabled = readFlag(settingsQuery.data, "CODING_ENABLED");
  const audioEnabled = readFlag(settingsQuery.data, "AUDIO_ENABLED", true);
  const pluginsQuery = usePlugins();

  useEffect(() => {
    if (firstRunCheckDone.current) return;
    if (!settingsQuery.data) return;
    if (!readFlag(settingsQuery.data, "SETUP_COMPLETED")) setSetupModalOpen(true);
    firstRunCheckDone.current = true;
  }, [setSetupModalOpen, settingsQuery.data]);

  // The desktop shell's tray/menu "Setup-Assistent" entry.
  useEffect(() => {
    const open = () => setSetupModalOpen(true);
    window.addEventListener("ducki:open-setup", open);
    return () => window.removeEventListener("ducki:open-setup", open);
  }, [setSetupModalOpen]);

  useEffect(() => {
    initSocket();
    return () => disconnectSocket();
  }, []);

  const navGroups: NavGroup[] = [
    {
      title: t("nav.groups.overview"),
      items: [
        { to: "/dashboard", icon: LayoutDashboard, label: t("nav.dashboard") },
        { to: "/chat", icon: MessageSquare, label: t("nav.chat") },
        { to: "/bots", icon: Bot, label: t("nav.bots") },
        { to: "/bot-chats", icon: Users, label: t("nav.botChats") },
        ...(codingEnabled ? [{ to: "/coding", icon: Code2, label: "Agent Control" }] : []),
        ...(audioEnabled ? [{ to: "/audio", icon: AudioLines, label: "Audio" }] : []),
      ],
    },
    {
      title: t("nav.groups.workspace"),
      items: [
        { to: "/projects", icon: FolderOpen, label: t("nav.projects") },
        { to: "/tasks", icon: CheckSquare, label: t("nav.tasks") },
        { to: "/workflow", icon: GitBranch, label: t("nav.workflow") },
      ],
    },
    {
      title: t("nav.groups.shared"),
      items: [{ to: "/shared", icon: Share2, label: t("nav.shared") }],
    },
    {
      title: t("nav.groups.automation"),
      items: [
        { to: "/cronjobs", icon: CalendarClock, label: t("nav.cronjobs") },
      ],
    },
    {
      title: t("nav.groups.knowledge"),
      items: [{ to: "/memory", icon: Brain, label: t("nav.memory") }],
    },
    {
      title: t("nav.groups.system"),
      items: [
        { to: "/crypto", icon: Wallet, label: "Crypto Payment" },
        { to: "/settings", icon: Settings, label: t("nav.settings") },
      ],
    },
  ];

  // Enabled plugins with a frontend page get a sidebar link under their category, opening the
  // page in the content area (route /plugin/:name). Category falls back to "system".
  const categoryTitle: Record<string, string> = {
    overview: t("nav.groups.overview"),
    workspace: t("nav.groups.workspace"),
    automation: t("nav.groups.automation"),
    knowledge: t("nav.groups.knowledge"),
    system: t("nav.groups.system"),
  };
  for (const plugin of frontendPlugins(pluginsQuery.data)) {
    const title = categoryTitle[plugin.category ?? "system"] ?? t("nav.groups.system");
    const item = { to: `/plugin/${plugin.name}`, icon: emojiIcon(plugin.icon ?? "🧩"), label: plugin.name };
    const group = navGroups.find((g) => g.title === title);
    if (group) group.items.push(item);
    else navGroups.push({ title, items: [item] });
  }

  const busy = runningCount > 0 || runningTools.size > 0;

  return (
    // 100dvh instead of 100vh: mobile browser chrome otherwise pushes the composer off-screen.
    <div className="flex h-[100dvh] overflow-hidden pb-[env(safe-area-inset-bottom)] bg-background text-foreground">
      <Sidebar
        navGroups={navGroups}
        codingEnabled={codingEnabled}
        audioEnabled={audioEnabled}
        runningCount={runningCount}
        runningTools={runningTools}
        gatewayActive={gatewayActive}
        bitcoinPuzzles={bitcoinPuzzles}
        connected={connected}
        agentStatus={agentStatus}
      />

      {/* min-w-0 keeps wide children (editor, tables) from stretching the shell. */}
      <div className="flex min-w-0 flex-1 flex-col">
        <MobileTopBar navGroups={navGroups} connected={connected} busy={busy} />
        <PluginWidgets placement="topbar" className="border-b border-border bg-card/95" />
        <main className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
          <Outlet />
        </main>
        <PluginWidgets placement="footer" className="border-t border-border bg-card/95" />
        <DesktopUpdateBanner busy={busy} />
        <UpdateStatusBar />
      </div>

      <AppToolSidebar />
      <FilePreviewModal />

      <SetupWizardModal
        open={setupModalOpen}
        onClose={() => setSetupModalOpen(false)}
        settings={(settingsQuery.data ?? []) as Array<{ key: string; value: string }>}
      />

      {/* Free-roaming desk pet on top of the whole window (opt-out in settings). */}
      <PetLayer />

      {/* Plugin-contributed full-window overlays (companions, ambient effects, HUDs). */}
      <PluginOverlays />
    </div>
  );
}
