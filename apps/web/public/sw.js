// Minimal service worker: makes DucKI installable as an app on the phone's home screen.
// It deliberately caches nothing - the agent lives on the PC, so there is no useful offline
// mode, and a cache would only risk serving a stale UI after a desktop update.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => { /* network only */ });
