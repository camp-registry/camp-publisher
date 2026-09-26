# camp-publisher

camp's OIDC trusted-publishing service (design and consensus:
[camp-index#66]). A stateless Cloudflare Worker that lets plugin
authors publish releases from their own CI with **no token, no
secrets, no fork**: the author's workflow proves its identity with a
signed OIDC token from its CI provider, and this service — the only
credential holder in the flow — opens the release PR on camp-index.

[camp-index#66]: https://github.com/camp-registry/camp-index/issues/66

## Flow

1. The author's release workflow (GitHub Actions or GitLab CI) builds
   the release record with camp-tools at the tag, mints an OIDC
   identity token with audience `camp-publish`, and POSTs both to
   `/publish`.
2. The service verifies the token against the provider's published
   keys and checks one authorization fact: the repository the token
   was minted in is the listed source of a claimed (Tier 1+) entry,
   by permanent numeric repository id (`source-repo-id`).
3. Acting as the `camp-registry-publisher` GitHub App (scoped to
   camp-index only), it appends the release record to the entry on a
   rolling `release-request/<component>` branch and opens (or updates)
   the PR. The maintainer is the git author; the App is the committer.
   If the open PR's verification has failed, the branch is reset to
   main first and the PR carries the new record alone; a PR comment
   lists what was dropped (camp-publisher#4).
4. Unchanged from every other path: camp CI independently rebuilds the
   artifact from the public tag and verifies the record before a human
   merges.

## Identity rules

- Provider is selected by the token issuer (github.com, gitlab.com)
  and must match the entry's listed source host.
- The numeric repo id is the hard identity; it survives renames and
  transfers. Id match with a differing path is a soft stop: the
  listing needs a repoint (a reviewed act) before publishing resumes.
- Tags only (`ref_type`), public repos only, duplicate tags refused.

## Development

```
npm install
npm test          # verification + release-append suites, no network
npm run dev       # wrangler dev
```

Deploy: `npm run deploy` (Workers config in wrangler.toml; the App
private key lives only as a Worker secret, `APP_PRIVATE_KEY`, PKCS8).
