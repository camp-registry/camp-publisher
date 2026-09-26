// GitHub App plumbing: authenticate as camp-registry-publisher and do
// the few repository operations the service needs. The App's whole
// reach is camp-index (Contents + Pull requests, selected-repo
// install); it cannot merge, and index-pr independently re-verifies
// every PR it opens.

import { SignJWT, importPKCS8 } from "jose";

const API = "https://api.github.com";
const UA = "camp-publisher (+https://camp-registry.org)";

async function appJwt(env) {
  const key = await importPKCS8(env.APP_PRIVATE_KEY, "RS256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 540)
    .setIssuer(env.APP_ID)
    .sign(key);
}

async function gh(path, token, init = {}) {
  const resp = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": UA,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...init.headers,
    },
  });
  return resp;
}

export async function installationToken(env) {
  const jwt = await appJwt(env);
  const resp = await gh(
    `/app/installations/${env.INSTALLATION_ID}/access_tokens`,
    jwt,
    { method: "POST" },
  );
  if (!resp.ok) throw new Error(`installation token: HTTP ${resp.status}`);
  return (await resp.json()).token;
}

export async function getBranchSha(env, token, branch) {
  const resp = await gh(
    `/repos/${env.INDEX_REPO}/git/ref/${encodeURIComponent(`heads/${branch}`)}`,
    token,
  );
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`get ref ${branch}: HTTP ${resp.status}`);
  return (await resp.json()).object.sha;
}

export async function createBranch(env, token, branch, fromSha) {
  const resp = await gh(`/repos/${env.INDEX_REPO}/git/refs`, token, {
    method: "POST",
    body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: fromSha }),
  });
  if (!resp.ok) throw new Error(`create branch ${branch}: HTTP ${resp.status}`);
}

export async function forceBranch(env, token, branch, sha) {
  const resp = await gh(
    `/repos/${env.INDEX_REPO}/git/refs/${encodeURIComponent(`heads/${branch}`)}`,
    token,
    { method: "PATCH", body: JSON.stringify({ sha, force: true }) },
  );
  if (!resp.ok) throw new Error(`reset branch ${branch}: HTTP ${resp.status}`);
}

export async function getFile(env, token, path, ref) {
  const resp = await gh(
    `/repos/${env.INDEX_REPO}/contents/${path}?ref=${encodeURIComponent(ref)}`,
    token,
  );
  if (resp.status === 404) return null;
  if (!resp.ok) throw new Error(`get ${path}@${ref}: HTTP ${resp.status}`);
  const data = await resp.json();
  const bytes = Uint8Array.from(atob(data.content.replace(/\n/g, "")), (c) =>
    c.charCodeAt(0),
  );
  return { text: new TextDecoder().decode(bytes), sha: data.sha };
}

export async function putFile(env, token, path, branch, text, sha, message, author) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  const resp = await gh(`/repos/${env.INDEX_REPO}/contents/${path}`, token, {
    method: "PUT",
    body: JSON.stringify({
      message,
      content: btoa(binary),
      branch,
      ...(sha ? { sha } : {}),
      author,
    }),
  });
  if (!resp.ok) throw new Error(`put ${path}@${branch}: HTTP ${resp.status}`);
}

export async function findOpenPr(env, token, branch) {
  const owner = env.INDEX_REPO.split("/")[0];
  const resp = await gh(
    `/repos/${env.INDEX_REPO}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
    token,
  );
  if (!resp.ok) throw new Error(`list prs: HTTP ${resp.status}`);
  const prs = await resp.json();
  return prs[0] ?? null;
}

export async function createPr(env, token, branch, title, body) {
  const resp = await gh(`/repos/${env.INDEX_REPO}/pulls`, token, {
    method: "POST",
    body: JSON.stringify({ title, body, head: branch, base: "main" }),
  });
  if (!resp.ok) throw new Error(`create pr: HTTP ${resp.status}`);
  return await resp.json();
}

// Name of index-pr's aggregate job (camp-index .github/workflows/
// index-pr.yml, job `result`). Its latest conclusion at a PR head is
// the PR's verdict.
const VERIFICATION_CHECK = "Index PR verification result";

/** Conclusion of the latest verification run at a commit ("success",
 * "failure", ...), or null when there is none yet, it is still running,
 * or the lookup is not permitted (a private index needs checks:read;
 * the public one is readable with the App's pull access). Null means
 * "not known to have failed": the caller keeps the plain rolling rule. */
export async function verificationConclusion(env, token, sha) {
  const resp = await gh(
    `/repos/${env.INDEX_REPO}/commits/${sha}/check-runs` +
      `?check_name=${encodeURIComponent(VERIFICATION_CHECK)}&filter=latest`,
    token,
  );
  if (!resp.ok) return null;
  const run = ((await resp.json()).check_runs ?? [])[0];
  if (!run || run.status !== "completed") return null;
  return run.conclusion ?? null;
}

export async function updatePr(env, token, number, fields) {
  const resp = await gh(`/repos/${env.INDEX_REPO}/pulls/${number}`, token, {
    method: "PATCH",
    body: JSON.stringify(fields),
  });
  if (!resp.ok) throw new Error(`update pr #${number}: HTTP ${resp.status}`);
}

export async function commentPr(env, token, number, body) {
  const resp = await gh(`/repos/${env.INDEX_REPO}/issues/${number}/comments`, token, {
    method: "POST",
    body: JSON.stringify({ body }),
  });
  if (!resp.ok) throw new Error(`comment pr #${number}: HTTP ${resp.status}`);
}
