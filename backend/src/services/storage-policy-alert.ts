/**
 * Admin alerts about the shared S3 bucket policy (#2497, ADR 0145).
 *
 * Seven conditions, each logged with a stable tag every time and mailed to
 * the admins at most once a day:
 *
 *  - `near_cap`: a policy write left it above 80% of AWS's 20,480-byte cap,
 *    escalated under its own stamp above 95%, so each level mails once a day;
 *  - `full`: a dataset creation was refused because one more carve-out would
 *    not fit;
 *  - `publication_full`: a publication approval was refused because making the
 *    dataset public would exceed the cap (#3187);
 *  - `rollback_incomplete`: a creation whose carve-out failed could not be
 *    rolled back completely (keyed per dataset, so each leftover is mailed);
 *  - `derivatives_closed`: a write put the closed derivative entry in place
 *    of the exact ones, because they did not fit beside the dataset
 *    carve-outs (ADR 0145, amendment of 2026-12-10);
 *  - `derivatives_full`: a rewrite of the derivative carve-outs alone (after a
 *    license-tier change, or the administrator's) was refused because even
 *    the closed entry does not fit beside the dataset carve-outs;
 *  - `derivatives_rewrite_failed`: the rewrite after a license-tier change
 *    failed for another reason (S3, D1, a lost update), naming the first
 *    dataset of the day, one daily stamp.
 *
 * Each condition has its own daily key, so one never silences another.
 *
 * The once-a-day stamp is an `audit_log` row (action `storage_policy_alert`,
 * `resource_id` the condition key), claimed by one conditional INSERT before
 * anything is sent, so concurrent requests do not both mail; a claim that
 * reached nobody (no recipients, or every send failed) is released so the
 * next occurrence tries again. Recipients come
 * from `getAdminEmailsForCategory`, which is production-only, under the
 * `storage_alerts` category. A failure here never fails the caller.
 */

import type { Bindings } from "../types/bindings.js";
import {
  BucketPolicyFullError,
  MAX_BUCKET_POLICY_BYTES,
  POLICY_FULL_TAG,
  type PolicyWriteContext,
  isPolicyNearCap,
} from "./bucket-policy.js";
import {
  type AdminAlertCategory,
  getAdminEmailsForCategory,
  isAdminNotificationAllowed,
  resolveEmailConfig,
  sendStoragePolicyAlertEmail,
} from "./email.js";

export const STORAGE_POLICY_ALERT_ACTION = "storage_policy_alert";

/** The admin category the alert is mailed under. */
export const STORAGE_POLICY_ALERT_CATEGORY: AdminAlertCategory = "storage_alerts";

/** Fraction of the cap above which `near_cap` escalates to its own stamp. */
export const POLICY_ESCALATE_FRACTION = 0.95;

function isEscalated(bytes: number, capBytes: number): boolean {
  return bytes > capBytes * POLICY_ESCALATE_FRACTION;
}

export type StoragePolicyAlert =
  | { condition: "near_cap"; bytes: number; capBytes: number }
  | { condition: "full"; bytes: number; capBytes: number }
  | { condition: "publication_full"; bytes: number; capBytes: number }
  | { condition: "rollback_incomplete"; datasetId: string; leftovers: string[] }
  | { condition: "derivatives_closed"; bytes: number; exactBytes: number; capBytes: number }
  | { condition: "derivatives_full"; bytes: number; capBytes: number }
  | { condition: "derivatives_rewrite_failed"; datasetId: string; reason: string };

function alertKey(alert: StoragePolicyAlert): string {
  if (alert.condition === "rollback_incomplete") return `rollback_incomplete:${alert.datasetId}`;
  if (alert.condition === "near_cap" && isEscalated(alert.bytes, alert.capBytes)) {
    return "near_cap_95";
  }
  return alert.condition;
}

function describe(alert: StoragePolicyAlert): {
  subject: string;
  headline: string;
  lines: string[];
} {
  switch (alert.condition) {
    case "near_cap":
      return {
        subject: isEscalated(alert.bytes, alert.capBytes)
          ? "[NEMAR] ALERT: bucket policy above 95% of its size cap"
          : "[NEMAR] Bucket policy above 80% of its size cap",
        headline: "The S3 bucket policy is nearly full",
        lines: [
          `The policy is ${alert.bytes} of ${alert.capBytes} bytes (${Math.round((alert.bytes / alert.capBytes) * 100)}%).`,
          "At the cap, every new dataset is refused with 503 until space is freed.",
        ],
      };
    case "full":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, dataset creation refused",
        headline: "Dataset creation is refused: the S3 bucket policy is full",
        lines: [
          `One more private carve-out would make the policy ${alert.bytes} of ${alert.capBytes} bytes.`,
          "No dataset was created; creations keep being refused until space is freed.",
        ],
      };
    case "publication_full":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, publication refused",
        headline: "Publication is refused: the S3 bucket policy is full",
        lines: [
          `Making this dataset public would make the policy ${alert.bytes} of ${alert.capBytes} bytes.`,
          "Nothing was written and the approval did not start; free space in the bucket policy before resuming publication.",
        ],
      };
    case "derivatives_closed":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, every derivative folder closed",
        headline: "Every derivative folder is private: the exact derivative carve-outs do not fit",
        lines: [
          `With an entry per NoDerivatives or unknown-license dataset the policy would be ${alert.exactBytes} of ${alert.capBytes} bytes, so one closed entry keeps every nemar-derivatives folder private (${alert.bytes} bytes written).`,
          "No derivative is public until a policy write fits the exact entries again; free space in the bucket policy.",
        ],
      };
    case "derivatives_full":
      return {
        subject: "[NEMAR] ALERT: bucket policy full, derivative carve-outs not rewritten",
        headline: "The derivative carve-outs could not be rewritten: the S3 bucket policy is full",
        lines: [
          `The dataset carve-outs with the closed derivative entry would make the policy ${alert.bytes} of ${alert.capBytes} bytes.`,
          "Nothing was written: the policy keeps its previous derivative entries, so a dataset whose license tier just changed may not have its derivative folder carved out (or still has it). Free space in the bucket policy, then run nemar admin storage policy rewrite.",
        ],
      };
    case "derivatives_rewrite_failed":
      return {
        subject: "[NEMAR] ALERT: derivative carve-out rewrite failed",
        headline: `The bucket policy was not rewritten after the license-tier change of ${alert.datasetId}`,
        lines: [
          `The rewrite failed: ${alert.reason}.`,
          "The tier is stored; the policy keeps its previous derivative entries until the next policy write. Run nemar admin storage policy rewrite once the cause is fixed.",
          "This alert is sent at most once a day: license-tier changes of other datasets may also have failed since then without a mail (search the logs for `[bucket-policy:derivatives]`). `nemar admin storage policy rewrite` rebuilds every dataset's entries from D1, so one run corrects them all.",
        ],
      };
    case "rollback_incomplete":
      return {
        subject: `[NEMAR] ALERT: incomplete rollback of ${alert.datasetId}`,
        headline: `A refused creation of ${alert.datasetId} left something behind`,
        lines: [
          `Could not remove: ${alert.leftovers.join(", ")}.`,
          "The dataset row is kept with its repository name when the repository could not be deleted; delete the dataset once the cause is fixed.",
        ],
      };
  }
}

/**
 * Claim today's stamp for this alert: the new `audit_log` row id for the first
 * claim in 24 hours, null otherwise.
 */
async function claimDailyStamp(
  db: D1Database,
  key: string,
  details: string,
): Promise<number | null> {
  const result = await db
    .prepare(
      `INSERT INTO audit_log (action, resource_type, resource_id, details)
       SELECT ?, 'bucket_policy', ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM audit_log
         WHERE action = ? AND resource_id = ? AND timestamp > datetime('now', '-1 day')
       )`,
    )
    .bind(STORAGE_POLICY_ALERT_ACTION, key, details, STORAGE_POLICY_ALERT_ACTION, key)
    .run();
  if ((result.meta?.changes ?? 0) === 0) return null;
  return Number(result.meta?.last_row_id);
}

/** Give a claim back, so the next occurrence of the alert tries again. */
async function releaseStamp(db: D1Database, stampId: number): Promise<void> {
  try {
    await db
      .prepare("DELETE FROM audit_log WHERE id = ? AND action = ?")
      .bind(stampId, STORAGE_POLICY_ALERT_ACTION)
      .run();
  } catch (err) {
    console.error(
      `[bucket-policy:alert] could not release stamp ${stampId}:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Mail the admins about `alert`, at most once a day per condition. Returns the
 * number of admins reached (0 when suppressed, already sent today, or failed).
 */
export async function notifyStoragePolicyAlert(
  env: Bindings,
  alert: StoragePolicyAlert,
): Promise<number> {
  let stampId: number | null = null;
  let delivered = 0;
  try {
    if (!isAdminNotificationAllowed(env)) return 0;
    const text = describe(alert);
    stampId = await claimDailyStamp(env.DB, alertKey(alert), JSON.stringify(alert));
    if (stampId === null) return 0;
    const adminEmails = await getAdminEmailsForCategory(env.DB, STORAGE_POLICY_ALERT_CATEGORY, env);
    if (adminEmails.length === 0) {
      console.error(`[bucket-policy:alert] no admin recipients for ${alertKey(alert)}`);
    } else {
      const { fromEmail, replyTo, isDev } = resolveEmailConfig(env);
      delivered = await sendStoragePolicyAlertEmail(
        adminEmails,
        text,
        fromEmail,
        replyTo,
        isDev,
        env,
      );
    }
  } catch (err) {
    console.error(
      `[bucket-policy:alert] could not notify admins of ${alertKey(alert)}:`,
      err instanceof Error ? err.message : err,
    );
  }
  if (stampId !== null && delivered === 0) await releaseStamp(env.DB, stampId);
  return delivered;
}

/**
 * After a carve-out write, alert when the written policy (`bytes`, null when
 * nothing was written) is above 80% of the cap. The stable log line is
 * written by `putBucketPolicy` itself; this adds the once-a-day mail.
 */
export async function notifyIfPolicyNearCap(env: Bindings, bytes: number | null): Promise<void> {
  if (bytes === null || !isPolicyNearCap(bytes)) return;
  await notifyStoragePolicyAlert(env, {
    condition: "near_cap",
    bytes,
    capBytes: MAX_BUCKET_POLICY_BYTES,
  });
}

/**
 * When `err` is a write refused at the cap, log it with the stable tag and send
 * the alert of its source: `full` for a dataset visibility transition,
 * `derivatives_full` for a rewrite of the derivative carve-outs alone. Callers
 * still handle (or rethrow) the error themselves; this only makes sure the
 * admins hear of it.
 */
export async function alertIfPolicyFull(env: Bindings, err: unknown): Promise<void> {
  if (!(err instanceof BucketPolicyFullError)) return;
  console.error(`${POLICY_FULL_TAG} ${err.message}`);
  const condition =
    err.source === "derivatives"
      ? "derivatives_full"
      : err.source === "publication"
        ? "publication_full"
        : "full";
  await notifyStoragePolicyAlert(env, {
    condition,
    bytes: err.bytes,
    capBytes: MAX_BUCKET_POLICY_BYTES,
  });
}

/**
 * The context every policy writer of s3.ts takes: the env it rebuilds the
 * derivative carve-outs from, and a sink that mails `derivatives_closed` when a
 * write put the closed entry. Built here, not in s3.ts, so that s3.ts (which
 * modules with no business sending mail import) never loads the mailer.
 */
export function policyWriteContext(env: Bindings): PolicyWriteContext {
  return {
    env,
    onDerivativesClosed: async ({ bytes, exactBytes }) => {
      await notifyStoragePolicyAlert(env, {
        condition: "derivatives_closed",
        bytes,
        exactBytes,
        capBytes: MAX_BUCKET_POLICY_BYTES,
      });
    },
  };
}
