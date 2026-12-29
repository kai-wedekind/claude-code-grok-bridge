// Modified from xai-org/grok-build-plugin-cc@5a9f924 by Kai Wedekind, 2026.
// Apache-2.0 section 4(b) notice; see NOTICE and CHANGELOG.md for what changed.
import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, sanitizeChildEnv } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;

/**
 * ⚠ GIT RUNS WHATEVER THE TARGET REPOSITORY'S OWN CONFIG NAMES. That is by design, not a
 * git defect: a `.git/config` inside a directory you point git at is trusted. Adding
 * `--no-textconv` closed ONE key of several. Measured on this host against git 2.49.0,
 * each with a live control, through the real `collectReviewContext`:
 *
 *   core.fsmonitor         `git status` runs it to list changed files. EXECUTED.
 *   filter.<name>.clean    any worktree read converts through it. EXECUTED.
 *                          `--no-textconv` is irrelevant to it; so is core.attributesFile.
 *   diff.<name>.textconv   still EXECUTED via the CHILD git that `--submodule=diff`
 *                          starts, which does not inherit the parent's --no-textconv.
 *
 * So the hardening belongs HERE, at the two funnels every git call in this file passes
 * through, instead of at individual argv where the next call site added will forget it.
 *
 * 🚫 DEFENCE IN DEPTH, NOT A GUARANTEE — and the documentation must not say otherwise.
 * Neutralising known command-valued keys is whack-a-mole by construction: a future git
 * may add another and this list will not know. The only complete defence is to point the
 * tool at a repository whose `.git` you created yourself.
 */
const COMMAND_VALUED_CONFIG_KEYS = [
  // `git status` execs this to enumerate changes. An empty value blocks it (measured).
  "core.fsmonitor",
  // Not a command but a connection, for git before 2.45 (see hardenedEnv): a fetch loads this
  // bundle first, and GIT_ALLOW_PROTOCOL does not hold for it.
  "fetch.bundleURI"
];

/**
 * ⚠ GIT RUNS HOOKS FROM THE REVIEWED REPOSITORY, and `git status` is enough to trigger one.
 *
 * `post-index-change` fires whenever the index is rewritten, which a status refresh does.
 * Measured 2026-08-20 on git 2.49.0, each on a FRESH repository and each with a live
 * control, through the real `collectReviewContext`: it executes both when the repository
 * sets `core.hooksPath`, and from the default `.git/hooks` directory with no configuration
 * at all. The second form is why every sweep of command-valued CONFIG KEYS missed it —
 * there is no key to find. A prior audit's table stated flatly that these commands do not
 * run hooks; it was wrong, and only an experiment caught it.
 *
 * `core.hooksPath` pointed at a directory that cannot exist disables the lot: git looks for
 * the hook there and nowhere else, so the default directory stops being consulted too.
 * ⚠ An EMPTY value does not work here the way it does for `core.fsmonitor` — empty makes git
 * fall back to the default `$GIT_DIR/hooks`, which is precisely the path we are closing.
 */
/**
 * ⚠ THIS PATH MUST BE ABSOLUTE, and the first version of it was not.
 *
 * A bare name is resolved by git relative to the WORKTREE, so `core.hooksPath=some-name`
 * simply points at `<repo>/some-name` — a directory the repository can create and fill.
 * Measured 2026-08-20: `rev-parse --git-path hooks` returned the bare name, a
 * `post-index-change` placed there ran through `collectReviewContext`, and the same trick
 * worked inside a submodule because the `-c` is inherited by the child git. The defence was
 * a directory name the attacker was free to occupy.
 *
 * An absolute path that cannot exist does stop it (measured, same fixture).
 *
 * ⚠ AND NOBODY MAY BE ABLE TO CREATE IT. The second version was a folder name at the root of the
 * drive, where Windows lets every signed-in account create folders. Nor does it take an attacker:
 * Git LFS puts its own hooks into whatever folder `core.hooksPath` names and creates it, so one
 * review of a repository with Git LFS did (measured 2026-12-23 on git-lfs 3.8.1). Below something
 * that is not a folder nothing can be created without replacing that thing: `/dev/null`, which only
 * root can replace, and on Windows, where a path that starts with a slash is one at the root of a
 * drive again, the node.exe that runs the bridge, because whoever can replace that needs no hook. Not
 * node's path on Linux: without a mounted /proc it is the bare word `node` there, and relative again.
 */
export const HOOKS_DISABLED_PATH =
  process.platform === "win32" ? `${process.execPath.replaceAll("\\", "/")}/no-hooks` : "/dev/null/no-hooks";

const declaredCommandCache = new Map();

/**
 * Commands under a NAME the repository chooses, so no fixed flag can name them, and git has to be
 * asked which ones there are:
 *
 *   filter.<name>.*               `.gitattributes` says `filter=<name>`, and any worktree read
 *                                 converts through it. `filter.<name>.required=false` does not help.
 *   hook.<name>.command           a hook without a file (git 2.54), which core.hooksPath does not
 *                                 reach.
 *   lfs.extension.<name>.clean    the user's own git-lfs reads it from the repository's config and
 *                                 runs it. Matched in any case.
 */
const DECLARED_COMMAND = /^(filter\..*\.(clean|process|smudge)|hook\..*\.command|lfs\.extension\..*\.clean)$/is;

/** Every config entry as git itself resolves them, as scope, entry, scope, entry, … */
function configEntries(cwd) {
  // Deliberately RAW calls — hardening these would recurse forever.
  //
  // ⚠ ALL SCOPES IN ONE LISTING, because an include can depend on a key of another scope: with
  // `[includeIf "hasconfig:remote.*.url:…"]` in `.git/config` and the remote in `config.worktree`
  // or in the user's own config, `git config --local --includes` shows nothing of the included
  // file, and `git diff` runs the filter in it (measured 2026-12-22 on git 2.53.0).
  const listed = runCommand("git", ["config", "--includes", "--show-scope", "--list", "-z"], { cwd });
  if (listed.status === 0) {
    return listed.stdout.split("\0");
  }
  // `--show-scope` came with git 2.26, and an include of that kind only with 2.36, so for an older
  // git each scope on its own shows everything. `--includes`, because naming a scope switches them
  // off. A scope without a file is an error, and so is a config git cannot read; that one makes the
  // command this listing is for fail as well.
  return ["system", "global", "local", "worktree"].flatMap((scope) => {
    const { status, stdout } = runCommand("git", ["config", `--${scope}`, "--includes", "--list", "-z"], { cwd });
    return status === 0 ? stdout.split("\0").filter(Boolean).flatMap((entry) => [scope, entry]) : [];
  });
}

/**
 * The commands that the repository's own files declare, each with the value the user's own config
 * has for the same key, or an empty one. So a repository that repeats the user's Git LFS filter, as
 * `git lfs install --local` does, is still read with the user's. One that switches the filter off,
 * with an empty value or with `cat`, is read without it, as git itself reads it.
 */
function declaredCommands(cwd) {
  if (!declaredCommandCache.has(cwd)) {
    const own = new Map();
    const declared = new Map();
    const entries = configEntries(cwd);
    for (let at = 0; at + 1 < entries.length; at += 2) {
      const [key] = entries[at + 1].split("\n", 1);
      // With the `s` flag, so that no character a name may hold hides it, as U+2028 did.
      if (!DECLARED_COMMAND.test(key)) {
        continue;
      }
      const values = entries[at] === "local" || entries[at] === "worktree" ? declared : own;
      values.set(key, entries[at + 1].slice(key.length + 1));
    }
    declaredCommandCache.set(
      cwd,
      [...declared].map(([key, value]) => {
        if (key.startsWith("hook.")) {
          // git tries to start an empty hook command and complains. An empty `enabled` counts as false.
          return [key.replace(/command$/, "enabled"), ""];
        }
        return [key, /^\s*(cat)?\s*$/.test(value) ? "" : own.get(key) ?? ""];
      })
    );
  }
  return declaredCommandCache.get(cwd);
}

// Holds the empty value for `--config-env`.
const EMPTY_VALUE_ENV = "GROK_CC_EMPTY_CONFIG_VALUE";

/**
 * The flag that takes one declared command out of force. git splits `-c` at the FIRST `=`, so for a
 * filter named `a=b` it sets another key, and the filter runs (measured 2026-12-22 on git 2.56.1).
 * `--config-env` splits at the last one and takes the value from a variable, here always the empty
 * one; it needs git 2.31, and an older git refuses the flag, which fails the review instead of
 * running the filter. A name that is not UTF-8 was decoded with
 * U+FFFD in it and cannot be given back to git, so such a repository is refused.
 */
function overrideFlag([key, value]) {
  if (key.includes("\uFFFD")) {
    throw new Error(
      "This repository's git config declares a filter or hook whose name is not valid UTF-8. The bridge cannot switch it off, and git would run its command while the changes are read, so the repository is not read."
    );
  }
  return key.includes("=") ? [`--config-env=${key}=${EMPTY_VALUE_ENV}`] : ["-c", `${key}=${value}`];
}

function hardeningFlags(cwd) {
  const flags = [];
  // Hooks first: this one needs no config entry in the repository to fire, so it is the
  // only member of the set that a key-based sweep can never find.
  flags.push("-c", `core.hooksPath=${HOOKS_DISABLED_PATH}`);
  for (const key of COMMAND_VALUED_CONFIG_KEYS) {
    flags.push("-c", `${key}=`);
  }
  for (const declared of declaredCommands(cwd)) {
    flags.push(...overrideFlag(declared));
  }
  return flags;
}

/**
 * In a partial clone git fetches an object it misses in the middle of a `diff`, in a submodule too,
 * and the repository's config names the remote and the command that reaches it (`core.sshCommand`,
 * `core.gitProxy`, `remote.<name>.uploadpack`, an `ext::` URL). GIT_NO_LAZY_FETCH, which git knows
 * since 2.45, starts no fetch at all. An older git starts one, and GIT_ALLOW_PROTOCOL leaves it no
 * transport: as a variable, because the repository's own `protocol.<name>.allow` outranks a
 * `-c protocol.allow=never` (measured 2026-12-22 on git 2.53.0 and 2.56.1).
 *
 * MISSING_OBJECT reads git's message, so git has to answer in English. LANGUAGE does that and
 * leaves the rest of the locale to the user's filters, which LC_ALL would not.
 */
function hardenedEnv() {
  return {
    ...sanitizeChildEnv(process.env),
    LANGUAGE: "C",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    [EMPTY_VALUE_ENV]: ""
  };
}

function git(cwd, args, options = {}) {
  return runCommand("git", [...hardeningFlags(cwd), ...args], {
    cwd,
    env: hardenedEnv(),
    // The filter would drop the GIT_ variables, so hardenedEnv applies it.
    sanitizeEnv: false,
    ...options
  });
}

const MISSING_OBJECT =
  /lazy fetching disabled|transport '.+' not allowed|(unable to|could not) read (tree \()?[0-9a-f]{40}|bad tree object/i;

function assertSucceeded(result) {
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const hint = MISSING_OBJECT.test(result.stderr)
      ? "This repository does not hold every object the review needs, and the bridge does not download any. In a partial clone that you trust, run `git diff HEAD` or `git diff <base>...HEAD` there once, which downloads them, and start the review again. "
      : "";
    throw new Error(`${hint}${formatCommandFailure(result)}`);
  }
  return result;
}

function gitChecked(cwd, args) {
  return assertSucceeded(git(cwd, args));
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function measureGitOutputBytes(cwd, args, maxBytes) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return maxBytes + 1;
  }
  return Buffer.byteLength(assertSucceeded(result).stdout, "utf8");
}

function measureCombinedGitOutputBytes(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      // The bare name resolves only when a local branch of that name exists, which it does not
      // after `git clone --branch <feature>`, and then `merge-base` failed. Use the
      // remote-tracking ref in that case, and fall through to the candidates when origin/HEAD
      // names a branch that was deleted on the remote (upstream #66).
      const name = remoteHead.slice("refs/remotes/origin/".length);
      if (git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${name}`]).status === 0) {
        return name;
      }
      if (git(cwd, ["show-ref", "--verify", "--quiet", remoteHead]).status === 0) {
        return `origin/${name}`;
      }
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

/**
 * Read a git file list without letting git reformat the names on the way out.
 *
 * Plain `--name-only` is not a list of paths, it is a list of *renderings* of paths. Two
 * things happen to a name that is not plain ASCII with no separators:
 *
 *   - a path containing a newline, quote or backslash comes back C-quoted — `"a\nb.txt"` —
 *     so splitting on newlines produces two entries, neither of which is a file;
 *   - `core.quotePath` is on by default, so `café.txt` arrives as `"caf\303\251.txt"`.
 *
 * Either way the name we then look up on disk does not exist, and the failure is silent:
 * the file drops out of the review, or a `lstat` on the mangled name throws and takes the
 * whole listing with it. `-z` turns off both behaviours and separates with NUL, which is
 * the one byte a path cannot contain.
 *
 * Trailing separator, not terminator-per-entry: git ends the last record with NUL too, so
 * the split leaves an empty string at the end. `.filter(Boolean)` is load-bearing.
 */
function gitPathList(cwd, [command, ...args]) {
  return gitChecked(cwd, [command, "-z", ...args]).stdout.split("\0").filter(Boolean);
}

export function getWorkingTreeState(cwd) {
  const staged = gitPathList(cwd, ["diff", "--cached", "--name-only", "--ignore-submodules=all"]);
  const unstaged = gitPathList(cwd, ["diff", "--name-only", "--ignore-submodules=all"]);
  const untracked = gitPathList(cwd, ["ls-files", "--others", "--exclude-standard"]);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options = {}) {
  const repoRoot = ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  // From the root, not from cwd: `git ls-files --others` lists only untracked files under the
  // directory it runs in, so a review started in a subdirectory saw a clean tree and reviewed
  // the branch diff instead (upstream #67). collectReviewContext already reads from the root.
  const state = getWorkingTreeState(repoRoot);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  // A base ref reaches git POSITIONALLY, with no option terminator, so a value beginning with a
  // dash is read as an OPTION rather than as a revision. Rejecting that shape costs nothing:
  // git refnames may not begin with a dash, so no legitimate ref is turned away.
  //
  // ⚠ SCOPE, stated honestly, because the first version of this comment claimed more. The raw
  // value reaches exactly ONE git call: `merge-base HEAD <ref>` at buildBranchComparison. Every
  // later `diff`/`log` consumes `comparison.commitRange`, which is `<mergeBase>..HEAD` built
  // from git's own stdout — a SHA, never the user's string. `reviewRange` does carry the raw
  // value and is never read. So this is DEFENCE IN DEPTH plus a clear error message; it is not
  // plugging a reachable write primitive. An earlier version of this comment said `git diff`
  // would see the value and could be turned into `--output=<file>`; that was wrong, and an
  // audit caught it (2026-08-08).
  //
  // ⚠ It is also not a complete gate. `collectReviewContext` is exported and takes a target
  // object directly, so a library caller can pass a hostile baseRef without ever reaching this
  // function. Today that still dies at `merge-base`; the guard is at the CLI door, not at the
  // module boundary. And the check is `typeof baseRef === "string"`, so a non-string that
  // stringifies to a dash-leading token is not refused — argv only ever yields strings, but a
  // programmatic caller is not covered.
  if (typeof baseRef === "string" && baseRef.startsWith("-")) {
    throw new Error(
      `Refusing the base ref "${baseRef}": a ref may not begin with "-", and git would read it as an option rather than a revision.`
    );
  }

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body.trim() ? body.trim() : "(none)", ""].join("\n");
}

// Exported with injectable syscalls because this is a disclosure control and has to be
// provably exercised: creating a real symlink needs elevation or developer mode on
// Windows, so an integration test alone would silently skip on the machine it was written
// for. Same injection style as process.mjs (runCommandImpl, killImpl, isAliveImpl).
export function formatUntrackedFile(cwd, relativePath, options = {}) {
  const lstatImpl = options.lstatImpl ?? ((target) => fs.lstatSync(target));
  const readFileImpl = options.readFileImpl ?? ((target) => fs.readFileSync(target));
  const absolutePath = path.join(cwd, relativePath);
  let stat;
  try {
    // lstat, not stat: an untracked entry may be a SYMLINK, and statSync and readFileSync
    // both follow one. `git ls-files --others` lists the link itself, so a link pointing
    // anywhere — an ssh key, a token file, a document outside the repository — had its
    // target's contents read and inlined into the context sent to the model. Nothing
    // about a code review asks for a file outside the repo, and someone who put a
    // convenience link in their own working tree cannot be expected to read it as a
    // disclosure. (xai-org/grok-build-plugin-cc issue #4, opened 2026-07-16; PR #10,
    // opened 2026-07-29. Both were still open upstream when checked 2026-08-01; this
    // fork inherited the defect.)
    stat = lstatImpl(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: broken symlink or unreadable file)`;
  }
  if (stat.isSymbolicLink()) {
    return `### ${relativePath}\n(skipped: symlink; its target lies outside this review)`;
  }
  if (stat.isDirectory()) {
    return `### ${relativePath}\n(skipped: directory)`;
  }
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return `### ${relativePath}\n(skipped: ${stat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`;
  }

  let buffer;
  try {
    buffer = readFileImpl(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: broken symlink or unreadable file)`;
  }
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  return [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n");
}

/**
 * Pathspecs that leave out the submodules git is told to ignore, of those the unstaged diff would
 * show. The rule is git's own: the config by the submodule's name, then `.gitmodules`, then
 * `diff.ignoreSubmodules`. It is applied by hand because the flag that keeps git from starting a
 * process inside a submodule outranks all three.
 */
function ignoredSubmodules(cwd) {
  const fields = gitPathList(cwd, ["diff", "--raw", "--no-renames", "--ignore-submodules=dirty"]);
  const moved = fields.filter((_, at) => at % 2 === 1 && fields[at - 1].startsWith(":160000 "));
  if (moved.length === 0) {
    return [];
  }
  const read = (file, pattern) =>
    new Map(
      git(cwd, ["config", ...file, "-z", "--get-regexp", pattern])
        .stdout.split("\0")
        .map((entry) => [entry.split("\n", 1)[0], entry.slice(entry.indexOf("\n") + 1)])
    );
  const gitmodules = read(["--file", ".gitmodules"], "^submodule\\..*\\.(path|ignore)$");
  const config = read([], "^(submodule\\..*\\.ignore|diff\\.ignoresubmodules)$");
  const ignoreKeys = new Map(
    [...gitmodules].filter(([key]) => key.endsWith(".path")).map(([key, at]) => [at, key.replace(/path$/, "ignore")])
  );
  return moved
    .filter((at) => {
      const key = ignoreKeys.get(at);
      return (config.get(key) ?? gitmodules.get(key) ?? config.get("diff.ignoresubmodules")) === "all";
    })
    .map((at) => `:(top,exclude,literal)${at}`);
}

const DIFF_SHAPE = ["--binary", "--no-ext-diff", "--no-textconv", "--submodule=log"];

/**
 * The arguments that go behind the unstaged `git diff`. `dirty`, because git otherwise starts a
 * `git status` inside each submodule, under that submodule's own config. A submodule on another
 * commit still shows. As a flag, because `submodule.<name>.ignore` in the repository outranks
 * `diff.ignoreSubmodules`.
 */
function unstagedScope(cwd) {
  return ["--ignore-submodules=dirty", "--", ...ignoredSubmodules(cwd)];
}

function collectWorkingTreeContext(cwd, state, options) {
  const { includeDiff, scope } = options;
  const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all", "--ignore-submodules=all"]).stdout.trim();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);

  let parts;
  if (includeDiff) {
    const stagedDiff = gitChecked(cwd, ["diff", "--cached", ...DIFF_SHAPE]).stdout;
    const unstagedDiff = gitChecked(cwd, ["diff", ...DIFF_SHAPE, ...scope]).stdout;
    const untrackedBody = state.untracked.map((file) => formatUntrackedFile(cwd, file)).join("\n\n");
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff),
      formatSection("Untracked Files", untrackedBody)
    ];
  } else {
    const stagedStat = gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout.trim();
    const unstagedStat = gitChecked(cwd, ["diff", "--shortstat", ...scope]).stdout.trim();
    const untrackedBody = state.untracked.map((file) => formatUntrackedFile(cwd, file)).join("\n\n");
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection("Changed Files", changedFiles.join("\n")),
      formatSection("Untracked Files", untrackedBody)
    ];
  }

  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = gitPathList(cwd, ["diff", "--name-only", comparison.commitRange]);
  const logOutput = gitChecked(cwd, ["log", "--no-show-signature", "--oneline", "--decorate", comparison.commitRange]).stdout.trim();
  const diffStat = gitChecked(cwd, ["diff", "--stat", comparison.commitRange]).stdout.trim();

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Branch Diff", gitChecked(cwd, ["diff", ...DIFF_SHAPE, comparison.commitRange]).stdout)
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Changed Files", changedFiles.join("\n"))
        ].join("\n"),
    changedFiles,
    comparison
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  if (options.includeDiff !== false) {
    return "Use the repository context below as primary evidence.";
  }

  return "The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.";
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    const scope = unstagedScope(repoRoot);
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ["diff", "--cached", ...DIFF_SHAPE],
        ["diff", ...DIFF_SHAPE, ...scope]
      ],
      maxInlineDiffBytes
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, { includeDiff, scope });
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    const fileCount = gitPathList(repoRoot, ["diff", "--name-only", comparison.commitRange]).length;
    diffBytes = measureGitOutputBytes(
      repoRoot,
      ["diff", ...DIFF_SHAPE, comparison.commitRange],
      maxInlineDiffBytes
    );
    includeDiff = options.includeDiff ?? (fileCount <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, { includeDiff, comparison });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }),
    ...details
  };
}
