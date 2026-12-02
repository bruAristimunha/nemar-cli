/**
 * Dataset names are trimmed where they are written, and the stored rows are backfilled (#1479).
 *
 * `on004256` was stored as " Encoding of Sound Source Elevation in Human Cortex", so
 * `GET /datasets?sort=name` listed it ahead of every other title. Real engine throughout:
 * bun:sqlite behind realD1 with the production migrations, the real routes through Hono, a loopback
 * stand-in for GitHub only (as exemplar-endpoint.test.ts does), no NEMAR code replaced.
 */

import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { adminRoutes } from "../src/routes/admin";
import { datasetRoutes } from "../src/routes/datasets";
import { writeDatasetCatalogFields } from "../src/services/dataset-metadata-columns";
import { hashApiKey } from "../src/services/token";
import type { Bindings, Variables } from "../src/types/bindings";
import { freshDb, realD1 } from "./helpers/d1";

const MIGRATIONS_DIR = join(import.meta.dir, "../src/db/migrations");
const TARGET = "0172_trim_dataset_names.sql";
const ADMIN_KEY = "name-trim-admin-key-0123456789abcdef0123456789ab";

let db: Database;

async function seedAdmin(): Promise<number> {
  db.run(
    `INSERT INTO users (username, email, password_hash, github_username, status, role, email_verified,
                        service_access, sandbox_completed, account_kind)
     VALUES ('trimadmin', 'trimadmin@example.org', 'x', 'trimadmin-gh', 'approved', 'admin', 1, 1, 1, 'service')`,
  );
  const u = db.query<{ id: number }, []>("SELECT id FROM users WHERE username='trimadmin'").get();
  if (!u) throw new Error("seed: admin insert failed");
  db.query("INSERT INTO tokens (user_id, api_key_hash, api_key_prefix) VALUES (?, ?, ?)").run(
    u.id,
    await hashApiKey(ADMIN_KEY),
    ADMIN_KEY.slice(0, 8),
  );
  return u.id;
}

const names = () =>
  db.query<{ dataset_id: string; name: string }, []>(
    "SELECT dataset_id, name FROM datasets ORDER BY dataset_id",
  );

function adminApp(): Hono<{ Bindings: Bindings; Variables: Variables }> {
  const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
  app.route("/admin", adminRoutes);
  return app;
}

function request(
  app: Hono<{ Bindings: Bindings; Variables: Variables }>,
  path: string,
  body: unknown,
  environment: string,
  githubPat?: string,
): Promise<Response> {
  return app.request(
    path,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_KEY}`,
        "Content-Type": "application/json",
        "X-CLI-Version": "0.9.16",
      },
      body: JSON.stringify(body),
    },
    { DB: realD1(db), ENVIRONMENT: environment, GITHUB_ADMIN_PAT: githubPat } as Bindings,
  );
}

/** A GitHub stand-in that creates the repository, set as the Worker's API for the call. */
async function withGitHub(fn: () => Promise<void>): Promise<void> {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === "POST" && pathname === "/orgs/nemarDatasets/repos") {
        const { name } = (await req.json()) as { name: string };
        return Response.json(
          {
            id: 1,
            name,
            full_name: `nemarDatasets/${name}`,
            html_url: `https://github.com/nemarDatasets/${name}`,
            clone_url: `https://github.com/nemarDatasets/${name}.git`,
            ssh_url: `git@github.com:nemarDatasets/${name}.git`,
          },
          { status: 201 },
        );
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  const g = globalThis as { NEMAR_GITHUB_API_URL?: string };
  g.NEMAR_GITHUB_API_URL = `http://127.0.0.1:${server.port}`;
  try {
    await fn();
  } finally {
    Reflect.deleteProperty(g, "NEMAR_GITHUB_API_URL");
    server.stop(true);
  }
}

beforeEach(() => {
  db = freshDb();
});

describe("migration 0172 trims the stored names", () => {
  function dbBeforeTarget(): Database {
    const d = new Database(":memory:");
    for (const file of readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql") && f < TARGET)
      .sort()) {
      d.exec(readFileSync(join(MIGRATIONS_DIR, file), "utf-8"));
    }
    return d;
  }

  test("strips spaces, tabs and line breaks at both ends, and touches nothing else", () => {
    const d = dbBeforeTarget();
    const seed: [string, string][] = [
      ["on004256", " Encoding of Sound Source Elevation in Human Cortex"],
      ["on000001", "trailing space  "],
      ["on000002", "\t\n both ends \r\n"],
      ["on000003", "clean"],
      ["on000004", "inner  spaces stay"],
      ["on000005", "\u00a0no-break space edges\u00a0"],
      ["on000006", "\ufeffbyte order mark"],
      ["on000007", "\v\fcontrols\f"],
    ];
    for (const [id, name] of seed) {
      d.query("INSERT INTO datasets (dataset_id, name, owner_user_id) VALUES (?, ?, 1)").run(
        id,
        name,
      );
    }
    // A clean row keeps its updated_at: the WHERE does not select it.
    d.run("UPDATE datasets SET updated_at = '2020-01-01 00:00:00' WHERE dataset_id = 'on000003'");
    d.exec(readFileSync(join(MIGRATIONS_DIR, TARGET), "utf-8"));

    const rows = d
      .query<{ dataset_id: string; name: string; updated_at: string }, []>(
        "SELECT dataset_id, name, updated_at FROM datasets ORDER BY dataset_id",
      )
      .all();
    expect(rows.map((r) => [r.dataset_id, r.name])).toEqual([
      ["on000001", "trailing space"],
      ["on000002", "both ends"],
      ["on000003", "clean"],
      ["on000004", "inner  spaces stay"],
      ["on000005", "no-break space edges"],
      ["on000006", "byte order mark"],
      ["on000007", "controls"],
      ["on004256", "Encoding of Sound Source Elevation in Human Cortex"],
    ]);
    expect(rows.find((r) => r.dataset_id === "on000003")?.updated_at).toBe("2020-01-01 00:00:00");
    // The point of the issue: no stored name starts with whitespace, so none sorts ahead of a title.
    const sorted = d.query<{ name: string }, []>("SELECT name FROM datasets ORDER BY name").all();
    expect(sorted.every((r) => r.name === r.name.trim())).toBe(true);
    d.close();
  });

  test("is idempotent", () => {
    const d = dbBeforeTarget();
    d.run("INSERT INTO datasets (dataset_id, name, owner_user_id) VALUES ('on000001', ' x ', 1)");
    const sql = readFileSync(join(MIGRATIONS_DIR, TARGET), "utf-8");
    d.exec(sql);
    d.exec(sql);
    expect(d.query<{ name: string }, []>("SELECT name FROM datasets").get()?.name).toBe("x");
    d.close();
  });
});

describe("the writers trim", () => {
  test("POST /admin/datasets/import stores and answers the trimmed name", async () => {
    await seedAdmin();
    await withGitHub(async () => {
      const res = await request(
        adminApp(),
        "/admin/datasets/import",
        {
          dataset_id: "on004256",
          name: " Encoding of Sound Source Elevation in Human Cortex ",
          source: "openneuro",
          source_id: "ds004256",
        },
        "production",
        "test-pat-for-the-stand-in",
      );
      expect(res.status).toBe(201);
      expect(((await res.json()) as { name: string }).name).toBe(
        "Encoding of Sound Source Elevation in Human Cortex",
      );
    });
    expect(names().all()).toEqual([
      { dataset_id: "on004256", name: "Encoding of Sound Source Elevation in Human Cortex" },
    ]);
  });

  test("POST /admin/datasets/import refuses a name that is only whitespace", async () => {
    await seedAdmin();
    const res = await request(
      adminApp(),
      "/admin/datasets/import",
      { dataset_id: "on004256", name: "   ", source: "openneuro", source_id: "ds004256" },
      "production",
    );
    expect(res.status).toBe(400);
    expect(names().all()).toEqual([]);
  });

  test("POST /admin/datasets/exemplar stores the trimmed name", async () => {
    await seedAdmin();
    await withGitHub(async () => {
      const res = await request(
        adminApp(),
        "/admin/datasets/exemplar",
        { dataset_id: "xx099900", source_id: "nm000132", name: "  Padded exemplar \n" },
        "development",
        "test-pat-for-the-stand-in",
      );
      expect(res.status).toBe(201);
    });
    expect(names().all()).toEqual([{ dataset_id: "xx099900", name: "Padded exemplar" }]);
  });

  test("writeDatasetCatalogFields trims the enriched title and keeps the old name for a blank one", async () => {
    db.run("INSERT INTO datasets (dataset_id, name, owner_user_id) VALUES ('on000001', 'old', 1)");
    await writeDatasetCatalogFields(realD1(db), "on000001", { name: "  A polished title " });
    expect(names().all()).toEqual([{ dataset_id: "on000001", name: "A polished title" }]);
    await writeDatasetCatalogFields(realD1(db), "on000001", { name: "   " });
    expect(names().all()).toEqual([{ dataset_id: "on000001", name: "A polished title" }]);
  });
});

describe("POST /datasets", () => {
  function datasetsApp(): Hono<{ Bindings: Bindings; Variables: Variables }> {
    const app = new Hono<{ Bindings: Bindings; Variables: Variables }>();
    app.route("/datasets", datasetRoutes);
    return app;
  }
  const create = (body: Record<string, unknown>) =>
    // No GitHub credential on purpose: the request stops at the token lookup and never reaches a network.
    request(datasetsApp(), "/datasets", body, "test");

  // With nothing configured a request that passes the gates dies at the first external boundary (the
  // GitHub token lookup), AFTER the claim INSERT has committed, so the row is there to be read: the same
  // technique dataset-create-explicit-id.test.ts documents. Assert the TABLE, not the status.
  test("the claim INSERT stores the trimmed name", async () => {
    await seedAdmin();
    await create({ name: "  Padded upload \t" });
    const stored = db
      .query<{ name: string }, []>("SELECT name FROM datasets")
      .all()
      .map((r) => r.name);
    expect(stored).toEqual(["Padded upload"]);
  });

  test("a whitespace-only name is refused as a missing one", async () => {
    await seedAdmin();
    const res = await create({ name: "    " });
    expect(res.status).toBe(400);
    expect(names().all()).toEqual([]);
  });

  describe("name dedup compares trimmed values", () => {
    /**
     * A resumable dataset: private, no DOI, no versions, a repo, owned by the admin. It is a sandbox row
     * because a non-production worker forces every create to sandbox, and dedup matches on is_sandbox.
     */
    function seedIncomplete(adminId: number, name: string): void {
      db.run(
        `INSERT INTO datasets (dataset_id, name, owner_user_id, is_sandbox, visibility, github_repo)
         VALUES ('xx090001', ?, ?, 1, 'private', 'nemarDatasets/xx090001')`,
        [name, adminId],
      );
    }

    test("a padded request resumes the clean row instead of claiming a second", async () => {
      const adminId = await seedAdmin();
      seedIncomplete(adminId, "fixture");
      await create({ name: " fixture " });
      expect(names().all().length).toBe(1);
    });

    test("a clean request resumes a row stored with padding, before the backfill runs", async () => {
      const adminId = await seedAdmin();
      seedIncomplete(adminId, " fixture ");
      await create({ name: "fixture" });
      expect(names().all().length).toBe(1);
    });

    test("a row stored with an edge no-break space or byte order mark is matched too", async () => {
      const adminId = await seedAdmin();
      seedIncomplete(adminId, "\u00a0\ufefffixture\u00a0");
      await create({ name: "fixture" });
      expect(names().all().length).toBe(1);
    });

    test("a different name still claims a new row (the control)", async () => {
      const adminId = await seedAdmin();
      seedIncomplete(adminId, "fixture");
      await create({ name: "another" });
      expect(names().all().length).toBe(2);
    });
  });
});
