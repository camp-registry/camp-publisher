// Append one release record to an entry file. The write surface of the
// whole service is exactly this function: authors send a record, never
// an entry file, so publishing cannot mechanically touch anything but
// the releases ledger. index-pr's append-only check and full rebuild
// remain the real gate; this just refuses to be a vehicle for more.

import { load, dump } from "js-yaml";

// Schema order of a release record (index-entry.schema.json). Unknown
// keys are dropped, not rejected: the record is untrusted input and
// index-pr re-verifies content; shape policing here is hygiene.
const RECORD_KEYS = [
  "version",
  "tag",
  "commit",
  "moodle-version",
  "supported-moodle",
  "php-min",
  "dependencies",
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
 *   branch, no open PR   -> force-reset to main first   (stale survivor)
 *
 * ops: { getBranchSha(branch), findOpenPr(branch),
 *        createBranch(branch, sha), forceBranch(branch, sha) }
 * @returns the open PR to keep appending to, or null when the caller
 * should open a fresh one after its write.
 */
export async function ensureReleaseBranch(branch, ops) {
  const branchSha = await ops.getBranchSha(branch);
  if (branchSha === null) {
    await ops.createBranch(branch, await ops.getBranchSha("main"));
    return null;
  }
  const pr = await ops.findOpenPr(branch);
  if (pr) return pr;
  await ops.forceBranch(branch, await ops.getBranchSha("main"));
  return null;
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
