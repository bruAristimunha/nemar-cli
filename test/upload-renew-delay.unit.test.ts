/**
 * The waits between tries of an upload credential renewal, and the one line shown for each.
 *
 * CI TIER: unit-pure. Offline: it reads and sets one environment variable and runs nothing else.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { ApiError } from "../src/lib/api/errors";
import {
  RENEW_ATTEMPTS,
  RENEW_RETRY_DELAY_MS,
  renewRetryDelayMs,
  renewRetryLine,
} from "../src/lib/upload/s3-copy-session";

const NAME = "NEMAR_RENEW_RETRY_DELAY_MS";
const before = process.env[NAME];
afterEach(() => {
  if (before === undefined) Reflect.deleteProperty(process.env, NAME);
  else process.env[NAME] = before;
});

function withEnv(value: string | undefined): void {
  if (value === undefined) Reflect.deleteProperty(process.env, NAME);
  else process.env[NAME] = value;
}

describe("renewRetryDelayMs", () => {
  test("doubles from 5 s and stops at 60 s", () => {
    withEnv(undefined);
    const waits = Array.from({ length: RENEW_ATTEMPTS - 1 }, (_, i) => renewRetryDelayMs(i + 1));
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  });

  test("an override can only shorten the first wait", () => {
    withEnv("1000");
    expect([renewRetryDelayMs(1), renewRetryDelayMs(2)]).toEqual([1_000, 2_000]);
    withEnv("0");
    expect(renewRetryDelayMs(7)).toBe(0);
    withEnv(String(RENEW_RETRY_DELAY_MS));
    expect(renewRetryDelayMs(1)).toBe(5_000);
  });

  test("a value above 5000 or one that is not a whole number leaves the default", () => {
    for (const bad of [
      "5001",
      "60000",
      "abc",
      "",
      "-1",
      "1.5",
      "1e3",
      " 10",
      "99999999999999999999",
    ]) {
      withEnv(bad);
      expect(renewRetryDelayMs(1)).toBe(5_000);
      expect(renewRetryDelayMs(3)).toBe(20_000);
    }
  });
});

describe("renewRetryLine", () => {
  test("names the failure and the retry that follows", () => {
    expect(renewRetryLine(2, 10_000, new ApiError(500, "Internal Server Error"))).toBe(
      "Credential renewal failed (HTTP 500); retry 2/7 in 10 s",
    );
    expect(renewRetryLine(1, 5_000, new ApiError(0, "Network error"))).toBe(
      "Credential renewal failed (no answer); retry 1/7 in 5 s",
    );
    expect(renewRetryLine(7, 60_000, new Error("x"))).toBe(
      "Credential renewal failed (error); retry 7/7 in 60 s",
    );
  });
});
