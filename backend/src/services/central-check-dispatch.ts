import type { Bindings } from "../types/bindings";
import { isDevOwnedDatasetId, isValidDatasetId } from "./datasetId";
import {
  type CentralCheckDispatch,
  buildBidsValidationDispatch,
  buildPrMergeDispatch,
  buildVersionCheckDispatch,
} from "./github/dispatch";
import { ORG_NAME } from "./github/shared";

/**
 * Whether this repository's checks run centrally ("Dataset repositories run no Actions jobs; the
 * App webhook dispatches every check"). The switch reads only the exact string "1", and the answer
 * is always for one named repository. Every production-owned repository is central: `nm`, `on`
 * and the production sandbox band `xx000001`-`xx089999` alike. Only dev-owned repositories, which
 * the dev Worker serves and never dispatches for, and the standing end-to-end fixture `nm099999`,
 * which both catalogs share, keep their shims.
 */
export function centralCheckDispatchOn(
  env: Pick<Bindings, "CENTRAL_CHECK_DISPATCH">,
  repo: string,
): boolean {
  return env.CENTRAL_CHECK_DISPATCH === "1" && repo !== "nm099999" && !isDevOwnedDatasetId(repo);
}

interface CheckEventPayload {
  repository?: { name?: unknown; owner?: { login?: unknown } };
  ref?: unknown;
  after?: unknown;
  deleted?: boolean;
  action?: unknown;
  number?: unknown;
  pull_request?: {
    base?: { ref?: unknown };
    head?: { ref?: unknown; sha?: unknown };
    merged?: unknown;
  };
}

function isCommitSha(sha: unknown): sha is string {
  return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha);
}

/** "Dataset repositories run no Actions jobs; the App webhook dispatches every check". */
export function centralChecksFor(
  eventType: string,
  payload: unknown,
): { dispatches: CentralCheckDispatch[]; reason?: string } {
  const event = payload as CheckEventPayload | null;
  const id = event?.repository?.name;
  if (
    event?.repository?.owner?.login !== ORG_NAME ||
    typeof id !== "string" ||
    !isValidDatasetId(id)
  ) {
    return { dispatches: [], reason: "not_dataset_repository" };
  }
  if (eventType === "push") {
    if (event.deleted || event.ref !== "refs/heads/main" || !isCommitSha(event.after)) {
      return { dispatches: [], reason: "not_main_push" };
    }
    return { dispatches: [buildBidsValidationDispatch(id, event.after)] };
  }
  if (eventType !== "pull_request") return { dispatches: [], reason: "event_ignored" };

  const { action, number, pull_request: pr } = event;
  if (
    pr?.base?.ref !== "main" ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0
  ) {
    return { dispatches: [], reason: "not_main_pull_request" };
  }
  const prNumber = String(number);
  if (action === "closed" && pr.merged === true) {
    return { dispatches: [buildPrMergeDispatch(id, prNumber)] };
  }
  if (action !== "opened" && action !== "synchronize" && action !== "reopened") {
    return { dispatches: [], reason: "action_ignored" };
  }
  const { ref, sha } = pr.head ?? {};
  if (typeof ref !== "string" || !ref || !isCommitSha(sha)) {
    return { dispatches: [], reason: "invalid_pull_request_head" };
  }
  return {
    dispatches: [
      buildBidsValidationDispatch(id, sha, ref, prNumber),
      buildVersionCheckDispatch(id, sha, ref, prNumber),
    ],
  };
}
