import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { API_URL_OVERRIDE_ENV, request } from "../src/lib/api/client";
import { ApiError } from "../src/lib/api/errors";

// A Bun.serve stand-in answers with the body the test sets; the real API is never contacted.
// The zod-style body is what @hono/zod-validator sends on a failed parse: `error` is the
// ZodError object itself, not a string (#1840).

let nextBody: unknown = {};
let nextStatus = 400;
let server: ReturnType<typeof Bun.serve> | undefined;
let previousApiUrl: string | undefined;

beforeAll(() => {
  previousApiUrl = process.env[API_URL_OVERRIDE_ENV];
  server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(JSON.stringify(nextBody), {
        status: nextStatus,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  process.env[API_URL_OVERRIDE_ENV] = `http://localhost:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (previousApiUrl === undefined) Reflect.deleteProperty(process.env, API_URL_OVERRIDE_ENV);
  else process.env[API_URL_OVERRIDE_ENV] = previousApiUrl;
});

async function failureOf(body: unknown, status = 400): Promise<ApiError> {
  nextBody = body;
  nextStatus = status;
  try {
    await request("/anything");
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    return err as ApiError;
  }
  throw new Error("request did not fail");
}

describe("an object in the error field", () => {
  test("a zod error shows the first issue's path and message", async () => {
    const err = await failureOf({
      success: false,
      error: {
        name: "ZodError",
        issues: [
          { code: "too_small", path: ["files", 0, "size"], message: "Number must be positive" },
          { code: "invalid_type", path: ["name"], message: "Required" },
        ],
      },
    });
    expect(err.statusCode).toBe(400);
    expect(err.message).toBe("files.0.size: Number must be positive");
    expect(err.message).not.toContain("[object Object]");
  });

  test("an issue with an empty path shows the message alone", async () => {
    const err = await failureOf({
      error: { issues: [{ path: [], message: "Invalid input" }] },
    });
    expect(err.message).toBe("Invalid input");
  });

  test("a zod error is also read when there is a message beside it", async () => {
    const err = await failureOf({
      error: { issues: [{ path: ["name"], message: "Required" }] },
      message: "ignored",
    });
    expect(err.message).toBe("name: Required");
  });

  test("any other object is JSON text", async () => {
    const err = await failureOf({ error: { reason: "nope", n: 3 } });
    expect(err.message).toBe('{"reason":"nope","n":3}');
  });

  test("an object with an empty issues list is JSON text", async () => {
    const err = await failureOf({ error: { issues: [] } });
    expect(err.message).toBe('{"issues":[]}');
  });

  test("an issue without a string message falls back to JSON text", async () => {
    const err = await failureOf({ error: { issues: [{ path: ["a"] }] } });
    expect(err.message).toBe('{"issues":[{"path":["a"]}]}');
  });

  test("a long object is bounded to 500 characters", async () => {
    const err = await failureOf({ error: { blob: "x".repeat(2000) } });
    expect(err.message.length).toBe(500);
    expect(err.message.startsWith('{"blob":"xxx')).toBe(true);
  });

  test("a long zod issue is bounded to 500 characters", async () => {
    const err = await failureOf({
      error: { issues: [{ path: ["name"], message: "m".repeat(10_000) }] },
    });
    expect(err.message.length).toBe(500);
    expect(err.message.startsWith("name: mmm")).toBe(true);
  });

  test("the bound never cuts a surrogate pair", async () => {
    const err = await failureOf({
      error: { issues: [{ path: [], message: "\u{1F600}".repeat(600) }] },
    });
    expect(Array.from(err.message).length).toBe(500);
    expect(err.message).toBe("\u{1F600}".repeat(500));
  });

  test("an array is JSON text, not [object Object]", async () => {
    const err = await failureOf({ error: [{ a: 1 }] });
    expect(err.message).toBe('[{"a":1}]');
  });
});

describe("an object error on a route that prefers the message", () => {
  // `block_reason` makes `message` lead; the object then only backs it up.
  test("no message falls back to the error text", async () => {
    const err = await failureOf({
      block_reason: "ci_failed",
      error: { issues: [{ path: ["name"], message: "Required" }] },
    });
    expect(err.message).toBe("name: Required");
    expect(err.blockReason).toBe("ci_failed");
  });

  test("a string message beside an object error wins", async () => {
    const err = await failureOf({
      block_reason: "ci_failed",
      error: { issues: [{ path: ["name"], message: "Required" }] },
      message: "Validation is still running.",
    });
    expect(err.message).toBe("Validation is still running.");
  });
});

describe("non-object error values", () => {
  test("a number error is its digits", async () => {
    const err = await failureOf({ error: 42 });
    expect(err.message).toBe("42");
  });

  test("a null error falls back to message", async () => {
    const err = await failureOf({ error: null, message: "m" });
    expect(err.message).toBe("m");
  });

  test("an empty string error falls back to message", async () => {
    const err = await failureOf({ error: "", message: "m" });
    expect(err.message).toBe("m");
  });
});

describe("string errors are unchanged", () => {
  test("a string error is the message", async () => {
    const err = await failureOf({ error: "Bad Request", message: "details" });
    expect(err.message).toBe("Bad Request");
    expect(err.code).toBe("Bad Request");
  });

  test("a missing error falls back to message", async () => {
    const err = await failureOf({ message: "only a message" });
    expect(err.message).toBe("only a message");
  });

  test("an empty body falls back to Request failed", async () => {
    const err = await failureOf({});
    expect(err.message).toBe("Request failed");
  });

  test("an object error leaves code unset and keeps the raw body", async () => {
    const body = { error: { issues: [{ path: ["a"], message: "bad" }] } };
    const err = await failureOf(body);
    expect(err.code).toBeUndefined();
    expect(err.rawBody).toEqual(body);
  });
});
