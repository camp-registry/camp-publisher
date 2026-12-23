// Append one release record to an entry file. The write surface of the
// whole service is exactly this function: authors send a record, never
// an entry file, so publishing cannot mechanically touch anything but
// the releases ledger. index-pr's append-only check and full rebuild
// remain the real gate; this just refuses to be a vehicle for more.

import { load, dump } from "js-yaml";

// Schema order of a release record (index-entry.schema.json). Unknown
// keys are dropped, not rejected: the record is untrusted input and
// index-pr re-verifies content; shape policing here is hygiene.
//
// This list must carry every field the schema allows. A field camp-tools
// adds to the record and this list lacks is removed from every release
// without an error: supported-range and maturity were lost that way from
// 2026-10-03 to 2026-12-23. camp-tools has a test that fails when the two
// drift (tests/test_release_record_fields.py).
export const RECORD_KEYS = [
  "version",
  "tag",
  "commit",
  "moodle-version",
  "supported-moodle",
  "supported-range",
  "maturity",
  "php-min",
  "dependencies",
  "build",
  "zip-sha256",
  "listing-sha256",
  "published",
  "released",
];

export function cleanRecord(record) {
  const clean = {};
  for (const key of RECORD_KEYS) {
    if (record[key] !== undefined) clean[key] = record[key];
  }
  return clean;
}

/**
 * @returns {{text: string} | {refused: string}} the updated YAML text,
 * or a refusal code when the tag or the version string is already
 * present in this text's ledger (the branch may hold releases main
 * does not have yet — the rolling-PR case).
 */
export function appendRelease(entryText, record) {
  const entry = load(entryText);
  const clean = cleanRecord(record);
  const releases = entry.releases ?? [];
  if (releases.some((r) => r?.tag === clean.tag)) {
    return { refused: "tag-already-published" };
  }
  // Version strings are permanently unique in camp — advisory
  // revocation matches the version string, so a repeated version at a
  // different tag is always an error, usually a re-tag without a
  // version.php bump (camp-publisher#3, camp-index#268). Loose String()
  // compare: YAML may parse a bare version like 20.1 as a number.
  if (releases.some((r) => String(r?.version) === String(clean.version))) {
    return { refused: "duplicate-version" };
  }
  entry.releases = [...releases, clean];
  // A verified release is what makes a plugin tier 2 (index-entry
  // schema; RFC §4.4): the first release of a claimed entry carries the
  // 1 -> 2 transition in the same PR, exactly as `camp release` writes
  // it in the author-side flow. Tier 2/3 entries are left alone.
  if (entry.tier === 1) entry.tier = 2;
  // Match the Python toolchain's style (yaml.safe_dump sort_keys=False):
  // unindented block lists, 80-column folding.
  return { text: dump(entry, { sortKeys: false, noArrayIndent: true, lineWidth: 80 }) };
}

/**
 * Rolling-branch lifecycle (camp-index#66, rolling PR per camp-tools#13).
 * A release branch may survive its merged PR (merges rewrite the SHA, so
 * the branch is never "merged" in git's eyes and nothing deletes it); a
 * later release appended onto that survivor sits on a stale pre-merge
 * base, duplicates the already-merged record, and opens a PR that is
 * CONFLICTING on arrival — which also blocks index-pr from ever running
 * (no test-merge ref). Decide by the open PR, not branch existence:
 *
 *   no branch            -> create from main            (fresh PR later)
 *   branch + open PR     -> append on top               (the rolling case)
 *   branch + open PR whose verification FAILED
 *                        -> force-reset to main first; fresh PR later
 *                           (camp-publisher#4). The reset leaves the
 *                           branch equal to main, and GitHub closes the
 *                           PR right then, so it cannot carry the new
 *                           record (camp-publisher#5).
 *   branch, no open PR   -> force-reset to main first   (stale survivor)
 *
 * A record whose tag failed verification can never pass (tags are
 * immutable), so appending behind it only queues good releases behind a
 * permanent red (camp-index#377). The reset drops every record the
 * branch held beyond main; the caller reports them on the PR so a
 * release that failed on a transient error can be re-dispatched at its
 * tag. Unknown verdicts (no run yet, still running, lookup refused)
 * keep the plain rolling rule.
 *
 * ops: { getBranchSha(branch), findOpenPr(branch),
 *        createBranch(branch, sha), forceBranch(branch, sha),
 *        verificationFailed(pr)?, queuedTags(branch)? }
 * @returns {{pr, previousPr, dropped, reset}} pr = the open PR to keep
 * appending to (null: open a fresh one after the write); previousPr =
 * the failed PR a reset closed (null otherwise); dropped = tags removed
 * by a failed-verification reset (empty otherwise); reset = that
 * happened.
 */
export async function ensureReleaseBranch(branch, ops) {
  const branchSha = await ops.getBranchSha(branch);
  if (branchSha === null) {
    await ops.createBranch(branch, await ops.getBranchSha("main"));
    return { pr: null, previousPr: null, dropped: [], reset: false };
  }
  const pr = await ops.findOpenPr(branch);
  if (pr) {
    if (ops.verificationFailed && (await ops.verificationFailed(pr))) {
      const dropped = ops.queuedTags ? await ops.queuedTags(branch) : [];
      await ops.forceBranch(branch, await ops.getBranchSha("main"));
      return { pr: null, previousPr: pr, dropped, reset: true };
    }
    return { pr, previousPr: null, dropped: [], reset: false };
  }
  await ops.forceBranch(branch, await ops.getBranchSha("main"));
  return { pr: null, previousPr: null, dropped: [], reset: false };
}

/** Tags a release branch holds beyond main: what a failed-verification
 * reset drops. Either text may be null (entry absent on that ref). */
export function queuedTags(branchText, mainText) {
  const tags = (text) =>
    new Set(((text ? load(text) : null)?.releases ?? []).map((r) => String(r?.tag)));
  const onMain = tags(mainText);
  return [...tags(branchText)].filter((t) => !onMain.has(t));
}

/** Comment on the PR that carries a release after a failed-verification
 * reset: what happened, what was dropped, and what the author does
 * next. The tag being published is never listed as dropped: a re-run
 * at a tag that was queued puts it straight back (camp-publisher#5). */
export function supersededComment(tag, dropped, previousNumber = null) {
  const gone = dropped.filter((t) => t !== tag);
  const list = gone.length ? gone.map((t) => `\`${t}\``).join(", ") : "none";
  const what = previousNumber === null
    ? `Verification failed on this PR at its previous head, so the release branch was reset to main before adding ${tag}. This PR now carries only ${tag}.`
    : `Verification failed on #${previousNumber}, so the release branch was reset to main before adding ${tag}, and GitHub closed #${previousNumber}. This PR carries only ${tag}.`;
  return [
    what,
    `Dropped from the branch, never published: ${list}.`,
    "A tag is immutable, so a record that failed verification on its content cannot pass on a retry; if a dropped release should still be published, fix the source and tag a new version. If a dropped release failed only on a transient error, re-run its release workflow at that tag and it is queued again.",
    "(camp-publisher#4, camp-publisher#5)",
  ].join("\n\n");
}

/** Comment on the failed PR a reset closed, pointing to its successor. */
export function closedByResetComment(tag, nextNumber) {
  return `Verification failed on this PR, so the release branch was reset to main before adding ${tag}. The reset closed this PR; ${tag} continues in #${nextNumber}. (camp-publisher#5)`;
}

/**
 * After the record is written: make sure an open PR carries the branch,
 * and after a failed-verification reset say what happened on both PRs.
 * GitHub normally closes the red PR during the reset (its head equalled
 * main for a moment); should it still be open, it is reused, because a
 * second PR for the same branch would be refused (camp-publisher#5).
 *
 * state: the ensureReleaseBranch result plus { tag, title, body }.
 * ops: { findOpenPr(), createPr(), updatePr(n, fields), commentPr(n, text) }
 * @returns the open PR that carries the release
 */
export async function settleReleasePr(state, ops) {
  const { previousPr, dropped, reset, tag, title, body } = state;
  let pr = state.pr;
  if (!pr && reset) pr = await ops.findOpenPr();
  if (!pr) {
    pr = await ops.createPr();
  } else if (reset) {
    await ops.updatePr(pr.number, { title, body });
  }
  if (reset) {
    const replaced = previousPr.number !== pr.number;
    await ops.commentPr(pr.number,
      supersededComment(tag, dropped, replaced ? previousPr.number : null));
    if (replaced) {
      await ops.commentPr(previousPr.number, closedByResetComment(tag, pr.number));
    }
  }
  return pr;
}

/** Commit author for the release act: the entry's first maintainer, so
 * the act stays attributed to its author (the App is the committer). */
export function releaseAuthor(entry) {
  const m = (entry.maintainers ?? [])[0] ?? {};
  const name = m.name || m.github || m.gitlab || "camp maintainer";
  const email = m.github
    ? `${m.github}@users.noreply.github.com`
    : "noreply@camp-registry.org";
  return { name, email };
}
