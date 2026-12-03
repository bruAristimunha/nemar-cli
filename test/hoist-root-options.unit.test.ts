/**
 * hoistRootOptions (src/lib/argv-shadowing.ts, #1220): which root flags typed after a subcommand
 * move in front of it, and which tokens stay with the subcommand.
 *
 * The root here declares the same flags as the one in src/index.ts. The commands below it are a
 * small tree that has each shape the rewrite has to tell apart: a boolean the leaf owns
 * (`validate -v, --verbose`), a required value (`upload --name`), an optional value
 * (`list --since [date]`), a short boolean the leaf owns (`upload -y`), and a nested leaf under a
 * group (`admin users show`). test/subcommand-verbose-flag.test.ts drives the real CLI.
 *
 * CI TIER: unit-pure. Offline: it builds Commander trees in memory and runs nothing.
 */

import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { hoistRootOptions } from "../src/lib/argv-shadowing";

function tree(): Command {
  const root = new Command("nemar")
    .version("1.2.3", "-v, --version")
    .enablePositionalOptions()
    .option("--no-color")
    .option("--verbose")
    .option("--help-all")
    .option("--debug");
  const dataset = new Command("dataset");
  dataset.addCommand(new Command("list").option("--since [date]").option("--json"));
  dataset.addCommand(
    new Command("upload").argument("<path>").option("-n, --name <name>").option("-y, --yes"),
  );
  dataset.addCommand(new Command("validate").argument("[path]").option("-v, --verbose"));
  root.addCommand(dataset);
  const admin = new Command("admin");
  const users = new Command("users");
  users.addCommand(new Command("show").argument("<user>"));
  admin.addCommand(users);
  root.addCommand(admin);
  return root;
}

const cases: { name: string; argv: string[]; want: string[] }[] = [
  // The existing cases.
  { name: "root -v alone", argv: ["-v"], want: ["-v"] },
  { name: "no subcommand", argv: ["--verbose"], want: ["--verbose"] },
  {
    name: "root -v after a leaf without -v moves",
    argv: ["dataset", "list", "-v"],
    want: ["-v", "dataset", "list"],
  },
  {
    name: "the leaf's own -v stays",
    argv: ["dataset", "validate", "-v", "./x"],
    want: ["dataset", "validate", "-v", "./x"],
  },
  {
    name: "the leaf's own --verbose stays",
    argv: ["dataset", "validate", "./x", "--verbose"],
    want: ["dataset", "validate", "./x", "--verbose"],
  },
  {
    name: "--version after a leaf that owns only -v moves",
    argv: ["dataset", "validate", "--version"],
    want: ["--version", "dataset", "validate"],
  },
  {
    name: "a root flag before the subcommand stays",
    argv: ["--verbose", "dataset", "validate", "./x"],
    want: ["--verbose", "dataset", "validate", "./x"],
  },
  // Values of the chain's own options.
  {
    name: "--name -v: -v is the name",
    argv: ["dataset", "upload", "./x", "--name", "-v"],
    want: ["dataset", "upload", "./x", "--name", "-v"],
  },
  {
    name: "--name --verbose: --verbose is the name",
    argv: ["dataset", "upload", "./x", "--name", "--verbose"],
    want: ["dataset", "upload", "./x", "--name", "--verbose"],
  },
  {
    name: "-n -v: the short spelling takes its value too",
    argv: ["dataset", "upload", "./x", "-n", "-v"],
    want: ["dataset", "upload", "./x", "-n", "-v"],
  },
  {
    name: "--name=-v carries its value, so a later --verbose moves",
    argv: ["dataset", "upload", "./x", "--name=-v", "--verbose"],
    want: ["--verbose", "dataset", "upload", "./x", "--name=-v"],
  },
  {
    name: "an optional value takes a value-looking token",
    argv: ["dataset", "list", "--since", "2026-01-01", "--debug"],
    want: ["--debug", "dataset", "list", "--since", "2026-01-01"],
  },
  {
    name: "an optional value does not take a flag-looking token",
    argv: ["dataset", "list", "--since", "-v"],
    want: ["-v", "dataset", "list", "--since"],
  },
  // `--` ends options.
  {
    name: "list -- -v: after -- nothing moves",
    argv: ["dataset", "list", "--", "-v"],
    want: ["dataset", "list", "--", "-v"],
  },
  {
    name: "a root flag before -- moves, the one after stays",
    argv: ["dataset", "list", "--json", "--debug", "--", "--debug"],
    want: ["--debug", "dataset", "list", "--json", "--", "--debug"],
  },
  // Short-flag clusters.
  {
    name: "-vy after a leaf that declares neither letter is split",
    argv: ["dataset", "list", "-vy"],
    want: ["-v", "dataset", "list", "-y"],
  },
  {
    name: "upload -vy: the leading root -v is peeled off, -y stays",
    argv: ["dataset", "upload", "./x", "-vy"],
    want: ["-v", "dataset", "upload", "./x", "-y"],
  },
  {
    name: "upload -yv: no leading root letter, the cluster stays whole",
    argv: ["dataset", "upload", "./x", "-yv"],
    want: ["dataset", "upload", "./x", "-yv"],
  },
  {
    name: "-yv after a leaf that declares -v is left to the leaf",
    argv: ["dataset", "validate", "-yv"],
    want: ["dataset", "validate", "-yv"],
  },
  {
    name: "a cluster without a root letter is left alone",
    argv: ["dataset", "list", "-ab"],
    want: ["dataset", "list", "-ab"],
  },
  // Nested leaf and the other globals.
  {
    name: "admin users show <user> --debug",
    argv: ["admin", "users", "show", "alice", "--debug"],
    want: ["--debug", "admin", "users", "show", "alice"],
  },
  {
    name: "a root flag between group and leaf moves",
    argv: ["admin", "--no-color", "users", "show", "alice"],
    want: ["--no-color", "admin", "users", "show", "alice"],
  },
  {
    name: "--debug and --no-color after a subcommand move, in order",
    argv: ["dataset", "upload", "./x", "--debug", "-y", "--no-color"],
    want: ["--debug", "--no-color", "dataset", "upload", "./x", "-y"],
  },
  {
    name: "a --flag=value spelling of a root flag stays",
    argv: ["dataset", "list", "--version=2.0.0"],
    want: ["dataset", "list", "--version=2.0.0"],
  },
];

describe("hoistRootOptions", () => {
  for (const c of cases) {
    test(c.name, () => {
      expect(hoistRootOptions(tree(), c.argv)).toEqual(c.want);
    });
  }

  test("an argv with nothing to move is returned as is", () => {
    const argv = ["dataset", "validate", "-v"];
    expect(hoistRootOptions(tree(), argv)).toBe(argv);
  });
});
