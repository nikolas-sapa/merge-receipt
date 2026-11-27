# Merge Receipt

A personal, persistent, read-only agent that answers one narrow question: did the pull request you expected merge, and do the paths you planned around still appear in its diff?

Where a CI/status check tells you a PR is stale or open, Merge Receipt compares the paths you saved *before* merge against the actual merged file list — so a merged PR that dropped your file surfaces as `merged_missing_paths` instead of a silent green.

## Setup

Node.js 20+ (verified on v26). Zero dependencies, built-ins only, no network use unless you run `check`.

```sh
# save one receipt per working directory (refuses to overwrite)
node receipt.mjs save owner/repo#123 "publish the follow-up" src/policy.ts README.md

# later, in the same directory
node receipt.mjs check          # default backend: Sprites GitHub connector
node receipt.mjs check --public # smoke path: unauthenticated api.github.com
```

## Backends

- **Default** reads `SPRITES_GITHUB_GATEWAY`, which must be exactly `https://api.sprites.dev/v1/gateway/github/<connection-id>` — no query string, fragment, or embedded credentials. Copy the gateway base from your Fly connector's API Usage snippet and omit the endpoint suffix. Restrict connector access to only the Sprite running this tool, and pass the variable privately (Sprite env, never committed). Output is labeled `source: "sprites"`. The connector supplies GitHub auth; this tool never reads connector credentials itself.
- **`--public`** hits `https://api.github.com` unauthenticated, for smoke checks against public repos only. Output is labeled `source: "public"`.

There is no fallback between the two. HTTP errors, schema surprises, truncated diffs (`files` count ≠ `changed_files`), and duplicate filenames all exit 1.

## Verdicts

| Verdict | Meaning | Next action |
|--|--|--|
| `waiting` | PR still open | `stay waiting` |
| `closed_unmerged` | PR closed without merge | `reopen/replace` |
| `merged_missing_paths` | merged, but some expected paths absent from the diff | `inspect missing paths` |
| `merged_paths_present` | merged and every expected path is in the diff | your saved next action |

A file entry with `status: "removed"` does not count as present. For renames only the new filename counts (the API's `filename` field).

## Non-goals

- No Markdown/PR-body parsing, no repo edits, no writes to any remote.
- Does not judge implementation correctness — a path present in the diff says nothing about whether the file still exists or the change is right.
- One receipt per directory, one saved action. Not a scheduler or daemon.
- No connector auth: without `SPRITES_GITHUB_GATEWAY` the default check refuses before any request.

## Test

```sh
node --test receipt.test.mjs
```
