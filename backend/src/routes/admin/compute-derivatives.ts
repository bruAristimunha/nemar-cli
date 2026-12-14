/**
 * An administrator's commands on the derivative store (portable compute, card V1b; ADR 0123 as amended
 * 2026-11-16; plan D14):
 *
 *   GET  /admin/compute/derivatives?dataset=<id>        admin   a dataset's derivatives (or every one), newest first
 *   GET  /admin/compute/derivatives/:key                admin   one derivative: its row and its description
 *   POST /admin/compute/derivatives/sync                admin   run one bounded pass of the store, answer its counts;
 *                                                               `{"datasets": [...]}` keys and stores only those
 *   POST /admin/compute/derivatives/:key/retention      admin   `{"class": "catalog"}`; the OWNER for `{"class": "published"}`
 *   POST /admin/compute/derivatives/:key/takedown       OWNER   `{"category", "reference"?}`: date one row now, for good
 *   POST /admin/compute/derivatives/:key/relocate       admin   one bounded step of moving a stored row from d/<key>/
 *                                                               into its folder of the public store (card D3)
 *
 * They are mounted on the admin router, so they sit behind its authentication, its admin check and its
 * cookie-origin guard. THE OWNER RULE for `published` and for a takedown is the service's (`isStoreOwner`, read by
 * `promoteDerivative` and `takedownDerivative`), checked before any row is read and in no second place: a route
 * cannot forget it. No route lowers a class, writes a DOI or returns an object's bytes, and only the owner's
 * takedown ends a derivative (ADR 0174, amendment of 2026-12-10): it dates one `canary` or `catalog` row with no
 * DOI and marks it taken down, the next daily pass expires it and deletes its objects, and no later stamp of its
 * key starts it again; the only thing read back from the bucket is a
 * stored derivative's own description. With the store dark (the binding or its bucket name absent) every
 * route answers `derivatives_unavailable` (503) and writes nothing. Every refusal is
 * `{ error: <sentence>, code: <word> }`; an invalid body names its fields and never echoes a value. The sync
 * is audited as counts only (`compute.derivatives.sync`) and a promotion in the same batch as the change
 * (`compute.derivative.promoted`), and a takedown likewise (`compute.derivative.takedown`: the full key, and
 * `{category, reference}` with no free text). Nothing here mails anyone or calls GitHub.
 *
 * A row in the list, in `show` and in a promotion's answer carries `location`, where its files are
 * (`effectiveDerivativeLocation`): d/<key>/ for a row copied to the derivatives bucket, else its folder's public
 * prefix (its private full files, when the predicate names any, are under the records prefix); and `layout`
 * (`derivativeLayout`), derived from the raw column: `legacy` while the files are under d/<key>/, `folder` once
 * they are in the folder. A `legacy` row is never promoted (`legacy_location`) until a relocation moves it
 * (`compute.derivative.relocated`, audited at each call with the full key, the step and the counts).
 */

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  DERIVATIVE_TAKEDOWN_CATEGORIES,
  DERIVATIVE_TAKEDOWN_REFERENCE_RE,
  derivativeLayout,
} from "../../../../shared/contract/compute-admin.js";
import { COMPUTE_DATASET_ID_RE } from "../../../../shared/contract/compute.js";
import { auditLogStatement } from "../../db/audit-log.js";
import {
  DERIVATIVE_LIST_MAX,
  DERIVATIVE_MAX_OBJECTS,
  DERIVATIVE_SYNC_AUDIT_ACTION,
  DERIVATIVE_SYNC_DATASETS_MAX,
  derivativesBound,
  getDerivativeView,
  listDerivatives,
  promoteDerivative,
  relocateDerivative,
  syncDerivatives,
  takedownDerivative,
} from "../../services/compute-derivatives.js";
import { issuesOf } from "../../services/compute-policy.js";
import { effectiveDerivativeLocation } from "../../services/compute-product-location.js";
import type { Bindings, Variables } from "../../types/bindings.js";
import { fail, invalidBody, readJson, refuse } from "./compute.js";
import type { AdminRouter } from "./shared.js";

type Ctx = Context<{ Bindings: Bindings; Variables: Variables }>;

/** The words of this store's routes, each with its status and sentence; the shared words (`owner_only`, `invalid_body`) are the compute routes'. */
const REFUSALS = {
  derivatives_unavailable: {
    status: 503,
    error: "The derivative store is not configured, so nothing was read or written.",
  },
  derivative_not_found: { status: 404, error: "There is no such derivative." },
  not_promotable: {
    status: 409,
    error:
      "That derivative cannot be raised to that class: a canary goes to catalog and a catalog to published, and only a stored one is raised.",
  },
  partial_supersedes_whole: {
    status: 409,
    error:
      "That derivative is partial (its run could not read some stores) and raising it would supersede a catalog derivative that read every store; nothing was raised. Pass allow_partial to raise it anyway.",
  },
  parent_not_promotable: {
    status: 409,
    error:
      "That derivative was made from a parent derivative that cannot be raised with it (missing, not stored, expired, no longer eligible or not yet relocated), so nothing was raised.",
  },
  legacy_location: {
    status: 409,
    error:
      "That derivative's files are still under d/<key>/ in the private derivative bucket, so it is not raised: relocate it into the public store first.",
  },
  not_relocatable: {
    status: 409,
    error:
      "That derivative cannot be relocated: only a stored canary or catalog derivative with no DOI, not taken down and not due, whose files are under d/<key>/, is. The row was not changed, and anything an earlier call had written into its folder is deleted (deleted, done).",
  },
  not_eligible: {
    status: 409,
    error:
      "That derivative's dataset no longer passes the pipeline eligibility rule, so nothing was relocated.",
  },
  license_carveout_missing: {
    status: 409,
    error:
      "That derivative's dataset has a license that does not permit a public derivative, and the bucket policy does not keep its derivative folder private, so nothing was relocated.",
  },
  runner_facts_unseparated: {
    status: 409,
    error:
      "That derivative's recipe version keeps runner facts in its public files and is not listed for the public store, so it stays where it is; nothing was relocated.",
  },
  runner_facts_public: {
    status: 409,
    error:
      "A public file of that derivative holds a runner fact, so it was not relocated. What the relocation had written is deleted, at most 1,000 objects a call: done says whether any is left, and a takedown has the daily pass delete the rest.",
  },
  relocate_mismatch: {
    status: 409,
    error:
      "A file of that derivative is not what its description says (missing, another size or another digest), or its description or record cannot be read, so the relocation stopped, the row was not changed, and what it had written is deleted (deleted, done).",
  },
  relocate_too_large: {
    status: 409,
    error:
      "A file of that derivative is larger than one relocation call reads, so nothing was relocated and the row was not changed.",
  },
  relocate_busy: {
    status: 409,
    error:
      "Another relocation call holds that derivative; try again in a few minutes (a crashed call's hold passes after five). Nothing was changed or deleted.",
  },
  relocate_unavailable: {
    status: 503,
    error:
      "A store or the bucket policy could not be reached, so the relocation took no step and deleted nothing: what earlier calls copied stays until the call is repeated or the row ends; try again.",
  },
  not_removable: {
    status: 409,
    error:
      "That derivative cannot be taken down: only a canary or catalog derivative with no DOI that is copying or stored, and not already taken down, is; nothing was changed.",
  },
} as const;

type DerivativeRefusal = keyof typeof REFUSALS;

function refuseDerivative(
  c: Ctx,
  code: DerivativeRefusal,
  extra: Record<string, string | string[] | number | boolean> = {},
) {
  const r = REFUSALS[code];
  return c.json({ error: r.error, code, ...extra }, r.status as ContentfulStatusCode);
}

const KEY_RE = /^[0-9a-f]{64}$/;

const listQuery = z.object({
  dataset: z.string().regex(COMPUTE_DATASET_ID_RE).optional(),
  limit: z.coerce.number().int().min(1).max(DERIVATIVE_LIST_MAX).default(50),
});

/** The body of a retention change: one class, nothing else. */
const retentionBody = z
  .object({ class: z.enum(["catalog", "published"]), allow_partial: z.boolean().optional() })
  .strict();

/** The body of a takedown: a category word and, optionally, a reference; no free text, and nothing else. */
const takedownBody = z
  .object({
    category: z.enum(DERIVATIVE_TAKEDOWN_CATEGORIES),
    reference: z.string().regex(DERIVATIVE_TAKEDOWN_REFERENCE_RE).optional(),
  })
  .strict();

/**
 * The body of a sync: nothing, or how many objects it may copy or delete, and the datasets it keys and stores
 * (card D2 decision 12: 1 to 50 ids, each once; expiry and cleanup stay global).
 */
const syncBody = z
  .object({
    max_objects: z.number().int().min(1).max(DERIVATIVE_MAX_OBJECTS).optional(),
    datasets: z
      .array(z.string().regex(COMPUTE_DATASET_ID_RE))
      .min(1)
      .max(DERIVATIVE_SYNC_DATASETS_MAX)
      .refine((ids) => new Set(ids).size === ids.length, { message: "each dataset once" })
      .optional(),
  })
  .strict();

/**
 * A row as an administrator reads it: its `location` is where its files are, whichever store holds them, and its
 * `layout` says which layout that is, from the raw column.
 */
const withLocation = <R extends Parameters<typeof effectiveDerivativeLocation>[0]>(
  row: R,
): R & { layout: ReturnType<typeof derivativeLayout> } => ({
  ...row,
  location: effectiveDerivativeLocation(row),
  layout: derivativeLayout(row.location),
});

export function registerComputeDerivativeAdminRoutes(admin: AdminRouter): void {
  admin.get("/compute/derivatives", async (c) => {
    if (!derivativesBound(c.env)) return refuseDerivative(c, "derivatives_unavailable");
    const query = listQuery.safeParse({
      dataset: c.req.query("dataset"),
      limit: c.req.query("limit"),
    });
    if (!query.success) return refuse(c, "invalid_query");
    try {
      const rows = await listDerivatives(c.env.DB, query.data);
      return c.json({ derivatives: rows.map(withLocation) });
    } catch (err) {
      return fail(c, err);
    }
  });

  admin.get("/compute/derivatives/:key", async (c) => {
    if (!derivativesBound(c.env)) return refuseDerivative(c, "derivatives_unavailable");
    const key = c.req.param("key");
    if (!KEY_RE.test(key)) return refuseDerivative(c, "derivative_not_found");
    try {
      const view = await getDerivativeView(c.env, key);
      if (view === null) return refuseDerivative(c, "derivative_not_found");
      return c.json({ derivative: withLocation(view.row), description: view.description });
    } catch (err) {
      return fail(c, err);
    }
  });

  admin.post("/compute/derivatives/sync", async (c) => {
    if (!derivativesBound(c.env)) return refuseDerivative(c, "derivatives_unavailable");
    // An EMPTY body is a sync with the default budget; any other body is checked, and a body that is not
    // JSON is refused (it is never read as an empty one).
    const text = await c.req.text();
    let raw: unknown = {};
    if (text.trim() !== "") {
      try {
        raw = JSON.parse(text);
      } catch {
        return invalidBody(c, [{ path: "body", code: "invalid_json" }]);
      }
    }
    const body = syncBody.safeParse(raw);
    if (!body.success) return invalidBody(c, issuesOf(body.error));
    try {
      const result = await syncDerivatives(c.env, {
        maxObjects: body.data.max_objects,
        ...(body.data.datasets === undefined ? {} : { datasets: body.data.datasets }),
      });
      if (!result.available) return refuseDerivative(c, "derivatives_unavailable");
      const { available: _available, ...counts } = result;
      // Counts only: what a sync did, never a key or a path.
      await auditLogStatement(c.env.DB, {
        userId: c.get("user").id,
        action: DERIVATIVE_SYNC_AUDIT_ACTION,
        resourceType: "compute_derivatives",
        details: JSON.stringify(counts),
      }).run();
      return c.json({ ok: true, ...counts });
    } catch (err) {
      return fail(c, err);
    }
  });

  admin.post("/compute/derivatives/:key/retention", async (c) => {
    if (!derivativesBound(c.env)) return refuseDerivative(c, "derivatives_unavailable");
    const key = c.req.param("key");
    const body = retentionBody.safeParse(await readJson(c));
    if (!body.success) return invalidBody(c, issuesOf(body.error));
    if (!KEY_RE.test(key)) return refuseDerivative(c, "derivative_not_found");
    try {
      const user = c.get("user");
      const result = await promoteDerivative(c.env, {
        key,
        to: body.data.class,
        userId: user.id,
        role: user.role,
        allowPartial: body.data.allow_partial === true,
      });
      if (!result.ok) {
        if (result.code === "owner_only") return refuse(c, "owner_only");
        if (result.code === "parent_not_promotable") {
          // The word says why, and the key says which ancestor: an administrator can read that row.
          return refuseDerivative(c, result.code, {
            reason: result.reason,
            parent_key: result.parent_key,
          });
        }
        return refuseDerivative(c, result.code);
      }
      return c.json({ ok: true, derivative: withLocation(result.row), parents: result.parents });
    } catch (err) {
      return fail(c, err);
    }
  });

  admin.post("/compute/derivatives/:key/relocate", async (c) => {
    if (!derivativesBound(c.env)) return refuseDerivative(c, "derivatives_unavailable");
    const key = c.req.param("key");
    // The body is empty: an empty one, or `{}`, is the only one taken.
    const text = await c.req.text();
    if (text.trim() !== "" && text.trim() !== "{}") {
      return invalidBody(c, [{ path: "body", code: "unexpected_body" }]);
    }
    if (!KEY_RE.test(key)) return refuseDerivative(c, "derivative_not_found");
    try {
      const result = await relocateDerivative(c.env, { key, userId: c.get("user").id });
      if (!result.ok) {
        // The terms of the predicate that block the dataset, and what the refusal deleted of the row's folder.
        return refuseDerivative(c, result.code, {
          ...(result.blocked_by === undefined ? {} : { blocked_by: result.blocked_by }),
          ...(result.deleted === undefined ? {} : { deleted: result.deleted }),
          ...(result.done === undefined ? {} : { done: result.done }),
        });
      }
      const { row, ok: _ok, ...counts } = result;
      return c.json({ ok: true, ...counts, derivative: withLocation(row) });
    } catch (err) {
      return fail(c, err);
    }
  });

  admin.post("/compute/derivatives/:key/takedown", async (c) => {
    if (!derivativesBound(c.env)) return refuseDerivative(c, "derivatives_unavailable");
    const key = c.req.param("key");
    const body = takedownBody.safeParse(await readJson(c));
    if (!body.success) return invalidBody(c, issuesOf(body.error));
    if (!KEY_RE.test(key)) return refuseDerivative(c, "derivative_not_found");
    try {
      const user = c.get("user");
      const result = await takedownDerivative(c.env, {
        key,
        category: body.data.category,
        reference: body.data.reference ?? null,
        userId: user.id,
        role: user.role,
      });
      if (!result.ok) {
        if (result.code === "owner_only") return refuse(c, "owner_only");
        return refuseDerivative(c, result.code);
      }
      return c.json({ ok: true, derivative: withLocation(result.row) });
    } catch (err) {
      return fail(c, err);
    }
  });
}
