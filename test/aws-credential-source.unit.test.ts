/**
 * The local import's AWS credential source (#3069): CI's exported keys used as they are, and
 * otherwise the aws CLI's login session, asked for again as it nears expiry.
 *
 * The aws CLI here is a stand-in: a shell script named `aws`, first on the PATH the provider's
 * child sees, that appends a line to a counter file on every run and prints whatever the test
 * wrote to its answer file (or fails, when told to). Nothing reaches AWS.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AWS_CLI_CREDENTIALS_TIMEOUT_MS,
  AWS_CLI_REFRESH_MARGIN_MS,
  awsCliCredentialProvider,
  credentialsNeedRefresh,
  importS3CredentialSource,
  parseProcessCredentials,
  resolveS3CredentialSource,
} from "../src/lib/aws-credential-source";

const SECRET = "standinSecretAccessKeyValue0123456789";
const TOKEN = "standinSessionTokenValue0123456789";

interface StandIn {
  dir: string;
  env: Record<string, string>;
  /** How many times the stand-in has run. */
  calls: () => number;
  /** What the next runs print, as process-format JSON. */
  answer: (body: Record<string, unknown>) => void;
  /** Make the next runs fail with this stderr after printing the secret to stdout. */
  fail: (stderr: string) => void;
}

const standIns: string[] = [];

function makeStandIn(): StandIn {
  const dir = mkdtempSync(join(tmpdir(), "nemar-aws-standin-"));
  standIns.push(dir);
  const counter = join(dir, "calls");
  const answerFile = join(dir, "answer.json");
  const failFile = join(dir, "fail");
  writeFileSync(counter, "");
  const script = `#!/bin/sh
echo "$*" >> "${counter}"
if [ -f "${failFile}" ]; then
  cat "${answerFile}"
  cat "${failFile}" >&2
  exit 255
fi
cat "${answerFile}"
`;
  writeFileSync(join(dir, "aws"), script);
  chmodSync(join(dir, "aws"), 0o755);
  return {
    dir,
    env: { PATH: `${dir}:${process.env.PATH ?? ""}` },
    calls: () => readFileSync(counter, "utf8").split("\n").filter(Boolean).length,
    answer: (body) => {
      writeFileSync(answerFile, JSON.stringify(body));
      if (existsSync(failFile)) rmSync(failFile);
    },
    fail: (stderr) => writeFileSync(failFile, stderr),
  };
}

function sessionExpiringIn(ms: number, keyId = "ASIASTANDIN000000001"): Record<string, unknown> {
  return {
    Version: 1,
    AccessKeyId: keyId,
    SecretAccessKey: SECRET,
    SessionToken: TOKEN,
    Expiration: new Date(Date.now() + ms).toISOString(),
  };
}

afterAll(() => {
  for (const dir of standIns) rmSync(dir, { recursive: true, force: true });
});

describe("importS3CredentialSource", () => {
  test("credentials in the environment are used as they are, and the aws CLI never runs", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(60 * 60 * 1000));
    const source = importS3CredentialSource({
      ...aws.env,
      AWS_ACCESS_KEY_ID: "AKIAENVIRONMENT00001",
      AWS_SECRET_ACCESS_KEY: "environment-secret",
      AWS_SESSION_TOKEN: "environment-token",
    });
    expect(typeof source).toBe("object");
    expect(await resolveS3CredentialSource(source)).toEqual({
      accessKeyId: "AKIAENVIRONMENT00001",
      secretAccessKey: "environment-secret",
      sessionToken: "environment-token",
    });
    expect(aws.calls()).toBe(0);
  });

  test("with no credentials in the environment they come from the aws CLI", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(60 * 60 * 1000));
    const source = importS3CredentialSource(aws.env);
    expect(typeof source).toBe("function");
    expect(await resolveS3CredentialSource(source)).toEqual({
      accessKeyId: "ASIASTANDIN000000001",
      secretAccessKey: SECRET,
      sessionToken: TOKEN,
    });
    expect(aws.calls()).toBe(1);
    expect(readFileSync(join(aws.dir, "calls"), "utf8").trim()).toBe(
      "configure export-credentials --format process",
    );
  });

  test("in CI, missing keys are refused and the aws CLI never runs", () => {
    for (const ci of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }]) {
      const aws = makeStandIn();
      aws.answer(sessionExpiringIn(60 * 60 * 1000));
      expect(() => importS3CredentialSource({ ...aws.env, ...ci })).toThrow(
        /AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set in environment for S3 operations/,
      );
      expect(aws.calls()).toBe(0);
    }
  });

  test("in CI, keys in the environment are used as before", async () => {
    const source = importS3CredentialSource({
      CI: "true",
      AWS_ACCESS_KEY_ID: "AKIACI00000000000001",
      AWS_SECRET_ACCESS_KEY: "ci-secret",
    });
    expect(await resolveS3CredentialSource(source)).toEqual({
      accessKeyId: "AKIACI00000000000001",
      secretAccessKey: "ci-secret",
      sessionToken: undefined,
    });
  });

  test("CI set to false is not CI: the aws CLI is asked", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(60 * 60 * 1000));
    const source = importS3CredentialSource({ ...aws.env, CI: "false" });
    await resolveS3CredentialSource(source);
    expect(aws.calls()).toBe(1);
  });

  test("one key without the other is refused", () => {
    expect(() => importS3CredentialSource({ AWS_ACCESS_KEY_ID: "AKIAONLY" })).toThrow(
      /Only one of AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY/,
    );
  });
});

describe("awsCliCredentialProvider", () => {
  test("a far Expiration is cached: the CLI runs once for several resolutions", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(60 * 60 * 1000));
    const provider = awsCliCredentialProvider({ env: aws.env });
    await provider();
    await provider();
    await provider();
    expect(aws.calls()).toBe(1);
  });

  test("an Expiration within ten minutes makes the next resolution run the CLI again", async () => {
    const aws = makeStandIn();
    // Seven minutes: outside a five-minute margin, inside the ten-minute one.
    aws.answer(sessionExpiringIn(7 * 60 * 1000));
    const provider = awsCliCredentialProvider({ env: aws.env });
    expect((await provider()).accessKeyId).toBe("ASIASTANDIN000000001");
    aws.answer(sessionExpiringIn(60 * 60 * 1000, "ASIASTANDIN000000002"));
    expect((await provider()).accessKeyId).toBe("ASIASTANDIN000000002");
    expect(aws.calls()).toBe(2);
    // The refreshed session is far from expiry: cached again.
    await provider();
    expect(aws.calls()).toBe(2);
  });

  test("force runs the CLI again even when the cached session is far from expiry", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(60 * 60 * 1000));
    const provider = awsCliCredentialProvider({ env: aws.env });
    await provider();
    aws.answer(sessionExpiringIn(60 * 60 * 1000, "ASIASTANDIN000000002"));
    expect((await provider({ force: true })).accessKeyId).toBe("ASIASTANDIN000000002");
    expect(aws.calls()).toBe(2);
  });

  test("a failed refresh while the cached session is still valid returns the cached one", async () => {
    const aws = makeStandIn();
    // Inside the margin, so the next call refreshes, but not yet expired.
    aws.answer(sessionExpiringIn(3 * 60 * 1000));
    const provider = awsCliCredentialProvider({ env: aws.env });
    expect((await provider()).accessKeyId).toBe("ASIASTANDIN000000001");
    aws.fail("Error loading SSO Token: Token for login session has expired");
    const warnings: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.join(" "));
    try {
      expect((await provider()).accessKeyId).toBe("ASIASTANDIN000000001");
      expect((await provider({ force: true })).accessKeyId).toBe("ASIASTANDIN000000001");
    } finally {
      console.warn = warn;
    }
    expect(aws.calls()).toBe(3);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("could not refresh the AWS session");
    expect(warnings[0]).toContain("Token for login session has expired");
    expect(warnings.join("\n")).not.toContain(SECRET);
    expect(warnings.join("\n")).not.toContain(TOKEN);
  });

  test("a failed refresh after the cached session expired throws", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(-60 * 1000));
    const provider = awsCliCredentialProvider({ env: aws.env });
    await provider();
    aws.fail("Error loading SSO Token: Token for login session has expired");
    await expect(provider()).rejects.toThrow(/aws login/);
  });

  test("a CLI that does not answer in time is killed and reported", async () => {
    const aws = makeStandIn();
    // exec: the shell becomes sleep, so the kill reaches the process holding the pipes.
    // It prints to stderr first: the message must still say it timed out.
    writeFileSync(join(aws.dir, "aws"), "#!/bin/sh\necho 'still waiting' >&2\nexec sleep 10\n");
    const provider = awsCliCredentialProvider({ env: aws.env, timeoutMs: 300 });
    const started = Date.now();
    const error = await provider().then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(error?.message).toContain("aws configure export-credentials --format process");
    expect(error?.message).toContain("timed out after 300 ms and was killed");
    expect(error?.message).toContain("still waiting");
    expect(AWS_CLI_CREDENTIALS_TIMEOUT_MS).toBe(60_000);
    expect(error?.message).toContain("aws login");
  });

  test("an Expiration already past runs the CLI again", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(-60 * 1000));
    const provider = awsCliCredentialProvider({ env: aws.env });
    await provider();
    await provider();
    expect(aws.calls()).toBe(2);
  });

  test("no Expiration is long-lived: cached for the run", async () => {
    const aws = makeStandIn();
    aws.answer({ Version: 1, AccessKeyId: "AKIALONGLIVED0000001", SecretAccessKey: SECRET });
    const provider = awsCliCredentialProvider({ env: aws.env });
    expect(await provider()).toEqual({
      accessKeyId: "AKIALONGLIVED0000001",
      secretAccessKey: SECRET,
    });
    await provider();
    expect(aws.calls()).toBe(1);
  });

  test("concurrent resolutions share one run", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(60 * 60 * 1000));
    const provider = awsCliCredentialProvider({ env: aws.env });
    await Promise.all([provider(), provider(), provider()]);
    expect(aws.calls()).toBe(1);
  });

  test("a failing CLI names the command and aws login, and prints no secret", async () => {
    const aws = makeStandIn();
    aws.answer(sessionExpiringIn(60 * 60 * 1000));
    aws.fail("Error loading SSO Token: Token for login session has expired");
    const provider = awsCliCredentialProvider({ env: aws.env });
    let message = "";
    try {
      await provider();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain("aws configure export-credentials --format process");
    expect(message).toContain("aws login");
    expect(message).toContain("Token for login session has expired");
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(TOKEN);
  });

  test("an unusable answer names the command and aws login, and prints no secret", async () => {
    const aws = makeStandIn();
    aws.answer({ Version: 1, SecretAccessKey: SECRET, SessionToken: TOKEN });
    const provider = awsCliCredentialProvider({ env: aws.env });
    const error = await provider().then(
      () => null,
      (err: unknown) => err as Error,
    );
    expect(error?.message).toContain("aws configure export-credentials --format process");
    expect(error?.message).toContain("aws login");
    expect(error?.message).toContain("no AccessKeyId");
    expect(error?.message).not.toContain(SECRET);
    expect(error?.message).not.toContain(TOKEN);
  });

  test("the CLI runs without the environment's AWS credential variables", async () => {
    // A stand-in that prints what it was given: an exported session token must not reach it,
    // or the real CLI would answer from the environment instead of its login session.
    const aws = makeStandIn();
    writeFileSync(
      join(aws.dir, "aws"),
      `#!/bin/sh\nprintf '{"Version":1,"AccessKeyId":"AKIAX%s","SecretAccessKey":"${SECRET}"}' "\${AWS_SESSION_TOKEN:-none}"\n`,
    );
    const provider = awsCliCredentialProvider({
      env: { ...aws.env, AWS_SESSION_TOKEN: "stale-token" },
    });
    expect((await provider()).accessKeyId).toBe("AKIAXnone");
  });
});

describe("parseProcessCredentials and credentialsNeedRefresh", () => {
  test("an Expiration that is not a date is refused", () => {
    expect(() =>
      parseProcessCredentials(
        JSON.stringify({ Version: 1, AccessKeyId: "A", SecretAccessKey: SECRET, Expiration: "x" }),
      ),
    ).toThrow(/Expiration is not a date/);
  });

  test("output that is not JSON is refused without being quoted", () => {
    expect(() => parseProcessCredentials(`not json ${SECRET}`)).toThrow(/is not JSON/);
    try {
      parseProcessCredentials(`not json ${SECRET}`);
    } catch (err) {
      expect((err as Error).message).not.toContain(SECRET);
    }
  });

  test("the refresh boundary is the ten-minute margin", () => {
    expect(AWS_CLI_REFRESH_MARGIN_MS).toBe(10 * 60 * 1000);
    const now = 1_000_000_000;
    expect(credentialsNeedRefresh(null, now)).toBe(false);
    expect(credentialsNeedRefresh(now + AWS_CLI_REFRESH_MARGIN_MS + 1, now)).toBe(false);
    expect(credentialsNeedRefresh(now + AWS_CLI_REFRESH_MARGIN_MS, now)).toBe(true);
    expect(credentialsNeedRefresh(now - 1, now)).toBe(true);
  });
});
