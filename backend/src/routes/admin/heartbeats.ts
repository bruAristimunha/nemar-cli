import type {
  CredentialState,
  CredentialStateRow,
  JobHeartbeatRow,
  ScheduledTickRunRow,
} from "../../services/heartbeat";
import { evaluateJob } from "../../services/heartbeat-check";
import { HEARTBEAT_REGISTRY } from "../../services/heartbeat-registry";
import type { AdminRouter } from "./shared";

/** The private ledger from the ADR "Every scheduled job reports to one heartbeat ledger". */
export function registerHeartbeatAdminRoutes(router: AdminRouter): void {
  router.get("/heartbeats", async (c) => {
    c.header("Cache-Control", "no-store");
    const now = new Date();
    const db = c.env.DB;
    const [{ results: rows }, { results: ticks }, { results: credentials }] = await Promise.all([
      db.prepare("SELECT * FROM job_heartbeats").all<JobHeartbeatRow>(),
      db
        .prepare("SELECT * FROM scheduled_tick_runs ORDER BY started_at DESC, id DESC LIMIT 48")
        .all<ScheduledTickRunRow>(),
      db
        .prepare(
          "SELECT label, source, state, expires_at, checked_at FROM credential_states ORDER BY label",
        )
        .all<CredentialStateRow>(),
    ]);
    const byId = new Map(rows.map((row) => [row.job_id, row]));
    const jobs = HEARTBEAT_REGISTRY.map((entry) => {
      const row = byId.get(entry.id) ?? null;
      return { ...entry, row, status: evaluateJob(entry, row, now, { clock: "pull" }) };
    });
    const credential_counts: Record<CredentialState, number> = {
      ok: 0,
      expiring: 0,
      expired: 0,
      rejected: 0,
      no_expiry: 0,
    };
    for (const { state } of credentials) credential_counts[state]++;
    return c.json({ generated_at: now.toISOString(), jobs, ticks, credentials, credential_counts });
  });
}
