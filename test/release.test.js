import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "js-yaml";
import {
  appendRelease,
  cleanRecord,
  ensureReleaseBranch,
  queuedTags,
  releaseAuthor,
  supersededComment,
  closedByResetComment,
  settleReleasePr,
} from "../src/release.js";

const ENTRY = `component: logstore_xapi
source: https://github.com/davidpesce/moodle-logstore_xapi
source-repo-id: 36794007
maintainers:
- name: David Pesce
  github: davidpesce
tier: 2
releases:
- version: 5.1.0
  tag: v5.1.0
  commit: 247d9aef1c49fc8331ce3cb3486ec312516d3654
  moodle-version: 2026072001
  supported-moodle:
  - '5.0'
  zip-sha256: ${"e".repeat(64)}
  published: '2026-07-21T20:29:40Z'
license: GPL-3.0
`;

const RECORD = {
  version: "5.2.0",
  tag: "v5.2.0",
  commit: "a".repeat(40),
  "moodle-version": 2026072800,
  "supported-moodle": ["5.0", "5.1"],
  "zip-sha256": "b".repeat(64),
  published: "2026-07-28T20:00:00Z",
  released: "2026-07-28T19:00:00Z",
};

test("append preserves existing content and adds exactly one release", () => {
  const out = appendRelease(ENTRY, RECORD);
  const entry = load(out.text);
  assert.equal(entry.releases.length, 2);
  assert.equal(entry.releases[1].tag, "v5.2.0");
  assert.equal(entry.releases[0].tag, "v5.1.0");
  assert.equal(entry["source-repo-id"], 36794007);
  assert.equal(entry.license, "GPL-3.0");
});

test("output uses the Python toolchain's unindented list style", () => {
  const out = appendRelease(ENTRY, RECORD);
  assert.match(out.text, /\nreleases:\n- version:/);
  assert.doesNotMatch(out.text, /\nreleases:\n {2}- version:/);
});

test("duplicate tag in THIS text is refused (rolling-branch dedup)", () => {
  const out = appendRelease(ENTRY, { ...RECORD, tag: "v5.1.0", version: "5.1.0" });
  assert.deepEqual(out, { refused: "tag-already-published" });
});

test("same version at a DIFFERENT tag is refused (camp-publisher#3)", () => {
  const out = appendRelease(ENTRY, { ...RECORD, tag: "v5.1.0-fix", version: "5.1.0" });
  assert.deepEqual(out, { refused: "duplicate-version" });
});

test("version compare is type-loose: number 5.1 vs string '5.1'", () => {
  const numeric = ENTRY.replace("- version: 5.1.0", "- version: 5.1");
  const out = appendRelease(numeric, { ...RECORD, tag: "v5.1-b", version: "5.1" });
  assert.deepEqual(out, { refused: "duplicate-version" });
});

test("unknown record keys are dropped, known order preserved", () => {
  const clean = cleanRecord({ ...RECORD, evil: "x", tier: 3, maintainers: [] });
  assert.deepEqual(Object.keys(clean), [
    "version", "tag", "commit", "moodle-version", "supported-moodle",
    "zip-sha256", "published", "released",
  ]);
});

test("cleanRecord keeps supported-range and maturity (camp-tools#64, #67)", () => {
  const sent = { ...RECORD, "supported-range": [405, 503], maturity: "beta" };
  const clean = cleanRecord(sent);
  assert.deepEqual(clean["supported-range"], [405, 503]);
  assert.equal(clean.maturity, "beta");
  assert.deepEqual(Object.keys(clean), [
    "version", "tag", "commit", "moodle-version", "supported-moodle",
    "supported-range", "maturity", "zip-sha256", "published", "released",
  ]);
  const written = load(appendRelease(ENTRY, sent).text).releases.at(-1);
  assert.deepEqual(written["supported-range"], [405, 503]);
  assert.equal(written.maturity, "beta");
});

test("cleanRecord keeps the build field (camp-tools#93)", () => {
  const sent = { ...RECORD, build: { composer: "2.11.4" } };
  assert.deepEqual(cleanRecord(sent).build, { composer: "2.11.4" });
  const keys = Object.keys(cleanRecord(sent));
  assert.equal(keys[keys.indexOf("build") + 1], "zip-sha256");
  assert.deepEqual(load(appendRelease(ENTRY, sent).text).releases.at(-1).build,
    { composer: "2.11.4" });
});

test("record cannot touch anything but releases", () => {
  const out = appendRelease(ENTRY, { ...RECORD, tier: 3 });
  const entry = load(out.text);
  assert.equal(entry.tier, 2);
  assert.equal(entry.releases[1].tier, undefined);
});

test("first release of a claimed entry carries the tier 1 -> 2 transition", () => {
  const tier1 = ENTRY.replace("tier: 2", "tier: 1").replace(/- version: 5[\s\S]*?published: '2026-07-21T20:29:40Z'\n/, "");
  const out = appendRelease(tier1.replace("releases:\n", "releases: []\n"), RECORD);
  const entry = load(out.text);
  assert.equal(entry.tier, 2);
  assert.equal(entry.releases.length, 1);
});

test("tier 3 entries are left alone on append", () => {
  const out = appendRelease(ENTRY.replace("tier: 2", "tier: 3"), RECORD);
  assert.equal(load(out.text).tier, 3);
});

test("release author: github maintainer gets noreply identity", () => {
  const entry = load(ENTRY);
  assert.deepEqual(releaseAuthor(entry), {
    name: "David Pesce",
    email: "davidpesce@users.noreply.github.com",
  });
});

test("release author: gitlab-only maintainer falls back to registry email", () => {
  const author = releaseAuthor({ maintainers: [{ gitlab: "moodle-local_mail" }] });
  assert.deepEqual(author, {
    name: "moodle-local_mail",
    email: "noreply@camp-registry.org",
  });
});

test("cleanRecord keeps dependencies (camp-tools#20 records)", () => {
  const clean = cleanRecord({
    ...RECORD,
    dependencies: { mod_forum: 2024042200, local_helper: "any" },
  });
  assert.deepEqual(clean.dependencies,
    { mod_forum: 2024042200, local_helper: "any" });
  const text = appendRelease(ENTRY, {
    ...RECORD, dependencies: { mod_forum: 2024042200 },
  });
  assert.deepEqual(load(text.text).releases.at(-1).dependencies,
    { mod_forum: 2024042200 });
});

// --- rolling-branch lifecycle (camp-index#176) -----------------------------

function branchOps(state) {
  const calls = [];
  return {
    calls,
    ops: {
      getBranchSha: async (b) => (b === "main" ? "mainsha" : state.branchSha),
      findOpenPr: async () => state.openPr,
      createBranch: async (b, sha) => calls.push(["create", b, sha]),
      forceBranch: async (b, sha) => calls.push(["force", b, sha]),
    },
  };
}

test("no branch: created from main, fresh PR wanted", async () => {
  const { calls, ops } = branchOps({ branchSha: null, openPr: null });
  const { pr, reset } = await ensureReleaseBranch("release-request/mod_x", ops);
  assert.equal(pr, null);
  assert.equal(reset, false);
  assert.deepEqual(calls, [["create", "release-request/mod_x", "mainsha"]]);
});

test("branch with open PR: append untouched (the rolling case)", async () => {
  const open = { number: 42 };
  const { calls, ops } = branchOps({ branchSha: "oldsha", openPr: open });
  const { pr, reset } = await ensureReleaseBranch("release-request/mod_x", ops);
  assert.equal(pr, open);
  assert.equal(reset, false);
  assert.deepEqual(calls, []);
});

// --- failed-verification reset (camp-publisher#4, camp-index#377) ----------

test("open PR whose verification failed: reset to main, fresh PR wanted, queue reported", async () => {
  const open = { number: 42, head: { sha: "redsha" } };
  const { calls, ops } = branchOps({ branchSha: "redsha", openPr: open });
  const asked = [];
  ops.verificationFailed = async (p) => { asked.push(p.head.sha); return true; };
  ops.queuedTags = async (b) => { asked.push(b); return ["V1.0.4", "V1.0.4-1"]; };
  const r = await ensureReleaseBranch("release-request/mod_x", ops);
  // the reset closes the red PR on GitHub, so it cannot carry the new
  // record (camp-publisher#5)
  assert.equal(r.pr, null);
  assert.equal(r.previousPr, open);
  assert.equal(r.reset, true);
  assert.deepEqual(r.dropped, ["V1.0.4", "V1.0.4-1"]);
  assert.deepEqual(calls, [["force", "release-request/mod_x", "mainsha"]]);
  // the queue is read BEFORE the reset destroys it
  assert.deepEqual(asked, ["redsha", "release-request/mod_x"]);
});

test("open PR green or still verifying: plain rolling append", async () => {
  const open = { number: 42, head: { sha: "sha" } };
  const { calls, ops } = branchOps({ branchSha: "sha", openPr: open });
  ops.verificationFailed = async () => false;
  ops.queuedTags = async () => { throw new Error("must not be read"); };
  const r = await ensureReleaseBranch("release-request/mod_x", ops);
  assert.equal(r.pr, open);
  assert.equal(r.previousPr, null);
  assert.equal(r.reset, false);
  assert.deepEqual(r.dropped, []);
  assert.deepEqual(calls, []);
});

test("ops without the verdict hooks behave as before (rehearsal / private index)", async () => {
  const open = { number: 42 };
  const { calls, ops } = branchOps({ branchSha: "sha", openPr: open });
  const r = await ensureReleaseBranch("release-request/mod_x", ops);
  assert.equal(r.pr, open);
  assert.deepEqual(calls, []);
});

test("queuedTags: tags on the branch beyond main, by tag string", () => {
  const main = "releases:\n- version: 1.0.3\n  tag: v1.0.3\n";
  const branch = main + "- version: 1.0.4\n  tag: v1.0.4\n- version: 1.0.5\n  tag: v1.0.5\n";
  assert.deepEqual(queuedTags(branch, main), ["v1.0.4", "v1.0.5"]);
  assert.deepEqual(queuedTags(branch, null), ["v1.0.3", "v1.0.4", "v1.0.5"]);
  assert.deepEqual(queuedTags(main, main), []);
  assert.deepEqual(queuedTags(null, main), []);
});

test("superseded comment names the new tag, the closed PR and every dropped tag", () => {
  const c = supersededComment("V1.0.5", ["V1.0.4", "V1.0.4-1"], 42);
  assert.match(c, /Verification failed on #42/);
  assert.match(c, /reset to main before adding V1\.0\.5, and GitHub closed #42/);
  assert.match(c, /`V1\.0\.4`, `V1\.0\.4-1`/);
  assert.match(c, /camp-publisher#4, camp-publisher#5/);
  assert.match(supersededComment("V1.0.5", [], 42), /never published: none\./);
});

test("superseded comment never lists the tag being published as dropped (#5)", () => {
  // camp-index#1003: V503.0.1 re-run after failing was reported as both
  // carried and dropped
  const c = supersededComment("V503.0.1", ["V503.0.1"], 1002);
  assert.match(c, /never published: none\./);
  const d = supersededComment("V2", ["V1", "V2"], 7);
  assert.match(d, /never published: `V1`\./);
});

test("superseded comment without a replaced PR keeps the same-PR wording", () => {
  const c = supersededComment("V1.0.5", ["V1.0.4"]);
  assert.match(c, /failed on this PR at its previous head/);
  assert.doesNotMatch(c, /GitHub closed/);
});

test("closed-by-reset comment points to the successor PR", () => {
  const c = closedByResetComment("V503.0.1-3", 1030);
  assert.match(c, /continues in #1030/);
  assert.match(c, /camp-publisher#5/);
});

test("stale survivor of a merged PR: force-reset to main (camp-index#176)", async () => {
  const { calls, ops } = branchOps({ branchSha: "stalesha", openPr: null });
  const { pr } = await ensureReleaseBranch("release-request/mod_x", ops);
  assert.equal(pr, null);
  assert.deepEqual(calls, [["force", "release-request/mod_x", "mainsha"]]);
});

// --- PR after the write (camp-publisher#5) ---------------------------------

function prOps(openAfterReset) {
  const calls = [];
  return {
    calls,
    ops: {
      findOpenPr: async () => { calls.push(["find"]); return openAfterReset; },
      createPr: async () => { calls.push(["create"]); return { number: 1030, html_url: "u/1030" }; },
      updatePr: async (n, f) => calls.push(["update", n, f.title]),
      commentPr: async (n, text) => calls.push(["comment", n, text]),
    },
  };
}
const STATE = { tag: "V503.0.1-3", title: "t", body: "b" };

test("reset closed the red PR: a fresh PR opens, both PRs get a comment (camp-index#1004)", async () => {
  const { calls, ops } = prOps(null);
  const pr = await settleReleasePr(
    { ...STATE, pr: null, previousPr: { number: 1004 }, dropped: ["V503.0.1-2"], reset: true }, ops);
  assert.equal(pr.number, 1030);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)),
    [["find"], ["create"], ["comment", 1030], ["comment", 1004]]);
  assert.match(calls[2][2], /GitHub closed #1004/);
  assert.match(calls[2][2], /`V503\.0\.1-2`/);
  assert.match(calls[3][2], /continues in #1030/);
});

test("reset left the red PR open: it is reused and retitled, one comment", async () => {
  const still = { number: 1004, html_url: "u/1004" };
  const { calls, ops } = prOps(still);
  const pr = await settleReleasePr(
    { ...STATE, pr: null, previousPr: { number: 1004 }, dropped: ["V503.0.1-2"], reset: true }, ops);
  assert.equal(pr, still);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [["find"], ["update", 1004], ["comment", 1004]]);
  assert.match(calls[2][2], /failed on this PR at its previous head/);
});

test("no reset, no PR: one fresh PR, no lookup, no comments", async () => {
  const { calls, ops } = prOps({ number: 9 });
  const pr = await settleReleasePr(
    { ...STATE, pr: null, previousPr: null, dropped: [], reset: false }, ops);
  assert.equal(pr.number, 1030);
  assert.deepEqual(calls, [["create"]]);
});

test("rolling append on an open PR: nothing to do", async () => {
  const open = { number: 42 };
  const { calls, ops } = prOps(null);
  const pr = await settleReleasePr(
    { ...STATE, pr: open, previousPr: null, dropped: [], reset: false }, ops);
  assert.equal(pr, open);
  assert.deepEqual(calls, []);
});
