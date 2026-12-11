import { promises as fs } from "node:fs";

// Telemetry (PRD PRI-1/2): opt-in (default OFF), aggregate counts only,
// documented event list, never paths/usernames/PII. Local counter file when
// no endpoint configured.

export const TELEMETRY_EVENTS = [
  "app-start",
  "organize-run",
  "organize-ok",
  "organize-failed",
  "undo-run",
  "undo-ok",
  "undo-failed",
  "rule-added",
  "auto-started",
] as const;

export type TelemetryEvent = (typeof TELEMETRY_EVENTS)[number];

export class Telemetry {
  private counts = new Map<string, number>();

  constructor(
    private deps: { isEnabled: () => boolean; logFile?: string; endpoint?: string }
  ) {}

  /** Record one event. Never throws; never sends PII (sanitized below). */
  async record(event: TelemetryEvent, count = 1): Promise<void> {
    if (!TELEMETRY_EVENTS.includes(event)) return; // allowlist
    if (!this.deps.isEnabled()) return; // off by default — nothing leaves the machine, nothing is stored
    this.counts.set(event, (this.counts.get(event) ?? 0) + count);
    try {
      if (this.deps.endpoint) {
        // fire-and-forget; failures are silently ignored (analytics must never break the app)
        void fetch(this.deps.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ event, count, ts: Date.now() }),
        }).catch(() => {});
      } else if (this.deps.logFile) {
        await fs.appendFile(this.deps.logFile, `${Date.now()} ${event} ${count}\n`, "utf8");
      }
    } catch { /* never propagate */ }
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counts);
  }
}
