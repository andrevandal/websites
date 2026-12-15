# Versioned CMS rollouts

## Context

The seed fills an empty CMS database once. Later schema and content changes reached deployed stages by hand or by host-local scripts that left no record of what ran where. Reapplying the whole seed overwrites editor-owned data such as menus and bylines. A stage can be deployed before its Worker is running or its CMS is set up, so a change path cannot assume either, and no long-lived API token should be needed.

## Decision

Each CMS site carries numbered, immutable rollouts: a code module plus a frozen payload. CI applies them directly to the stage database through EmDash's public database APIs, after the core migrations and before the new Worker version is uploaded. Staging runs them from main only, so a branch cannot record history that later main deploys would refuse; production runs the files of the promoted commit, so an older artifact never meets newer migrations.

A small runner records every attempt in the stage database with a checksum of both files, and refuses changed, missing, unknown or out-of-order history before any write. It holds an exclusive owner row that is never stolen automatically. Every rollout is idempotent and expand-only: it fills what is missing, adopts what exists and never overwrites editor-owned values. Removing legacy fields is a later, separately reviewed rollout.

Before the first write of a run, the database is dumped in memory as SQL through the libSQL client, encrypted with a key derived from the stage's existing encryption key, stored in the stage bucket and read back. If that fails, nothing is written. A stage whose CMS setup is unfinished leaves its rollouts pending and the deploy continues. Staging deploys of one CMS site share a concurrency group.

## Alternatives rejected

- **Whole-seed synchronization.** The seed is mutable, editor ownership is ambiguous, and unsupported fields would turn it into a second schema engine.
- **A REST runner with an access token.** It needs a running compatible Worker and a token lifecycle, and a failure midway leaves partial HTTP mutations.
- **One transaction around a run.** The database's interactive transactions time out within seconds and cannot span a backup. Short atomic operations, idempotence and the backup replace it.
- **A private backup bucket with its own key.** Stronger separation, but new infrastructure and secrets.

## Consequences

- A run can stop partway. Retrying is safe by design, but nothing rolls back automatically; recovery restores a backup into a new database by hand.
- The stage bucket may be publicly readable, so only ciphertext may be stored there. Every encryption key that protected a backup must be retained, because losing one makes its backups unrecoverable.
- A backup covers rollout writes only, not core migrations or media objects.
- A crash can leave the lock held. Recovery is an explicit operator action after confirming the old job is dead.
- Direct database writes couple the runner to the installed EmDash version. Tests against a real isolated database contain that risk.
- Cache invalidation reaches only the local process; enabling a distributed object cache means extending it.
- GitHub keeps one pending job per concurrency group, so not every pushed commit is staged, and a replaced deploy blocks promoting its commit until it is re-run.
- Once a rollout is recorded, the pipeline refuses any commit that lacks it, so it is no general rollback path. Code rolls back by reactivating a previous Worker version outside the pipeline. Expand-only rollouts keep site changes compatible, but the owner must confirm the core schema still suits that version; the database is not rolled back.
