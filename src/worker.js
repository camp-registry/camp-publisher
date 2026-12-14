// camp-publisher: the publish service (camp-index#66).
//
// POST /publish  { token, component, tag, record }
//   -> 200 { ok: true, pr, branch }
//   -> 4xx { ok: false, code, message }   (codes in src/verify.js)
// GET /healthz -> 200
//
// The service holds the only credential in the flow, scoped to opening
// release PRs on camp-index. Authors hold nothing. index-pr rebuilds
// and verifies every PR from the public tag; merges stay human.

import { createRemoteJWKSet } from "jose";
import { load } from "js-yaml";
import { verifyPublishRequest, PROVIDERS } from "./verify.js";
import {
  appendRelease,
  ensureReleaseBranch,
  queuedTags,
  releaseAuthor,
  settleReleasePr,
} from "./release.js";
import {
  installationToken,
  verificationConclusion,
  updatePr,
  commentPr,
  getBranchSha,
  createBranch,
  forceBranch,
  getFile,
  putFile,
  findOpenPr,
  createPr,
} from "./github.js";

const MAX_BODY = 100_000;

const STATUS = {
  "bad-request": 400,
  "unknown-issuer": 401,
  "invalid-token": 401,
  "expired-token": 401,
  "audience-mismatch": 401,
  "ref-not-tag": 422,
  "tag-mismatch": 422,
  "payload-mismatch": 422,
  "source-not-public": 403,
  "not-claimed": 403,
  "provider-mismatch": 403,
  "not-listed-source": 403,
  "source-moved": 403,
  "unknown-component": 404,
  "tag-already-published": 409,
  "duplicate-version": 409,
};

// One remote JWKS per provider, cached across requests in the isolate.
const jwksCache = new Map();
function providerKeys(provider) {
  if (!jwksCache.has(provider.jwks)) {
    jwksCache.set(provider.jwks, createRemoteJWKSet(new URL(provider.jwks)));
  }
  return jwksCache.get(provider.jwks);
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function publish(request, env) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY) {
    return json(413, { ok: false, code: "bad-request", message: "Request too large." });
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json(400, { ok: false, code: "bad-request", message: "Body must be JSON." });
  }

  // Entry reads go through the contents API as the App, not the raw
  // CDN: API reads are fresh (raw caches ~5 min, so a just-merged
  // claim would be briefly invisible), work against a private
  // rehearsal index, and spend the App's own rate limit.
  const token = await installationToken(env);
  const verdict = await verifyPublishRequest(payload, {
    getKey: providerKeys,
    fetchEntry: async (component) => {
      const type = component.split("_")[0];
      const file = await getFile(env, token, `plugins/${type}/${component}.yml`, "main");
      return file === null ? null : file.text;
    },
  });
  if (!verdict.ok) {
    return json(STATUS[verdict.code] ?? 400, {
      ok: false,
      code: verdict.code,
      message: verdict.message,
    });
  }

  const { component, tag, record } = payload;
  const entryPath = `plugins/${component.split("_")[0]}/${component}.yml`;
  const title = `${component}: release ${tag}`;

  // Rolling per-component branch (#13): base on current main when new,
  // append on top only while a release PR is OPEN. A branch that
  // survived its merged PR is force-reset to main first — appending to
  // it would stack this release on a stale pre-merge base and open a
  // PR born CONFLICTING, with index-pr unable to run (camp-index#176).
  // A red PR is never going to merge: a failed tag record cannot pass
  // on a retry. Reset and carry the new record alone (camp-publisher#4)
  // on a fresh PR: the reset closes the red one (camp-publisher#5).
  const branch = verdict.branch;
  const { pr: openPr, previousPr, dropped, reset } = await ensureReleaseBranch(branch, {
    getBranchSha: (b) => getBranchSha(env, token, b),
    findOpenPr: (b) => findOpenPr(env, token, b),
    createBranch: (b, sha) => createBranch(env, token, b, sha),
    forceBranch: (b, sha) => forceBranch(env, token, b, sha),
    verificationFailed: async (p) =>
      (await verificationConclusion(env, token, p.head.sha)) === "failure",
    queuedTags: async (b) => {
      const [onBranch, onMain] = await Promise.all([
        getFile(env, token, entryPath, b),
        getFile(env, token, entryPath, "main"),
      ]);
      return queuedTags(onBranch?.text ?? null, onMain?.text ?? null);
    },
  });
  let pr = openPr;

  const file = await getFile(env, token, entryPath, branch);
  if (file === null) {
    return json(500, { ok: false, code: "internal", message: "Entry vanished between verification and write." });
  }
  const updated = appendRelease(file.text, record);
  if (updated.refused === "tag-already-published") {
    return json(409, {
      ok: false,
      code: "tag-already-published",
      message: "This tag is already queued on the open release PR.",
    });
  }
  if (updated.refused === "duplicate-version") {
    return json(409, {
      ok: false,
      code: "duplicate-version",
      message: "This version string already exists in the entry's release " +
        "ledger. Release versions are permanently unique; a re-tag without " +
        "a version.php bump usually causes this. Bump $plugin->version and " +
        "$plugin->release, tag the new commit, and publish that instead.",
    });
  }

  // The release act stays attributed to its author: maintainer as git
  // author, the App as committer.
  const entry = load(file.text);
  await putFile(env, token, entryPath, branch, updated.text, file.sha, title,
    releaseAuthor(entry));

  const body =
    `Automated release PR via OIDC trusted publishing (camp-index#66) ` +
    `from ${entry.source} @ ${tag}.\n` +
    `camp CI will independently rebuild the artifact from the tag and ` +
    `verify the recorded hashes before this can merge.`;
  pr = await settleReleasePr(
    { pr, previousPr, dropped, reset, tag, title, body },
    {
      findOpenPr: () => findOpenPr(env, token, branch),
      createPr: () => createPr(env, token, branch, title, body),
      updatePr: (n, fields) => updatePr(env, token, n, fields),
      commentPr: (n, text) => commentPr(env, token, n, text),
    },
  );
  return json(200, { ok: true, pr: pr.html_url, branch });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/healthz") {
      return json(200, { ok: true, service: "camp-publisher" });
    }
    if (url.pathname === "/publish") {
      if (request.method !== "POST") {
        return json(405, { ok: false, code: "bad-request", message: "POST only." });
      }
      try {
        return await publish(request, env);
      } catch (err) {
        // Internal errors say nothing about internals; the author retries
        // or falls back to the PAT path.
        console.error(err.stack ?? String(err));
        return json(500, { ok: false, code: "internal", message: "Internal error; try again or use the PAT fallback." });
      }
    }
    return json(404, { ok: false, code: "bad-request", message: "Unknown path." });
  },
};
