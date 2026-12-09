import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, CheckCircle, Copy, ExternalLink, Loader2, Smartphone } from "lucide-react";
import { api, type RemoteAccessStatus } from "../../lib/api";
import { openExternalUrl } from "../../lib/desktop";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Button } from "../ui/button";

const HTTPS_PORTS = [443, 8443, 10000] as const;
const QUERY_KEY = ["remote-access"];

function Step({ ok, label, detail }: { ok: boolean; label: string; detail?: string }) {
  return (
    <li className="flex items-start gap-2 text-sm">
      {ok
        ? <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-green-500" />
        : <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />}
      <span>
        {label}
        {detail && <span className="text-muted-foreground"> – {detail}</span>}
      </span>
    </li>
  );
}

function QrCode({ url }: { url: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    import("qrcode")
      .then((QRCode) => QRCode.toDataURL(url, { margin: 1, width: 220 }))
      .then((data) => { if (!cancelled) setSrc(data); })
      .catch(() => { if (!cancelled) setSrc(null); });
    return () => { cancelled = true; };
  }, [url]);
  return src
    ? <img src={src} alt="QR-Code zum Öffnen auf dem Handy" className="h-[220px] w-[220px] rounded-md bg-white p-1" />
    : null;
}

/**
 * Settings -> Backend: lets a phone use this agent (voice mode with the PC's STT/TTS) through
 * `tailscale serve` - HTTPS inside the user's own tailnet, nothing exposed publicly.
 */
export function RemoteAccessSettings() {
  const qc = useQueryClient();
  const [httpsPort, setHttpsPort] = useState<number | null>(null);
  const [copied, setCopied] = useState(false);

  const status = useQuery({ queryKey: QUERY_KEY, queryFn: () => api.remoteAccess.status(), refetchInterval: 15_000 });
  const apply = (next: RemoteAccessStatus) => qc.setQueryData(QUERY_KEY, next);
  const enable = useMutation({
    mutationFn: (replace: boolean) => api.remoteAccess.enable({ httpsPort: httpsPort ?? status.data?.httpsPort, replace }),
    onSuccess: apply,
  });
  const disable = useMutation({ mutationFn: () => api.remoteAccess.disable(), onSuccess: apply });

  const data = status.data;
  const busy = enable.isPending || disable.isPending;
  const port = httpsPort ?? data?.httpsPort ?? 443;
  const requestError = (enable.error ?? disable.error ?? status.error) as Error | null;

  const copy = async (url: string) => {
    await navigator.clipboard.writeText(url).catch(() => undefined);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-lg">
          <Smartphone className="h-5 w-5" /> Fernzugriff vom Handy
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Nutze DucKI unterwegs im Sprachmodus – Spracheingabe und Sprachausgabe laufen weiter auf diesem PC.
          Die Verbindung geht verschlüsselt über dein eigenes Tailscale-Netz; öffentlich erreichbar ist nichts.
        </p>

        {status.isLoading && <p className="flex items-center gap-2 text-sm"><Loader2 className="h-4 w-4 animate-spin" /> Prüfe Tailscale …</p>}

        {data && (
          <>
            <ul className="space-y-1.5">
              <Step
                ok={data.tailscale.installed}
                label="Tailscale installiert"
                detail={data.tailscale.installed ? data.tailscale.version : "auf diesem PC und dem Handy installieren"}
              />
              <Step
                ok={data.tailscale.running}
                label="Mit Tailscale verbunden"
                detail={data.tailscale.running ? data.tailscale.dnsName : `Tailscale-App öffnen und anmelden (Status: ${data.tailscale.backendState ?? "aus"})`}
              />
              <Step ok={data.webUi} label="Weboberfläche verfügbar" detail={data.webUi ? undefined : "in dieser Installation nicht enthalten"} />
              <Step ok={data.active} label="Freigabe aktiv" detail={data.active ? `HTTPS-Port ${data.httpsPort}` : undefined} />
            </ul>

            {!data.tailscale.installed && (
              <Button variant="outline" size="sm" onClick={() => void openExternalUrl("https://tailscale.com/download")}>
                <ExternalLink className="mr-1 h-4 w-4" /> Tailscale herunterladen
              </Button>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <label className="text-sm text-muted-foreground" htmlFor="remote-access-port">HTTPS-Port</label>
              <select
                id="remote-access-port"
                className="rounded-md border border-input bg-background px-2 py-1 text-sm"
                value={port}
                disabled={busy || data.active}
                onChange={(event) => setHttpsPort(Number(event.target.value))}
              >
                {HTTPS_PORTS.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              {data.active || data.enabled ? (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => disable.mutate()}>
                  {disable.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Deaktivieren
                </Button>
              ) : null}
              {!data.active && (
                <Button size="sm" disabled={busy || !data.tailscale.running || !data.webUi} onClick={() => enable.mutate(false)}>
                  {enable.isPending && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Aktivieren
                </Button>
              )}
            </div>

            {data.conflict && !data.active && (
              <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                <p>Port {data.httpsPort} leitet in Tailscale bereits auf <code>{data.conflict}</code> weiter.</p>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => enable.mutate(true)}>Durch DucKI ersetzen</Button>
              </div>
            )}

            {data.enableUrl && (
              <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                <p>In deinem Tailnet sind HTTPS-Zertifikate / Serve noch nicht freigeschaltet. Einmal bestätigen, dann erneut „Aktivieren“.</p>
                <Button size="sm" variant="outline" onClick={() => void openExternalUrl(data.enableUrl!)}>
                  <ExternalLink className="mr-1 h-4 w-4" /> Im Tailnet freischalten
                </Button>
              </div>
            )}

            {(data.error || requestError) && !data.enableUrl && (
              <p className="text-sm text-red-500">{data.error ?? requestError?.message}</p>
            )}

            {data.active && data.url && (
              <div className="flex flex-col gap-4 rounded-md border border-border p-3 sm:flex-row sm:items-start">
                <QrCode url={data.url} />
                <div className="min-w-0 space-y-2 text-sm">
                  <p className="font-medium">Auf dem Handy öffnen:</p>
                  <div className="flex items-center gap-2">
                    <code className="break-all rounded bg-muted px-2 py-1">{data.url}</code>
                    <Button size="sm" variant="ghost" onClick={() => void copy(data.url!)} aria-label="Link kopieren">
                      <Copy className="h-4 w-4" />
                    </Button>
                    {copied && <span className="text-xs text-muted-foreground">kopiert</span>}
                  </div>
                  <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
                    <li>Tailscale-App auf dem Handy installieren und mit demselben Konto anmelden.</li>
                    <li>QR-Code scannen oder den Link öffnen – der Sprachmodus startet direkt.</li>
                    <li>„Zum Startbildschirm hinzufügen“ wählen: DucKI startet dann wie eine App im Vollbild.</li>
                    <li>Mikrofon beim ersten Antippen erlauben. Der PC muss eingeschaltet sein.</li>
                  </ol>
                </div>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
