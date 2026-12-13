/**
 * Admin route: re-purge one dataset's cached public gate answer (ADR 0173).
 *
 * POST /admin/datasets/:id/purge-gate purges the data plane's public gate key for one dataset through
 * `purgePublicGate`, the helper every write away from public uses, and answers with its outcome. It is
 * the way out after an unpublish, a withdrawal or a deletion reported `gate_purge_error`
 * (`nemar admin dataset doctor purge-gate <id>`).
 *
 * Any valid id is accepted, whatever its row says: purging a public dataset's key only costs its next
 * request a D1 read, and a deleted dataset has no row left to say anything.
 *
 * Status: 200 when Cloudflare accepted the purge or there was nothing that could hold the key; 502
 * when it failed, with `error`. The 502 carries the reason `gate-purge-failed`, so the entry point
 * records it once in `nemar_api_errors` and the helper does not record it again.
 */

import { auditLogStatement } from "../../db/audit-log";
import { withErrorReason } from "../../middleware/server-errors";
import { isValidDatasetId } from "../../services/datasetId";
import {
  type GatePurgeOutcome,
  deferFromContext,
  publicGateKey,
  purgePublicGate,
} from "../../services/public-gate";
import type { AdminRouter } from "./shared";

/** What the route answers: the key it purged (null without `DATA_HOSTNAME`) and the helper's outcome. */
export interface PurgeGateResult {
  dataset_id: string;
  key: string | null;
  gate_purge: GatePurgeOutcome;
}

export function registerPurgeGateRoutes(admin: AdminRouter): void {
  admin.post("/datasets/:id/purge-gate", async (c) => {
    const datasetId = c.req.param("id");
    if (!isValidDatasetId(datasetId)) {
      return c.json({ error: `Invalid dataset id: ${datasetId}` }, 400);
    }
    const gate_purge = await purgePublicGate(c.env, datasetId, "operator", {
      record: false,
      defer: deferFromContext(c),
    });
    const result: PurgeGateResult = {
      dataset_id: datasetId,
      key: publicGateKey(c.env, datasetId),
      gate_purge,
    };
    try {
      await auditLogStatement(c.env.DB, {
        userId: c.get("user").id,
        action: "dataset_gate_purged",
        resourceType: "dataset",
        resourceId: datasetId,
        details: JSON.stringify({ status: gate_purge.status }),
      }).run();
    } catch (err) {
      console.error(`Audit log write failed for dataset_gate_purged on ${datasetId}:`, err);
    }
    if (gate_purge.status === "failed") {
      return withErrorReason(
        c.json({ ...result, error: `Gate purge failed: ${gate_purge.error}` }, 502),
        "gate-purge-failed",
      );
    }
    return c.json(result, 200);
  });
}
