/**
 * Sign a seeded web user in through the passwordless email-code flow and hand back the session
 * cookie pair to send (`name=value`).
 *
 * `/auth/code/request` allows each address one code a minute and five an hour, counted over a
 * sliding hour (`PER_MINUTE_LIMIT` and `PER_HOUR_LIMIT` in backend/src/services/auth-code.ts), and a
 * rejected request answers a bare 429. A test that signs in as a fixed address spends that address's
 * hourly budget on every run, so enough runs in an hour turn the suite red with
 * `Expected: 200 / Received: 429` at the helper, which reads like an auth regression (#1427). This
 * helper fails a 429 with a message that names the budget, so the failure says what it is.
 */

import { sessionCookiePair } from "./session-cookie";

export interface SignInOptions {
  /** The API base URL, without a trailing slash. */
  api: string;
  /** Headers sent on both requests (the test-bypass header, for example). */
  headers?: Record<string, string>;
  /** The Origin the verify request carries; the cookie routes refuse an unknown one. */
  origin: string;
}

/** The message a 429 from `/auth/code/request` fails with. Exported for its test. */
export function codeBudgetMessage(email: string): string {
  return [
    `/auth/code/request answered 429 for ${email}: the per-address code budget is spent`,
    "(1 code a minute, 5 codes an hour, over a sliding hour). This is the rate limit, not an",
    "auth regression. A fixed test address spends one code per run, so more than five runs in",
    "an hour exhaust it; wait until the oldest request is an hour old, or sign in as freshEmail().",
  ].join(" ");
}

export async function signInWithCode(email: string, options: SignInOptions): Promise<string> {
  const { api, headers = {}, origin } = options;
  const post = (path: string, body: unknown, extra: Record<string, string> = {}) =>
    fetch(`${api}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers, ...extra },
      body: JSON.stringify(body),
    });

  const req = await post("/auth/code/request", { email });
  if (req.status === 429) throw new Error(codeBudgetMessage(email));
  const reqBody = (await req.json()) as { dev_code?: string; dev_skip?: string };
  if (req.status !== 200 || typeof reqBody.dev_code !== "string") {
    throw new Error(
      `/auth/code/request for ${email} answered ${req.status} without a dev_code: ${JSON.stringify(reqBody)}`,
    );
  }

  const verify = await post(
    "/auth/code/verify",
    { email, code: reqBody.dev_code, remember: false },
    { Origin: origin },
  );
  if (verify.status !== 200) {
    throw new Error(
      `/auth/code/verify for ${email} answered ${verify.status}: ${await verify.text()}`,
    );
  }
  const pair = sessionCookiePair(verify.headers.get("Set-Cookie"));
  if (!pair) throw new Error(`/auth/code/verify for ${email} set no session cookie`);
  return pair;
}
