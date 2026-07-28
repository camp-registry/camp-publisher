import { test, before } from "node:test";
import assert from "node:assert/strict";
import { SignJWT, generateKeyPair } from "jose";
import { verifyPublishRequest, AUDIENCE } from "../src/verify.js";

// ---- fixtures ---------------------------------------------------------

const GH_ISS = "https://token.actions.githubusercontent.com";
const GL_ISS = "https://gitlab.com";

const REPO = "davidpesce/moodle-logstore_xapi";
const REPO_ID = 123456;

const ENTRY = `
component: logstore_xapi
source: https://github.com/${REPO}
source-repo-id: ${REPO_ID}
maintainers:
- name: David Pesce
  github: davidpesce
tier: 2
releases:
- version: 5.1.0
  tag: v5.1.0
  commit: 247d9aef1c49fc8331ce3cb3486ec312516d3654
  zip-sha256: e191f80ae05c7fb704b886171a63a23a927a5d83f9bc92c933c3c7be3af2a43d
`;

const ENTRY_NO_ID = ENTRY.replace(/^source-repo-id:.*\n/m, "");
const ENTRY_TIER0 = ENTRY.replace("tier: 2", "tier: 0");

// A GitLab-sourced entry, nested-group path included on purpose.
const GL_PROJECT = "campus/plugins/moodle-local_mail";
const GL_PROJECT_ID = 987654;
const GL_ENTRY = `
component: local_mail
source: https://gitlab.com/${GL_PROJECT}
source-repo-id: ${GL_PROJECT_ID}
tier: 1
releases: []
`;

const RECORD = {
  version: "5.2.0",
  tag: "v5.2.0",
  commit: "a".repeat(40),
  "zip-sha256": "b".repeat(64),
};

// Claim sets modeled on each provider's documented OIDC payload; the
// probe runs (camp-oidc-claims-probe on both hosts) ground-truth them.
function ghClaims(overrides = {}) {
  return {
    repository: REPO,
    repository_id: String(REPO_ID),
    repository_owner: "davidpesce",
    repository_visibility: "public",
    ref: "refs/tags/v5.2.0",
    ref_type: "tag",
    event_name: "push",
    job_workflow_ref: `${REPO}/.github/workflows/camp-release.yml@refs/tags/v5.2.0`,
    ...overrides,
  };
}

function glClaims(overrides = {}) {
  return {
    project_path: GL_PROJECT,
    project_id: String(GL_PROJECT_ID),
    namespace_path: "campus/plugins",
    project_visibility: "public",
    ref: "v2.18.0",
    ref_type: "tag",
    pipeline_source: "push",
    ...overrides,
  };
}

let ghKey, glKey, evilKey, deps;

async function forge(c, { iss = GH_ISS, aud = AUDIENCE, exp = "5m", key } = {}) {
  const signWith = key ?? (iss === GL_ISS ? glKey : ghKey);
  return new SignJWT(c)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(iss)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(signWith.privateKey);
}

function request(token, over = {}) {
  return { token, component: "logstore_xapi", tag: "v5.2.0", record: RECORD, ...over };
}

function glRequest(token, over = {}) {
  const record = { ...RECORD, version: "2.18.0", tag: "v2.18.0" };
  return { token, component: "local_mail", tag: "v2.18.0", record, ...over };
}

before(async () => {
  ghKey = await generateKeyPair("RS256");
  glKey = await generateKeyPair("RS256");
  evilKey = await generateKeyPair("RS256");
  deps = {
    getKey: (provider) => (provider.name === "gitlab" ? glKey.publicKey : ghKey.publicKey),
    fetchEntry: async (c) =>
      c === "logstore_xapi" ? ENTRY : c === "local_mail" ? GL_ENTRY : null,
  };
});

// ---- the happy paths --------------------------------------------------

test("valid GitHub request verifies and yields the rolling branch", async () => {
  const v = await verifyPublishRequest(request(await forge(ghClaims())), deps);
  assert.equal(v.ok, true);
  assert.equal(v.provider, "github");
  assert.equal(v.branch, "release-request/logstore_xapi");
  assert.equal(v.entry.component, "logstore_xapi");
});

test("valid GitLab request verifies, nested group path included", async () => {
  const v = await verifyPublishRequest(glRequest(await forge(glClaims(), { iss: GL_ISS })), deps);
  assert.equal(v.ok, true);
  assert.equal(v.provider, "gitlab");
  assert.equal(v.branch, "release-request/local_mail");
});

test("listed source name match is case-insensitive", async () => {
  const t = await forge(ghClaims({ repository: "DavidPesce/Moodle-logstore_xapi" }));
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.ok, true);
});

// ---- provider binding -------------------------------------------------

test("GitHub token cannot publish a GitLab-sourced entry", async () => {
  const t = await forge(
    ghClaims({ repository: GL_PROJECT, repository_id: String(GL_PROJECT_ID), ref: "refs/tags/v2.18.0" }),
  );
  const v = await verifyPublishRequest(glRequest(t), deps);
  assert.equal(v.code, "provider-mismatch");
});

test("unknown issuer refuses before any key fetch", async () => {
  const t = await forge(ghClaims(), { iss: "https://gitlab.example.edu", key: evilKey });
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "unknown-issuer");
});

test("forged issuer naming a real provider still fails signature verification", async () => {
  const t = await forge(ghClaims(), { key: evilKey });
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "invalid-token");
});

// ---- token refusals ---------------------------------------------------

test("wrong audience refuses: a token minted for any other service never publishes", async () => {
  const t = await forge(ghClaims(), { aud: "https://github.com/davidpesce" });
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "audience-mismatch");
});

test("expired token refuses", async () => {
  const t = await forge(ghClaims(), { exp: "-1m" });
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "expired-token");
});

test("garbage token refuses", async () => {
  const v = await verifyPublishRequest(request("not.a.jwt"), deps);
  assert.equal(v.code, "invalid-token");
});

// ---- ref refusals (the tag-main guard, unforgeable) -------------------

test("branch-ref GitHub token refuses even when the payload names a tag", async () => {
  const t = await forge(ghClaims({ ref: "refs/heads/main", ref_type: "branch" }));
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "ref-not-tag");
});

test("branch-ref GitLab token refuses", async () => {
  const t = await forge(glClaims({ ref: "main", ref_type: "branch" }), { iss: GL_ISS });
  const v = await verifyPublishRequest(glRequest(t), deps);
  assert.equal(v.code, "ref-not-tag");
});

test("token minted at a different tag than requested refuses", async () => {
  const t = await forge(ghClaims({ ref: "refs/tags/v9.9.9" }));
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "tag-mismatch");
});

test("private-repo token fails fast: camp rebuilds from the public tag", async () => {
  const t = await forge(ghClaims({ repository_visibility: "private" }));
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "source-not-public");
});

test("missing visibility claim skips the fast-fail (index-pr still catches it late)", async () => {
  const t = await forge(ghClaims({ repository_visibility: undefined }));
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.ok, true);
});

// ---- entry / authorization refusals -----------------------------------

test("unknown component refuses", async () => {
  const t = await forge(ghClaims());
  const v = await verifyPublishRequest(request(t, { component: "mod_nonexistent" }), deps);
  assert.equal(v.code, "unknown-component");
});

test("tier 0 entry refuses: claim-time ownership is the authorization root", async () => {
  const t = await forge(ghClaims());
  const v = await verifyPublishRequest(request(t), {
    ...deps,
    fetchEntry: async () => ENTRY_TIER0,
  });
  assert.equal(v.code, "not-claimed");
});

test("different repo id refuses: name resurrection gets the right name, wrong id", async () => {
  const t = await forge(ghClaims({ repository_id: "999999" }));
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "not-listed-source");
});

test("id matches but name differs: soft stop until the listing is repointed", async () => {
  const t = await forge(ghClaims({ repository: "new-owner/moodle-logstore_xapi" }));
  const v = await verifyPublishRequest(request(t), deps);
  assert.equal(v.code, "source-moved");
});

test("GitLab transfer gets the same soft stop", async () => {
  const t = await forge(glClaims({ project_path: "new-group/moodle-local_mail" }), { iss: GL_ISS });
  const v = await verifyPublishRequest(glRequest(t), deps);
  assert.equal(v.code, "source-moved");
});

test("bootstrap entry without source-repo-id: name match suffices", async () => {
  const t = await forge(ghClaims());
  const v = await verifyPublishRequest(request(t), {
    ...deps,
    fetchEntry: async () => ENTRY_NO_ID,
  });
  assert.equal(v.ok, true);
});

test("bootstrap entry without source-repo-id: name mismatch refuses", async () => {
  const t = await forge(ghClaims({ repository: "attacker/moodle-logstore_xapi" }));
  const v = await verifyPublishRequest(request(t), {
    ...deps,
    fetchEntry: async () => ENTRY_NO_ID,
  });
  assert.equal(v.code, "not-listed-source");
});

// ---- ledger + payload refusals ----------------------------------------

test("tag already in the release ledger refuses", async () => {
  const t = await forge(ghClaims({ ref: "refs/tags/v5.1.0" }));
  const record = { ...RECORD, version: "5.1.0", tag: "v5.1.0" };
  const v = await verifyPublishRequest(request(t, { tag: "v5.1.0", record }), deps);
  assert.equal(v.code, "tag-already-published");
});

test("record tag disagreeing with the request refuses", async () => {
  const t = await forge(ghClaims());
  const v = await verifyPublishRequest(
    request(t, { record: { ...RECORD, tag: "v5.1.9" } }),
    deps,
  );
  assert.equal(v.code, "payload-mismatch");
});

test("record without a 40-hex commit refuses", async () => {
  const t = await forge(ghClaims());
  const v = await verifyPublishRequest(
    request(t, { record: { ...RECORD, commit: "HEAD" } }),
    deps,
  );
  assert.equal(v.code, "payload-mismatch");
});

test("malformed component name refuses before any I/O", async () => {
  const v = await verifyPublishRequest(
    request("x.y.z", { component: "Not_Frankenstyle!" }),
    { getKey: () => { throw new Error("must not be called"); }, fetchEntry: () => { throw new Error("must not be called"); } },
  );
  assert.equal(v.code, "bad-request");
});
