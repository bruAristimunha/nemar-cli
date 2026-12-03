/**
 * Handles are validated before they become part of a GitHub API path.
 *
 * `addCollaborator` and `removeCollaborator` throw before any request when the
 * handle cannot be a GitHub login, encode the path segment, and still accept a
 * legacy stored handle with a doubled hyphen. The admin edit refuses a
 * malformed `github_username` through the real `parseAdminUserEdit`.
 *
 * GitHub is a local `Bun.serve()` reached through NEMAR_GITHUB_API_URL; nothing
 * here reaches api.github.com.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { parseAdminUserEdit } from "../src/services/admin-user-edit";
import {
  addCollaborator,
  addCollaboratorToAllRepos,
  removeCollaborator,
  removeCollaboratorFromAllRepos,
} from "../src/services/github";

let server: ReturnType<typeof Bun.serve>;
let requests: { method: string; path: string }[];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      requests.push({ method: req.method, path: new URL(req.url).pathname });
      return new Response(null, { status: 204 });
    },
  });
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL =
    `http://localhost:${server.port}`;
});

afterAll(() => {
  (globalThis as { NEMAR_GITHUB_API_URL?: string }).NEMAR_GITHUB_API_URL = undefined;
  server.stop(true);
});

beforeEach(() => {
  requests = [];
});

const BAD_HANDLES = [
  "../user",
  "a/b",
  "x?y",
  "x#y",
  "%2e%2e",
  "..%2fuser",
  "o".repeat(40),
  "with space",
  "",
];

describe("collaborator calls refuse a malformed handle before any request", () => {
  for (const handle of BAD_HANDLES) {
    test(`addCollaborator(${JSON.stringify(handle)})`, async () => {
      await expect(addCollaborator("nm099999", handle, "push", "tok")).rejects.toThrow(
        "Invalid GitHub username",
      );
      expect(requests).toHaveLength(0);
    });

    test(`removeCollaborator(${JSON.stringify(handle)})`, async () => {
      await expect(removeCollaborator("nm099999", handle, "tok")).rejects.toThrow(
        "Invalid GitHub username",
      );
      expect(requests).toHaveLength(0);
    });
  }

  for (const handle of BAD_HANDLES) {
    test(`the bulk calls refuse ${JSON.stringify(handle)} before listing any repository`, async () => {
      await expect(addCollaboratorToAllRepos(handle, "tok")).rejects.toThrow(
        "Invalid GitHub username",
      );
      await expect(removeCollaboratorFromAllRepos(handle, "tok")).rejects.toThrow(
        "Invalid GitHub username",
      );
      expect(requests).toHaveLength(0);
    });
  }

  test("a well-formed handle, including a legacy doubled hyphen, reaches only its own path", async () => {
    expect(await addCollaborator("nm099999", "double--hyphen", "push", "tok")).toBe(true);
    expect(await removeCollaborator("nm099999", "Octocat", "tok")).toBe(true);
    expect(requests).toEqual([
      { method: "PUT", path: "/repos/nemarDatasets/nm099999/collaborators/double--hyphen" },
      { method: "DELETE", path: "/repos/nemarDatasets/nm099999/collaborators/Octocat" },
    ]);
  });
});

describe("the admin edit refuses a malformed github_username", () => {
  for (const handle of ["../user", "a/b", "x?y", "o".repeat(40), "double--hyphen", "-lead"]) {
    test(JSON.stringify(handle), () => {
      const out = parseAdminUserEdit({ github_username: handle }, true);
      expect(out).toMatchObject({ ok: false, status: 400, error: "invalid_github_username" });
    });
  }

  test("a well-formed handle, with a pasted @, is accepted and normalized", () => {
    expect(parseAdminUserEdit({ github_username: "@octocat" }, true)).toEqual({
      ok: true,
      patch: { github_username: "octocat" },
    });
  });
});
