// Verification core of the camp publish service (camp-index #66).
// Everything here is pure decision logic: token in, verdict out.
// I/O (JWKS retrieval, entry fetch, GitHub App plumbing) is injected,
// so the module runs identically under tests, wrangler dev, and the
// eventual production Worker.
//
// Provider model: one token verifier per hosting provider, selected
// by the token's issuer. Soundness rule: the provider's host must
// equal the entry's listed source host, so a token from one provider
// can never publish an entry sourced on another. Ids never collide
// across providers because they are scoped by that binding.
//
// Design source: drafts/oidc-release-flow-exploration.md.

import { jwtVerify, decodeJwt } from "jose";
import { load } from "js-yaml";

export const AUDIENCE = "camp-publish";

// Adapters normalize provider claims to one identity shape:
//   repo       full path of the repository/project ("owner/name")
//   repoId     permanent numeric id (string or number; compared as string)
//   tagName    the tag the token was minted at, or null for branch refs
//   visibility "public"/"private"/..., or undefined when the provider
//              does not say (then the check is skipped; index-pr still
//              rebuilds from the public tag and catches it late)
export const PROVIDERS = {
  "https://token.actions.githubusercontent.com": {
    name: "github",
    host: "github.com",
    jwks: "https://token.actions.githubusercontent.com/.well-known/jwks",
    map: (c) => ({
      repo: c.repository,
      repoId: c.repository_id,
      tagName: c.ref_type === "tag" && typeof c.ref === "string" && c.ref.startsWith("refs/tags/")
        ? c.ref.slice("refs/tags/".length)
        : null,
      visibility: c.repository_visibility,
    }),
  },
  // GitLab's `ref` claim is the short name (CI_COMMIT_REF_NAME), not
  // a refs/ path. Shapes to be reconfirmed against the exputo probe.
  "https://gitlab.com": {
    name: "gitlab",
    host: "gitlab.com",
    jwks: "https://gitlab.com/oauth/discovery/keys",
    map: (c) => ({
      repo: c.project_path,
      repoId: c.project_id,
      tagName: c.ref_type === "tag" && typeof c.ref === "string" ? c.ref : null,
      visibility: c.project_visibility,
    }),
  },
};

const FRANKENSTYLE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

// Refusal codes are the author's entire feedback surface. Messages are
// plain and actionable; the Worker returns them verbatim as JSON.
const REFUSALS = {
  "bad-request": "The request payload is malformed.",
  "unknown-issuer": "The OIDC token issuer is not a supported provider (github.com and gitlab.com are).",
  "invalid-token": "The OIDC token failed verification.",
  "expired-token": "The OIDC token has expired. Tokens are short-lived; re-run the workflow.",
  "audience-mismatch": `The OIDC token audience must be "${AUDIENCE}". Mint it with that audience.`,
  "ref-not-tag": "Releases are published from tags only. This token was minted on a branch ref; run the workflow at the release tag (camp-tools#15).",
  "tag-mismatch": "The token was minted at a different ref than the tag in the request.",
  "payload-mismatch": "The release record does not match the requested component/tag.",
  "source-not-public": "Publishing requires a public repository: camp CI rebuilds every release from the public tag.",
  "unknown-component": "No camp entry exists for this component.",
  "not-claimed": "This entry is unclaimed (Tier 0). Claim it first; ownership at claim time is what authorizes publishing.",
  "provider-mismatch": "The token's identity provider does not match the host of the entry's listed source.",
  "not-listed-source": "The repository this token was minted in is not the listed source of the entry.",
  "source-moved": "The listed source repository appears to have been renamed or transferred. Update the listing (source repoint) first; publishing resumes after that review.",
  "tag-already-published": "This tag is already in the entry's release ledger. A post-tag fix means a new version.",
};

function refuse(code, detail) {
  return { ok: false, code, message: REFUSALS[code], ...(detail ? { detail } : {}) };
}

// Parse an entry's source URL into { host, path }. GitLab paths may be
// nested (group/subgroup/project), so keep the full path.
function parseSource(source) {
  const m = /^https:\/\/([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(source ?? "");
  if (!m) return null;
  const [, host, path] = m;
  return path.includes("/") ? { host, path } : null;
}

/**
 * Verify one publish request.
 *
 * @param {object} payload  { token, component, tag, record }
 * @param {object} deps     {
 *   getKey:     provider => jose key resolver (remote JWKS in prod,
 *               local keys in tests),
 *   fetchEntry: async component => entry YAML text from camp-index
 *               main, or null when the file does not exist,
 * }
 * @returns {Promise<object>} { ok: true, provider, identity, claims,
 *                              entry, branch }
 *                            or { ok: false, code, message }
 */
export async function verifyPublishRequest(payload, deps) {
  const { token, component, tag, record } = payload ?? {};
  if (
    typeof token !== "string" ||
    typeof component !== "string" ||
    !FRANKENSTYLE.test(component) ||
    typeof tag !== "string" ||
    !tag.length ||
    typeof record !== "object" ||
    record === null
  ) {
    return refuse("bad-request");
  }

  // 1. Pick the provider from the (unverified) issuer claim, then
  //    verify signature, issuer, audience, and lifetime against that
  //    provider's keys. The unverified read only selects which trusted
  //    key set to check; a forged issuer fails verification.
  let provider;
  try {
    provider = PROVIDERS[decodeJwt(token).iss];
  } catch {
    return refuse("invalid-token");
  }
  if (!provider) return refuse("unknown-issuer");

  let claims;
  try {
    ({ payload: claims } = await jwtVerify(token, deps.getKey(provider), {
      issuer: Object.keys(PROVIDERS).find((iss) => PROVIDERS[iss] === provider),
      audience: AUDIENCE,
    }));
  } catch (err) {
    if (err?.code === "ERR_JWT_EXPIRED") return refuse("expired-token");
    if (err?.code === "ERR_JWT_CLAIM_VALIDATION_FAILED" && err.claim === "aud") {
      return refuse("audience-mismatch");
    }
    return refuse("invalid-token");
  }
  const identity = provider.map(claims);

  // 2. The ref: tags only, and exactly the requested tag. ref_type
  //    makes the tag-main guard unforgeable rather than a template
  //    courtesy.
  if (identity.tagName === null) return refuse("ref-not-tag");
  if (identity.tagName !== tag) return refuse("tag-mismatch");

  // 3. A private repo can never be a valid listed source: index-pr
  //    rebuilds from the public tag and would fail later anyway. Fail
  //    fast with a reason instead. Skipped when the provider does not
  //    state visibility.
  if (identity.visibility !== undefined && identity.visibility !== "public") {
    return refuse("source-not-public");
  }

  // 4. Internal consistency of the request. Light checks only: the
  //    record is untrusted input regardless — index-pr rebuilds and
  //    verifies everything from the public tag.
  if (record.tag !== tag) return refuse("payload-mismatch");
  if (typeof record.version !== "string" || !/^[0-9a-f]{40}$/.test(record.commit ?? "")) {
    return refuse("payload-mismatch");
  }

  // 5. The entry: exists, claimed, sourced on this provider, and this
  //    repo is its listed source.
  const entryText = await deps.fetchEntry(component);
  if (entryText === null) return refuse("unknown-component");
  const entry = load(entryText);
  if (entry?.component !== component) return refuse("unknown-component");
  if (!Number.isInteger(entry.tier) || entry.tier < 1) return refuse("not-claimed");

  const source = parseSource(entry.source);
  if (!source) return refuse("not-listed-source");
  if (source.host !== provider.host) return refuse("provider-mismatch");
  const nameMatches =
    String(identity.repo ?? "").toLowerCase() === source.path.toLowerCase();

  const recordedId = entry["source-repo-id"];
  if (recordedId !== undefined && recordedId !== null) {
    // The id is the hard identity: immutable through renames and
    // transfers. A name mismatch on a matching id is the soft stop —
    // one human checkpoint (listing repoint) per ownership change.
    if (String(identity.repoId) !== String(recordedId)) {
      return refuse("not-listed-source");
    }
    if (!nameMatches) return refuse("source-moved");
  } else if (!nameMatches) {
    // Bootstrap: entries predating the source-repo-id field fall back
    // to the name check until the one-time backfill lands.
    return refuse("not-listed-source");
  }

  // 6. The ledger: duplicate tags refuse. Free, because the ledger IS
  //    the entry file we already hold.
  if ((entry.releases ?? []).some((r) => r?.tag === tag)) {
    return refuse("tag-already-published");
  }

  return {
    ok: true,
    provider: provider.name,
    identity,
    claims,
    entry,
    // Rolling per-component branch (the #13 commitment): a second
    // release appends to the open PR instead of opening a new one.
    branch: `release-request/${component}`,
  };
}
