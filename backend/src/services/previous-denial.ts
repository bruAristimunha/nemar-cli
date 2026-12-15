/** The denial a resubmission answers, as defined in "A confirmed review fail denies a
 * publication request automatically, and says so" (decision 5 and its amendments). */
export function isAnsweredDenial(row: {
  status: string;
  withdrawn_at: string | null;
  closed_outcome: string | null;
}): boolean {
  return row.status === "denied" && row.withdrawn_at === null && row.closed_outcome === null;
}

export type PreviousDenialResolution =
  | { state: "linked"; requestId: number }
  | { state: "none"; requestId: null }
  | { state: "link_missing"; requestId: null }
  | { state: "link_not_a_denial"; requestId: number };

type EarlierRequest = Parameters<typeof isAnsweredDenial>[0] & { id: number };

/** Resolve the denial using only this dataset's request history. */
export async function resolvePreviousDenial(
  db: D1Database,
  request: { id: number; dataset_id: string },
): Promise<PreviousDenialResolution> {
  const current = await db
    .prepare("SELECT previous_request_id FROM publication_requests WHERE id = ? AND dataset_id = ?")
    .bind(request.id, request.dataset_id)
    .first<{ previous_request_id: number | null }>();
  // Without the current row we cannot determine whether the note answers a denial.
  if (current === null) return { state: "link_missing", requestId: null };

  if (current.previous_request_id !== null) {
    const previous = await db
      .prepare(
        "SELECT id, status, withdrawn_at, closed_outcome FROM publication_requests WHERE id = ? AND dataset_id = ?",
      )
      .bind(current.previous_request_id, request.dataset_id)
      .first<EarlierRequest>();
    if (previous === null) return { state: "link_missing", requestId: null };
    return {
      state: isAnsweredDenial(previous) ? "linked" : "link_not_a_denial",
      requestId: previous.id,
    };
  }

  // Apply the insert-time rule to the history that existed when this request was filed.
  const earlier = await db
    .prepare(
      `SELECT id, status, withdrawn_at, closed_outcome FROM publication_requests
        WHERE dataset_id = ? AND id < ? ORDER BY requested_at DESC, id DESC LIMIT 1`,
    )
    .bind(request.dataset_id, request.id)
    .first<EarlierRequest>();
  if (earlier !== null && isAnsweredDenial(earlier)) {
    return { state: "linked", requestId: earlier.id };
  }
  return { state: "none", requestId: null };
}
