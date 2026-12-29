/**
 * Without CLAUDE_PLUGIN_DATA the bridge keeps its runs in `grok-cc-runs-<user>` in the temp folder.
 * It is used only when it is this account's own, and closed to the others.
 *
 * The other account is played by a node that reports another user id than the files have, because a
 * test cannot give a file away.
 */
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeGrok } from "./fake-grok-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../plugins/grok-build/scripts");
const POSIX_ONLY = { skip: process.platform === "win32" && "the temp folder is the user's own on Windows" };

function setup() {
  const temp = fs.realpathSync(makeTempDir());
  const workspace = fs.realpathSync(makeTempDir());
  const bin = makeTempDir();
  installFakeGrok(bin);
  const env = buildEnv(bin, { TMPDIR: temp, HOME: makeTempDir() });
  const stranger = path.join(makeTempDir(), "stranger.cjs");
  fs.writeFileSync(stranger, "const own = process.getuid(); process.getuid = () => own + 1;\n");
  // Here only the record of the run is somebody else's.
  const strangersRecord = path.join(makeTempDir(), "record.cjs");
  fs.writeFileSync(
    strangersRecord,
    `const fs = require("fs");\nconst real = fs.lstatSync;\n` +
      `fs.lstatSync = (at, options) => {\n  const found = real(at, options);\n` +
      `  if (found && String(at).endsWith("task-one.json")) found.uid += 1;\n  return found;\n};\n`
  );
  // The same, but only from the moment the folder is closed.
  const lateRecord = path.join(makeTempDir(), "late.cjs");
  fs.writeFileSync(
    lateRecord,
    `const fs = require("fs");\nconst close = fs.chmodSync;\n` +
      `fs.chmodSync = (at, mode) => {\n  close(at, mode);\n  if (mode === 0o700) require(${JSON.stringify(strangersRecord)});\n};\n`
  );
  const bridge = (args, { asStranger = false, withStrangersRecord = false, withLateRecord = false } = {}) =>
    run(process.execPath, [...(asStranger ? ["--require", stranger] : []), ...(withStrangersRecord ? ["--require", strangersRecord] : []), ...(withLateRecord ? ["--require", lateRecord] : []), path.join(SCRIPTS, "grok-bridge.mjs"), ...args], {
      cwd: workspace,
      env
    });
  const inBridge = (code) => {
    const result = run(process.execPath, ["--input-type=module", "-e", code, path.join(SCRIPTS, "lib/state.mjs"), workspace], { env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  return { temp, bridge, inBridge };
}

/** Writes a finished run into the fallback folder, as the bridge itself would, and returns the folder. */
function finishedRun({ inBridge }) {
  return inBridge(`
    const [stateFile, workspace] = process.argv.slice(1);
    const fs = await import("node:fs");
    const state = await import(stateFile);
    const at = new Date().toISOString();
    const job = { id: "task-one", workspaceRoot: workspace, kind: "run", jobClass: "task", title: "Grok Run",
      status: "completed", phase: "done", createdAt: at, updatedAt: at, startedAt: at, completedAt: at,
      rendered: "THE ANSWER\\n", result: { rawOutput: "THE ANSWER" } };
    fs.writeFileSync(state.resolveJobFile(workspace, job.id), JSON.stringify(job));
    state.saveState(workspace, { version: 1, config: {}, jobs: [job] });
    console.log(state.resolveStateRoot());
  `);
}

const permissions = (folder) => fs.statSync(folder).mode & 0o777;

test("the fallback state folder is made closed to other accounts, and an open one is closed", POSIX_ONLY, () => {
  const context = setup();
  const root = finishedRun(context);
  assert.equal(path.dirname(root), context.temp);
  assert.equal(permissions(root), 0o700);

  fs.chmodSync(root, 0o777);
  const shown = context.bridge(["show", "task-one"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /THE ANSWER/);
  assert.equal(permissions(root), 0o700);
});

test("a fallback state folder of another account is not read and not written", POSIX_ONLY, () => {
  const context = setup();
  const root = finishedRun(context);
  const before = fs.readdirSync(root, { recursive: true }).sort();
  for (const args of [["show", "task-one"], ["runs"], ["stop", "task-one"], ["usage"], ["run", "x"], ["run", "--background", "x"]]) {
    const refused = context.bridge(args, { asStranger: true });
    const said = `${refused.stdout}\n${refused.stderr}`;
    assert.notEqual(refused.status, 0, args.join(" "));
    assert.match(said, /belongs to another account \(user id \d+\), so it is not used\. Set CLAUDE_PLUGIN_DATA/, args.join(" "));
    assert.doesNotMatch(said, /THE ANSWER/);
  }
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before);
});

test("an own fallback state folder that was open is refused, and stays so, when another account left something in it", POSIX_ONLY, () => {
  const context = setup();
  const root = finishedRun(context);
  fs.chmodSync(root, 0o777);
  for (const attempt of [1, 2]) {
    const refused = context.bridge(["show", "task-one"], { withStrangersRecord: true });
    assert.notEqual(refused.status, 0, `attempt ${attempt}`);
    assert.match(refused.stderr, /task-one\.json in it belongs to another account \(user id \d+\), so it is not used/);
    assert.doesNotMatch(refused.stdout, /THE ANSWER/);
  }
  // Where nobody else could write, nothing is looked through.
  fs.chmodSync(root, 0o755);
  assert.equal(context.bridge(["show", "task-one"], { withStrangersRecord: true }).status, 0);
});

test("what another account leaves while an open fallback state folder is being closed is found too", POSIX_ONLY, () => {
  const context = setup();
  const root = finishedRun(context);
  fs.chmodSync(root, 0o777);
  const refused = context.bridge(["show", "task-one"], { withLateRecord: true });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /task-one\.json in it belongs to another account/);
  assert.equal(permissions(root), 0o777, "a closed folder would not be looked through by the next call");
});

test("a single file written into an absent fallback state folder makes it closed as well", POSIX_ONLY, () => {
  const root = setup().inBridge(`
    const [stateFile] = process.argv.slice(1);
    const state = await import(stateFile);
    const root = state.resolveStateRoot();
    state.writeFileAtomic(root + "/update-check.json", "{}");
    console.log(root);
  `);
  assert.equal(permissions(root), 0o700);
});

test("a link in place of the fallback state folder is refused", POSIX_ONLY, () => {
  const context = setup();
  const root = finishedRun(context);
  const elsewhere = path.join(makeTempDir(), "moved");
  fs.renameSync(root, elsewhere);
  fs.symlinkSync(elsewhere, root);
  const refused = context.bridge(["show", "task-one"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /that is not a folder, so it is not used/);
});

test("looking for runs makes no state folder", POSIX_ONLY, () => {
  const context = setup();
  assert.equal(context.bridge(["runs"]).status, 0);
  assert.deepEqual(fs.readdirSync(context.temp), []);
});
