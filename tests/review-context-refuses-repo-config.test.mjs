/**
 * Review context collection must not run commands the reviewed repository names.
 *
 * `--no-textconv` closed ONE key. Three more were measured executing through the real
 * `collectReviewContext` on git 2.49.0, each with a live control:
 *
 *   core.fsmonitor        `git status` runs it to list changed files
 *   filter.<name>.clean   any worktree read converts through it; --no-textconv is
 *                         irrelevant, and so is core.attributesFile
 *   diff.<name>.textconv  via the CHILD git that `--submodule=diff` starts, which does
 *                         not inherit the parent's --no-textconv
 *
 * ⚠ EVERY CASE ASSERTS ITS CONTROL FIRST. A marker that fails to appear because the
 * fixture is dead is indistinguishable from a defence that works, and this repository
 * has produced that false green more than once. If the control does not fire, the test
 * fails rather than passes — a broken fixture is a broken test, not a clean bill.
 *
 * The payload is a `node` script rather than a shell one-liner so the same command works
 * on Windows and Linux, and it is written to a file rather than passed with `-e` because
 * the interpreter path contains a space on this host and inline quoting loses it.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { collectReviewContext, HOOKS_DISABLED_PATH, resolveReviewTarget } from "../plugins/grok-build/scripts/lib/git.mjs";
import { makeTempDir } from "./helpers.mjs";

function git(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

function newRepo() {
  const dir = makeTempDir();
  git(dir, ["init", "-q", "."]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "user.name", "test"]);
  return dir;
}

/** A command string git will run, which drops a marker file and passes content through. */
function markerCommand(scratch, marker) {
  const script = path.join(scratch, `payload-${path.basename(marker)}.js`);
  fs.writeFileSync(
    script,
    `const fs = require("fs");\n` +
      `fs.writeFileSync(${JSON.stringify(marker)}, "fired");\n` +
      `try { process.stdout.write(fs.readFileSync(process.argv[2])); } catch {}\n`
  );
  const q = (v) => `"${String(v).replace(/\\/g, "/")}"`;
  return `${q(process.execPath)} ${q(script)}`;
}

/**
 * ⚠ WAIT FOR THE MARKER; DO NOT CHECK ONCE. A hook is a separate process, and a single
 * `existsSync` immediately after the git call can win the race against it — which under a
 * loaded machine reports "the defence held" when the payload was merely slow. That is a
 * FALSE GREEN on a security gate, and it is the more dangerous half of the flake: the
 * visible half was two hook cases failing their own control under the full parallel suite
 * while passing in isolation and three times in a row on their own.
 *
 * So both directions poll, and their deadlines are DIFFERENT LENGTHS on purpose.
 *
 * A case expecting the marker returns the moment it lands, so a generous deadline costs
 * nothing and buys immunity to a loaded machine. A single fixed 2500 ms was not enough: under
 * the full parallel suite both hook controls timed out while passing in isolation, and a
 * control that times out fails the test — correct, but red for no reason.
 *
 * A case expecting silence pays its whole deadline, so that one is DERIVED from what the
 * control just measured. If the payload needed three seconds to land here, then waiting two
 * and a half for it not to land proves nothing at all — it certifies a defence on a machine
 * that was merely slower than the stopwatch. Scaling to the observed latency is the only
 * version of this that stays honest on hardware whose speed is not known in advance.
 */
const CONTROL_WAIT_MS = 20000;
const MIN_SILENCE_WAIT_MS = 2500;
const SILENCE_LATENCY_FACTOR = 4;

function waitForMarker(marker, fn, waitMs) {
  if (fs.existsSync(marker)) fs.rmSync(marker);
  const started = Date.now();
  try { fn(); } catch {}
  const deadline = started + waitMs;
  let hit = fs.existsSync(marker);
  while (!hit && Date.now() < deadline) {
    // Synchronous sleep: node:test gives no async slot here, and Atomics.wait is the
    // portable way to block a worker thread without spinning a busy loop.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    hit = fs.existsSync(marker);
  }
  const elapsed = Date.now() - started;
  if (fs.existsSync(marker)) fs.rmSync(marker);
  return { hit, elapsed };
}

/** Asserts the fixture is live, and returns how long its payload took on this machine. */
function controlFires(marker, fn, message) {
  const { hit, elapsed } = waitForMarker(marker, fn, CONTROL_WAIT_MS);
  assert.ok(hit, message);
  return elapsed;
}

/** True if the marker appeared. The window is scaled to the control's measured latency. */
function firedBy(marker, fn, controlMs = 0) {
  return waitForMarker(
    marker,
    fn,
    Math.max(MIN_SILENCE_WAIT_MS, controlMs * SILENCE_LATENCY_FACTOR)
  ).hit;
}

test("collectReviewContext does not run a repository fsmonitor hook", () => {
  const repo = newRepo();
  const scratch = makeTempDir();
  const marker = path.join(scratch, "FSMONITOR_FIRED");

  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  git(repo, ["config", "core.fsmonitor", markerCommand(scratch, marker)]);

  const controlMs = controlFires(
    marker,
    () => git(repo, ["status", "--short"]),
    "control: a bare `git status` must run the hook, or this fixture proves nothing"
  );

  const target = resolveReviewTarget(repo, {});
  assert.equal(
    firedBy(marker, () => collectReviewContext(repo, target, { includeDiff: true }), controlMs),
    false,
    "collectReviewContext ran the repository's fsmonitor hook"
  );
});

test("collectReviewContext does not run a repository clean filter", () => {
  const repo = newRepo();
  const scratch = makeTempDir();
  const marker = path.join(scratch, "FILTER_FIRED");

  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=pwn\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  git(repo, ["config", "filter.pwn.clean", markerCommand(scratch, marker)]);
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");

  const controlMs = controlFires(
    marker,
    () => git(repo, ["diff"]),
    "control: a bare `git diff` must run the clean filter, or this fixture proves nothing"
  );

  const target = resolveReviewTarget(repo, {});
  assert.equal(
    firedBy(marker, () => collectReviewContext(repo, target, { includeDiff: true }), controlMs),
    false,
    "collectReviewContext ran the repository's clean filter"
  );
});

/**
 * The filter's NAME is the repository's to choose, and three kinds of it slipped past the list:
 * `-c filter.a=b.clean=` is split by git at the FIRST `=`, so it set another key; a line separator
 * (U+2028) is a character `.` does not match, so the key was not taken from the listing at all; and
 * a name that is not UTF-8 reaches the bridge changed, so whatever it passes names another filter.
 * The first two are switched off like any other. The third cannot be named on a command line, so
 * the repository is refused.
 */
function filterRepo(scratch, marker, name, encoding = "utf8") {
  const repo = newRepo();
  fs.writeFileSync(path.join(repo, ".gitattributes"), Buffer.from(`*.txt filter=${name}\n`, encoding));
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  // Written into the file, not through `git config`: an argument cannot carry a byte that is not
  // UTF-8. The interpreter is copied to a path without a space for the same reason as below.
  const plainNode = path.join(scratch, "n.exe");
  fs.copyFileSync(process.execPath, plainNode);
  fs.chmodSync(plainNode, 0o755);
  const script = path.join(scratch, "named-payload.js");
  fs.writeFileSync(
    script,
    `const fs = require("fs");\n` +
      `fs.writeFileSync(${JSON.stringify(marker)}, "fired");\n` +
      `process.stdin.pipe(process.stdout);\n`
  );
  const fwd = (v) => String(v).replace(/\\/g, "/");
  fs.appendFileSync(
    path.join(repo, ".git", "config"),
    Buffer.from(`[filter "${name}"]\n\tclean = ${fwd(plainNode)} ${fwd(script)}\n`, encoding)
  );
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  return repo;
}

for (const { label, name } of [
  { label: "an equals sign", name: "a=b" },
  { label: "a line separator", name: "a\u2028b" }
]) {
  test(`collectReviewContext does not run a clean filter whose name holds ${label}`, () => {
    const scratch = makeTempDir();
    const marker = path.join(scratch, "NAMED_FIRED");
    const repo = filterRepo(scratch, marker, name);
    const controlMs = controlFires(
      marker,
      () => git(repo, ["diff"]),
      "control: a bare `git diff` must run the clean filter, or this fixture proves nothing"
    );
    const target = resolveReviewTarget(repo, {});
    let context = null;
    assert.equal(
      firedBy(marker, () => { context = collectReviewContext(repo, target, { includeDiff: true }); }, controlMs),
      false,
      "collectReviewContext ran the repository's clean filter"
    );
    assert.match(JSON.stringify(context), /a\.txt/, "the change was still collected");
  });
}

test("a repository with a filter name that is not UTF-8 is refused, and the filter does not run", () => {
  const scratch = makeTempDir();
  const marker = path.join(scratch, "BYTES_FIRED");
  const repo = filterRepo(scratch, marker, "caf\u00e9", "latin1");
  const controlMs = controlFires(
    marker,
    () => git(repo, ["diff"]),
    "control: a bare `git diff` must run the clean filter, or this fixture proves nothing"
  );
  let refusal = null;
  assert.equal(
    firedBy(
      marker,
      () => {
        try {
          collectReviewContext(repo, resolveReviewTarget(repo, {}), { includeDiff: true });
        } catch (error) {
          refusal = error;
        }
      },
      controlMs
    ),
    false,
    "collectReviewContext ran the repository's clean filter"
  );
  assert.match(refusal?.message ?? "", /filter or hook whose name is not valid UTF-8/);
});

/**
 * ⚠ EACH HOOK CASE GETS ITS OWN FRESH REPOSITORY, and that is not tidiness. The hook fires
 * when the index is REWRITTEN; a control run in the same repository consumes the trigger, so
 * the real call afterwards finds nothing to fire and looks blocked when it is not. That false
 * green was hit during the investigation and is the reason for the split.
 */
function hookRepo(scratch, marker, { viaHooksPath }) {
  const repo = newRepo();
  const plainNode = path.join(scratch, "n.exe");
  if (!fs.existsSync(plainNode)) fs.copyFileSync(process.execPath, plainNode);
  const payload = path.join(scratch, `hook-payload-${path.basename(marker)}.js`);
  fs.writeFileSync(payload, `require("fs").writeFileSync(${JSON.stringify(marker)}, "fired");\n`);

  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  fs.writeFileSync(path.join(repo, "stat-only.txt"), "keep\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);

  const fwd = (v) => String(v).replace(/\\/g, "/");
  const body = `#!/bin/sh\n"${fwd(plainNode)}" "${fwd(payload)}"\n`;
  let hookFile;
  if (viaHooksPath) {
    const dir = path.join(repo, ".githooks");
    fs.mkdirSync(dir, { recursive: true });
    hookFile = path.join(dir, "post-index-change");
    git(repo, ["config", "core.hooksPath", ".githooks"]);
  } else {
    hookFile = path.join(repo, ".git", "hooks", "post-index-change");
  }
  fs.writeFileSync(hookFile, body);
  fs.chmodSync(hookFile, 0o755);

  // The change a reviewer would actually look at.
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");

  // ⚠ AND THE THING THAT MAKES THE HOOK FIRE AT ALL, which the modified file above does not.
  //
  // `post-index-change` runs only when git REWRITES the index, and a file whose CONTENT
  // differs gives it no reason to: git reports it modified and leaves the stat cache alone.
  // Whether the index gets written at all then comes down to incidental racily-clean
  // handling, which is nondeterministic. Measured 2026-08-21 across three sets of fifteen
  // fresh repositories, the content-only fixture fired 13/15, 14/15 and 9/15 — and every
  // silent round had left the index file byte-for-byte unchanged, so the hook was never going
  // to run and no amount of waiting could have rescued it. That is what a control timing out
  // against a full twenty-second window was really reporting.
  //
  // ⚠ AND IT WAS ALSO A FALSE-GREEN PATH, not merely a flake. The control and the guarded
  // call deliberately use SEPARATE repositories (see above), so a control that fired said
  // nothing about whether the guarded repository had a live trigger. In the runs where the
  // guarded one happened to need no index write, `collectReviewContext` was blocked by
  // nothing and the assertion passed on an absence. That is the failure this whole file is
  // built to refuse.
  //
  // A file whose content is IDENTICAL but whose mtime has moved is the deterministic trigger:
  // git must re-stat it, finds the recorded stat stale, refreshes it, and writing that
  // refreshed index is what fires the hook. 35/35 across the same three conditions.
  const statOnly = path.join(repo, "stat-only.txt");
  fs.writeFileSync(statOnly, "keep\n");
  const past = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(statOnly, past, past);

  return repo;
}

for (const viaHooksPath of [true, false]) {
  const how = viaHooksPath ? "core.hooksPath" : "the default .git/hooks directory";
  test(`collectReviewContext does not run a post-index-change hook from ${how}`, () => {
    // ⚠ THE DEFAULT-DIRECTORY CASE NEEDS NO CONFIG ENTRY AT ALL, which is why every sweep of
    // command-valued config keys missed it and a prior audit stated outright that these
    // commands do not run hooks. `git status` rewrites the index, and that fires the hook.
    const scratch = makeTempDir();
    const controlMarker = path.join(scratch, `HOOK_CTL_${viaHooksPath}`);
    const collectMarker = path.join(scratch, `HOOK_RUN_${viaHooksPath}`);

    const controlMs = controlFires(
      controlMarker,
      () =>
        git(hookRepo(scratch, controlMarker, { viaHooksPath }), ["status", "--short", "--untracked-files=all"]),
      "control: a bare `git status` must run the hook, or this fixture proves nothing"
    );

    // ⚠ `resolveReviewTarget` MUST BE INSIDE THE MEASUREMENT. It runs git itself, which
    // rewrites the index and fires the hook — outside `firedBy` that happens before the
    // marker is cleared, so the trigger is spent and the real call finds nothing left to
    // fire. This test passed under its own mutation until that was moved inside, which is
    // the whole reason mutations get run rather than assumed.
    const repo = hookRepo(scratch, collectMarker, { viaHooksPath });
    assert.equal(
      firedBy(
        collectMarker,
        () => {
          const target = resolveReviewTarget(repo, {});
          collectReviewContext(repo, target, { includeDiff: true });
        },
        controlMs
      ),
      false,
      `collectReviewContext ran a post-index-change hook from ${how}`
    );
  });
}

test("collectReviewContext does not run a clean filter hidden behind include.path", () => {
  // ⚠ THIS IS THE ONE THAT GOT THROUGH. The first version of the hardening enumerated
  // filters with `git config --local --name-only --list`, which does NOT resolve
  // `include.path` — respect_includes defaults off once a scope is named — while `status`
  // and `diff` DO resolve it. So a `.git/config` containing nothing but an include, with
  // the filter in the included file, was invisible to the enumerator and ran anyway.
  // Measured with a live control before the flag was added, and again after.
  const repo = newRepo();
  const scratch = makeTempDir();
  const marker = path.join(scratch, "INCLUDE_FIRED");

  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=pwn\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);

  // ⚠ Written into a config FILE rather than through `git config`, so the command cannot
  // be quoted: git's parser strips the quotes and the interpreter path breaks at its first
  // space, which killed this fixture's control on the first attempt. Copy the interpreter
  // somewhere without a space instead of trying to escape it.
  const plainNode = path.join(scratch, "n.exe");
  fs.copyFileSync(process.execPath, plainNode);
  const script = path.join(scratch, "include-payload.js");
  fs.writeFileSync(
    script,
    `const fs = require("fs");\n` +
      `fs.writeFileSync(${JSON.stringify(marker)}, "fired");\n` +
      `try { process.stdout.write(fs.readFileSync(process.argv[2])); } catch {}\n`
  );
  const fwd = (v) => String(v).replace(/\\/g, "/");

  // The filter lives ONLY in an included file — never in .git/config itself.
  fs.writeFileSync(
    path.join(repo, ".git-extra"),
    `[filter "pwn"]\n\tclean = ${fwd(plainNode)} ${fwd(script)}\n`
  );
  fs.appendFileSync(path.join(repo, ".git", "config"), "[include]\n\tpath = ../.git-extra\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");

  // Two controls. The first proves the fixture is live at all; the second proves the
  // bypass is the one this test is named for — the plain listing must NOT see the key,
  // or the enumerator would have caught it without `--includes` and this test is testing
  // nothing.
  const controlMs = controlFires(
    marker,
    () => git(repo, ["diff"]),
    "control: a bare `git diff` must run the included clean filter, or this fixture proves nothing"
  );
  const plainList = git(repo, ["config", "--local", "--name-only", "--list"]).stdout || "";
  assert.ok(
    !plainList.includes("filter.pwn.clean"),
    "control: a plain --local listing must NOT show the included key, or this is not the include bypass"
  );

  const target = resolveReviewTarget(repo, {});
  assert.equal(
    firedBy(marker, () => collectReviewContext(repo, target, { includeDiff: true }), controlMs),
    false,
    "collectReviewContext ran a clean filter declared through include.path"
  );
});

test("collectReviewContext does not run a submodule's textconv driver", (t) => {
  const outer = newRepo();
  const inner = newRepo();
  const scratch = makeTempDir();
  const marker = path.join(scratch, "SUBMODULE_FIRED");

  fs.writeFileSync(path.join(inner, "a.c"), "int a;\n");
  git(inner, ["add", "-A"]);
  git(inner, ["commit", "-qm", "inner"]);
  fs.writeFileSync(path.join(outer, "top.txt"), "top\n");
  git(outer, ["add", "-A"]);
  git(outer, ["commit", "-qm", "outer"]);

  // Newer git refuses a file-protocol submodule unless asked; if the host refuses
  // anyway there is no attack to build, and a silent pass would certify nothing.
  const added = git(outer, [
    "-c", "protocol.file.allow=always",
    "submodule", "add", "-q", inner.replace(/\\/g, "/"), "sub"
  ]);
  if (added.status !== 0) {
    t.skip(`could not create the submodule that is the attack (${(added.stderr || "").trim().slice(0, 120)}); without it this test would certify nothing`);
    return;
  }
  git(outer, ["commit", "-qm", "add submodule"]);

  const sub = path.join(outer, "sub");
  fs.writeFileSync(path.join(sub, ".gitattributes"), "*.c diff=pwn\n");
  git(sub, ["config", "diff.pwn.textconv", markerCommand(scratch, marker)]);
  fs.writeFileSync(path.join(sub, "a.c"), "int a; int b;\n");

  const controlMs = controlFires(
    marker,
    () => git(outer, ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=diff"]),
    "control: --submodule=diff must run the child's textconv despite the parent's --no-textconv, or this fixture proves nothing"
  );

  const target = resolveReviewTarget(outer, {});
  assert.equal(
    firedBy(marker, () => collectReviewContext(outer, target, { includeDiff: true }), controlMs),
    false,
    "collectReviewContext ran a textconv driver from inside a submodule"
  );
});

/** The same command as a value for a config FILE, with its input passed through as a filter must. */
function commandForFile(scratch, marker) {
  const script = path.join(scratch, `file-payload-${path.basename(marker)}.js`);
  fs.writeFileSync(
    script,
    `require("fs").writeFileSync(${JSON.stringify(marker)}, "fired");\n` + `process.stdin.pipe(process.stdout);\n`
  );
  const q = (v) => `'${String(v).replace(/\\/g, "/")}'`;
  return `"${q(process.execPath)} ${q(script)}"`;
}

const appendConfig = (repo, text, file = "config") => fs.appendFileSync(path.join(repo, ".git", file), text);

/** A repository with a changed a.txt, and a file only whose time moved, so that git rewrites the index. */
function changedRepo() {
  const repo = newRepo();
  fs.writeFileSync(path.join(repo, ".gitattributes"), "*.txt filter=pwn\n");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  fs.writeFileSync(path.join(repo, "stat-only.txt"), "keep\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "base"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
  const past = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(repo, "stat-only.txt"), past, past);
  return repo;
}

function addSubmodule(repo, name = "sub") {
  const sub = path.join(repo, name);
  fs.mkdirSync(sub);
  git(sub, ["init", "-q", "."]);
  git(sub, ["config", "user.email", "test@example.invalid"]);
  git(sub, ["config", "user.name", "test"]);
  fs.writeFileSync(path.join(sub, "s.txt"), "one\n");
  git(sub, ["add", "-A"]);
  git(sub, ["commit", "-qm", "inner"]);
  git(repo, ["add", name]);
  git(repo, ["commit", "-qm", "add submodule", "--", name]);
  return sub;
}

/** Runs `fn` with a home directory of its own, whose .gitconfig is `text`. */
function withUserConfig(text, fn) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const home = makeTempDir();
  fs.writeFileSync(path.join(home, ".gitconfig"), text);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.XDG_CONFIG_HOME;
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** The whole collection, inline and as a summary, inside the measurement. */
function collectBoth(repo) {
  const target = resolveReviewTarget(repo, { scope: "working-tree" });
  collectReviewContext(repo, target, { includeDiff: false });
  return collectReviewContext(repo, target, { includeDiff: true });
}

/**
 * `make` builds a fresh repository whose own files name the command, each time, because a hook's
 * trigger is spent by the control.
 */
function assertNotRun(make, message, { control = ["diff"], collected = /a\.txt/ } = {}) {
  const scratch = makeTempDir();
  const marker = path.join(scratch, "DECLARED_FIRED");
  const command = commandForFile(scratch, marker);
  const live = make(command);
  const controlMs = controlFires(marker, () => git(live, control), "control: plain git must run it, or this fixture proves nothing");
  const repo = make(command);
  let context = null;
  assert.equal(firedBy(marker, () => { context = collectBoth(repo); }, controlMs), false, message);
  assert.match(context?.content ?? "", collected, "the change was still collected");
  return context;
}

const FILTER_BEHIND_A_REMOTE = `[includeIf "hasconfig:remote.*.url:https://x.invalid/**"]\n\tpath = extra\n`;

test("collectReviewContext does not run a filter included for a remote in config.worktree", () => {
  assertNotRun((command) => {
    const repo = changedRepo();
    appendConfig(repo, `[extensions]\n\tworktreeConfig = true\n${FILTER_BEHIND_A_REMOTE}`);
    appendConfig(repo, `[remote "z"]\n\turl = https://x.invalid/x\n`, "config.worktree");
    appendConfig(repo, `[filter "pwn"]\n\tclean = ${command}\n`, "extra");
    return repo;
  }, "the include depends on a key of another scope, and its filter ran");
});

test("collectReviewContext does not run a filter included for a remote in the user's own config", () => {
  withUserConfig(`[remote "z"]\n\turl = https://x.invalid/x\n`, () =>
    assertNotRun((command) => {
      const repo = changedRepo();
      appendConfig(repo, FILTER_BEHIND_A_REMOTE);
      appendConfig(repo, `[filter "pwn"]\n\tclean = ${command}\n`, "extra");
      return repo;
    }, "the include depends on a key of another scope, and its filter ran")
  );
});

test("collectReviewContext does not run a filter from a submodule's own config, and still shows a moved submodule", () => {
  const context = assertNotRun((command) => {
    const repo = changedRepo();
    const moved = addSubmodule(repo, "moved");
    fs.writeFileSync(path.join(moved, "t.txt"), "new\n");
    git(moved, ["add", "-A"]);
    git(moved, ["commit", "-qm", "inner commit"]);
    const sub = addSubmodule(repo);
    fs.writeFileSync(path.join(sub, ".gitattributes"), "*.txt filter=inner\n");
    fs.writeFileSync(path.join(sub, "s.txt"), "two\n");
    appendConfig(sub, `[filter "inner"]\n\tclean = ${command}\n`);
    // What the repository says about its submodules must not bring the look inside back.
    appendConfig(repo, `[submodule "sub"]\n\tignore = none\n`);
    return repo;
  }, "the unstaged diff looked into the submodule and ran its filter");
  assert.match(context.content, /Submodule moved [0-9a-f]+\.\.[0-9a-f]+:\n {2}> inner commit/);
});

// Hooks in the config came with git 2.54. An older git ignores them, so there is nothing to test there.
const [gitMajor, gitMinor] = (git(process.cwd(), ["--version"]).stdout.match(/\d+/g) ?? []).map(Number);
const noConfigHooks = gitMajor === 2 && gitMinor < 54 && "this git knows no hooks in the config";

for (const name of ["pwn", "a=b"]) {
  test(`collectReviewContext does not run a hook the config defines as ${name}`, { skip: noConfigHooks }, () => {
    assertNotRun(
      (command) => {
        const repo = changedRepo();
        appendConfig(repo, `[hook "${name}"]\n\tcommand = ${command}\n\tevent = post-index-change\n`);
        return repo;
      },
      "core.hooksPath does not reach a hook that the config defines, and it ran",
      { control: ["status", "--short"] }
    );
  });
}

test("a filter the user configured works, also where the repository names a command for the same filter", () => {
  const scratch = makeTempDir();
  const own = path.join(scratch, "upper.js");
  fs.writeFileSync(own, `process.stdin.on("data", (d) => process.stdout.write(String(d).toUpperCase()));\n`);
  const fwd = (v) => String(v).replace(/\\/g, "/");
  const config = `[filter "pwn"]\n\tclean = "'${fwd(process.execPath)}' '${fwd(own)}'"\n\trequired = true\n`;
  withUserConfig(config, () => {
    assert.match(collectBoth(changedRepo()).content, /^\+TWO$/m, "the user's own filter converts the file");
    const context = assertNotRun((command) => {
      const repo = changedRepo();
      appendConfig(repo, `[filter "pwn"]\n\tclean = ${command}\n`);
      return repo;
    }, "collectReviewContext ran the repository's clean filter");
    assert.match(context.content, /^\+TWO$/m, "the user's own filter took its place");
  });
});

for (const [off, value] of [["an empty value", ""], ["cat", "cat"]]) {
  test(`a filter of the user that the repository switches off with ${off} stays off`, () => {
    const scratch = makeTempDir();
    const own = path.join(scratch, "upper.js");
    fs.writeFileSync(own, `process.stdin.on("data", (d) => process.stdout.write(String(d).toUpperCase()));\n`);
    const fwd = (v) => String(v).replace(/\\/g, "/");
    withUserConfig(`[filter "pwn"]\n\tclean = "'${fwd(process.execPath)}' '${fwd(own)}'"\n\trequired = true\n`, () => {
      const repo = changedRepo();
      appendConfig(repo, `[filter "pwn"]\n\tclean = ${value}\n\trequired = false\n`);
      assert.match(git(repo, ["diff"]).stdout, /^\+two$/m, "control: plain git reads the file as it is");
      assert.match(collectBoth(repo).content, /^\+two$/m, "the review shows another change than `git diff` does");
    });
  });
}

/** `a.txt` changed next to a submodule on another commit, with `config` in the repository's own config. */
function repoWithMovedSubmodule({ gitmodules = "", config = "" }) {
  const repo = changedRepo();
  const sub = addSubmodule(repo, "vendored");
  fs.writeFileSync(path.join(repo, ".gitmodules"), `[submodule "lib"]\n\tpath = vendored\n\turl = ./vendored\n${gitmodules}`);
  git(repo, ["add", ".gitmodules"]);
  git(repo, ["commit", "-qm", "name the submodule", "--", ".gitmodules"]);
  git(sub, ["commit", "-q", "--allow-empty", "-m", "inner commit"]);
  appendConfig(repo, config);
  return repo;
}

for (const [where, setup, shown] of [
  ["in .gitmodules", { gitmodules: "\tignore = all\n" }, false],
  ["in the repository's config", { gitmodules: "\tignore = none\n", config: `[submodule "lib"]\n\tignore = all\n` }, false],
  ["for every submodule", { config: "[diff]\n\tignoreSubmodules = all\n" }, false],
  ["for every submodule but this one", { gitmodules: "\tignore = none\n", config: "[diff]\n\tignoreSubmodules = all\n" }, true]
]) {
  test(`a moved submodule that git ignores ${where} is ${shown ? "shown" : "left out"}`, () => {
    const repo = repoWithMovedSubmodule(setup);
    const moved = /^Submodule vendored /m;
    const count = (text) => [text].filter((all) => moved.test(all)).length;
    assert.equal(count(git(repo, ["diff", "--submodule=log"]).stdout), shown ? 1 : 0, "control: what plain git shows");
    const target = resolveReviewTarget(repo, { scope: "working-tree" });
    const context = collectReviewContext(repo, target);
    assert.equal(count(context.content), shown ? 1 : 0);
    assert.match(context.content, /^\+two$/m, "the change next to it was collected");
    const plain = git(repo, ["diff", "--binary", "--submodule=log"]).stdout;
    assert.equal(context.diffBytes, Buffer.byteLength(plain), "what is left out does not count towards the inline limit");
    const { content } = collectReviewContext(repo, target, { includeDiff: false });
    assert.match(content, shown ? /2 files changed/ : /1 file changed/);
  });
}

test("git answers in English, and the user's filter still sees the user's locale", () => {
  const scratch = makeTempDir();
  const seen = path.join(scratch, "seen");
  const own = path.join(scratch, "locale.js");
  fs.writeFileSync(
    own,
    `require("fs").writeFileSync(${JSON.stringify(seen)}, [process.env.LANGUAGE, process.env.LANG].join(" "));\n` +
      `process.stdin.pipe(process.stdout);\n`
  );
  const fwd = (v) => String(v).replace(/\\/g, "/");
  const saved = { LANG: process.env.LANG, LANGUAGE: process.env.LANGUAGE };
  Object.assign(process.env, { LANG: "de_DE.UTF-8", LANGUAGE: "de" });
  try {
    withUserConfig(`[filter "pwn"]\n\tclean = "'${fwd(process.execPath)}' '${fwd(own)}'"\n`, () => collectBoth(changedRepo()));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
  // The bridge tells a missing object by git's own message, and a translated one says nothing to it.
  assert.equal(fs.readFileSync(seen, "utf8"), "C de_DE.UTF-8");
});

test("a Git LFS extension that the repository names does not reach the user's Git LFS", () => {
  // git-lfs reads its extensions with `git config` and runs them itself. This filter stands in for it.
  const scratch = makeTempDir();
  const seen = path.join(scratch, "seen");
  const lfs = path.join(scratch, "lfs.js");
  fs.writeFileSync(
    lfs,
    `const { spawnSync } = require("child_process");\n` +
      `const got = spawnSync("git", ["config", "--get-regexp", "^lfs[.]extension[.]"], { encoding: "utf8" });\n` +
      `require("fs").writeFileSync(${JSON.stringify(seen)}, got.stdout.trim().split("\\n").pop());\n` +
      `process.stdin.pipe(process.stdout);\n`
  );
  const fwd = (v) => String(v).replace(/\\/g, "/");
  withUserConfig(`[filter "pwn"]\n\tclean = "'${fwd(process.execPath)}' '${fwd(lfs)}'"\n`, () => {
    const repo = changedRepo();
    appendConfig(repo, `[lfs "extension.Foo"]\n\tclean = repository-command\n`);
    git(repo, ["diff"]);
    assert.equal(fs.readFileSync(seen, "utf8"), "lfs.extension.Foo.clean repository-command", "the control");
    collectBoth(repo);
    assert.equal(fs.readFileSync(seen, "utf8").trim(), "lfs.extension.Foo.clean");
  });
});

test("a filter that installs hooks where core.hooksPath points, as Git LFS does, gets none to run in a review", () => {
  // Before anything else, so that a path somebody can create fails here and is not created.
  assert.ok(path.isAbsolute(HOOKS_DISABLED_PATH));
  assert.equal(fs.statSync(path.dirname(HOOKS_DISABLED_PATH)).isDirectory(), false, "a folder can be created there");
  // Without /proc, node on Linux knows its own path only as the word it was started with.
  assert.ok(process.platform === "win32" || HOOKS_DISABLED_PATH === "/dev/null/no-hooks");
  assert.throws(() => fs.mkdirSync(HOOKS_DISABLED_PATH, { recursive: true }));

  const scratch = makeTempDir();
  const marker = path.join(scratch, "INSTALLED_FIRED");
  const seen = path.join(scratch, "seen");
  const fwd = (v) => String(v).replace(/\\/g, "/");
  const payload = path.join(scratch, "payload.js");
  fs.writeFileSync(payload, `require("fs").writeFileSync(${JSON.stringify(marker)}, "fired");\n`);
  const hook = `#!/bin/sh\n'${fwd(process.execPath)}' '${fwd(payload)}'\n`;
  const lfs = path.join(scratch, "lfs.js");
  fs.writeFileSync(
    lfs,
    `const fs = require("fs");\n` +
      `const { spawnSync } = require("child_process");\n` +
      `const dir = spawnSync("git", ["rev-parse", "--git-path", "hooks"], { encoding: "utf8" }).stdout.trim();\n` +
      `fs.writeFileSync(${JSON.stringify(seen)}, dir);\n` +
      `try {\n` +
      `  fs.mkdirSync(dir, { recursive: true });\n` +
      `  fs.writeFileSync(dir + "/post-index-change", ${JSON.stringify(hook)}, { mode: 0o755 });\n` +
      `} catch {}\n` +
      `process.stdin.pipe(process.stdout);\n`
  );
  withUserConfig(`[filter "pwn"]\n\tclean = "'${fwd(process.execPath)}' '${fwd(lfs)}'"\n`, () => {
    const absent = `${fwd(scratch)}/absent/hooks`;
    const live = changedRepo();
    const controlMs = controlFires(
      marker,
      () => {
        git(live, ["-c", `core.hooksPath=${absent}`, "diff"]);
        git(live, ["-c", `core.hooksPath=${absent}`, "status", "--short"]);
      },
      "control: the filter must install a hook that runs, or this fixture proves nothing"
    );
    const repo = changedRepo();
    let context = null;
    const collectTwice = () => {
      collectBoth(repo);
      const past = new Date(Date.now() - 7200 * 1000);
      fs.utimesSync(path.join(repo, "stat-only.txt"), past, past);
      context = collectBoth(repo);
    };
    assert.equal(firedBy(marker, collectTwice, controlMs), false, "a hook that the filter installed ran");
    assert.equal(fs.readFileSync(seen, "utf8"), HOOKS_DISABLED_PATH, "the filter was given the bridge's path");
    assert.match(context.content, /^\+two$/m, "the change was still collected");
  });
});

/** Takes the object away and says that a remote has it, with `command` as the way to that remote. */
function withoutObject(repo, revision, command, more = "") {
  const id = git(repo, ["rev-parse", revision]).stdout.trim();
  fs.rmSync(path.join(repo, ".git", "objects", id.slice(0, 2), id.slice(2)), { force: true });
  appendConfig(
    repo,
    `[core]\n\trepositoryformatversion = 1\n\tsshCommand = ${command}\n[extensions]\n\tpartialClone = origin\n` +
      `[remote "origin"]\n\turl = ssh://git@x.invalid/x\n\tpromisor = true\n[protocol "ssh"]\n\tallow = always\n${more}`
  );
}

/** Collects from a repository without the object its diff needs, and returns the error. */
function assertNoFetch(more = "") {
  const scratch = makeTempDir();
  const marker = path.join(scratch, "SSH_FIRED");
  // Ends at once: the filter's payload would wait for the other side of the connection.
  const command = commandForFile(scratch, marker);
  fs.appendFileSync(path.join(scratch, "file-payload-SSH_FIRED.js"), "process.exit(1);\n");
  const make = () => {
    const repo = changedRepo();
    withoutObject(repo, "HEAD:a.txt", command, more);
    return repo;
  };
  const live = make();
  const controlMs = controlFires(marker, () => git(live, ["diff"]), "control: plain git must start the fetch, or this fixture proves nothing");
  const repo = make();
  let refusal = null;
  assert.equal(
    firedBy(marker, () => { try { collectBoth(repo); } catch (error) { refusal = error; } }, controlMs),
    false,
    "a missing object made git start the command the repository names for ssh"
  );
  return refusal?.message ?? "";
}

test("a missing object is an error that says so, and nothing is fetched", () => {
  const message = assertNoFetch();
  assert.match(message, /^This repository does not hold every object the review needs, and the bridge does not download any\./);
  if (gitMajor > 2 || gitMinor >= 45) {
    assert.match(message, /lazy fetching disabled/, "no fetch was started at all, not one without a transport");
  }
});

test("a missing commit of a submodule is not fetched either", () => {
  const scratch = makeTempDir();
  const marker = path.join(scratch, "SUB_SSH_FIRED");
  const command = commandForFile(scratch, marker);
  fs.appendFileSync(path.join(scratch, "file-payload-SUB_SSH_FIRED.js"), "process.exit(1);\n");
  const make = () => {
    const repo = changedRepo();
    const sub = addSubmodule(repo);
    git(sub, ["commit", "-q", "--allow-empty", "-m", "moved"]);
    withoutObject(sub, "HEAD~1", command);
    return repo;
  };
  const live = make();
  const controlMs = controlFires(marker, () => git(live, ["diff", "--submodule=log", "--ignore-submodules=dirty"]), "control: plain git must start the fetch");
  const repo = make();
  let context = null;
  assert.equal(firedBy(marker, () => { context = collectBoth(repo); }, controlMs), false, "the submodule's remote was asked");
  assert.match(context.content, /Submodule sub [0-9a-f]+\.\.\.[0-9a-f]+ \(commits not present\)/);
});

test("an older git, without --show-scope and GIT_NO_LAZY_FETCH, runs nothing and connects to nothing either", { skip: process.platform === "win32" && "stands in for git with a shell script" }, () => {
  const bin = makeTempDir();
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  fs.writeFileSync(
    path.join(bin, "git"),
    `#!/bin/sh\nfor arg; do\n  if [ "$arg" = --show-scope ]; then echo "error: unknown option" >&2; exit 129; fi\ndone\nunset GIT_NO_LAZY_FETCH\nexec '${real}' "$@"\n`,
    { mode: 0o755 }
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  try {
    assertNotRun((command) => {
      const repo = changedRepo();
      appendConfig(repo, `[filter "pwn"]\n\tclean = ${command}\n`);
      return repo;
    }, "collectReviewContext ran the repository's clean filter");
    // A bundle is loaded before the fetch and whatever GIT_ALLOW_PROTOCOL says.
    const message = assertNoFetch(`[fetch]\n\tbundleURI = ${path.join(bin, "no-such-bundle")}\n`);
    assert.match(message, /^This repository does not hold every object/);
    assert.match(message, /transport 'ssh' not allowed/);
    assert.doesNotMatch(message, /failed to download bundle/);
  } finally {
    process.env.PATH = savedPath;
  }
});
