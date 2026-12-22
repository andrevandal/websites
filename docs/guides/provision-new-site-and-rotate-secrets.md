# Configure a website and rotate runtime secrets

The website key is its directory name under `websites`, not its canonical domain. Current keys are `bellypao`, `brunabraz`, `clinicamauricioaraujo`, `gruice`, `kapitaldosdoces`, `mjdtransporte`, `pedrohenridesign`, `transportugal` and `vandallabs`. The Astro `site` setting defines the canonical customer URL.

## Add a site

`bun run website:new <site-id>` scaffolds an Astro website. Review its canonical URL, Moon tasks, Worker names, package scope, release mapping and content notice before submitting a PR. Use the new-website issue template to identify the content owner and permissions. The generator does not establish rights or provision infrastructure.

The four non-CMS sites remain Astro server applications. Their Astro config sets a nonempty `S3_PUBLIC_URL` default and declares the public server-env schema; asset readers pass that typed default to `assetUrl`. Do not inject this default from Moon, CI, a generator recipe or a replacement config file. Runtime public-base overrides still win.

## Staging behind Access

Non-production hosts are not public: a site's staging hostname and its `<site>-staging` Worker, whose Workers Previews carry the pull request deploys, sit behind the operator-created Cloudflare Access application `Protect staging websites`. Its `Service Auth` policy admits the CI service token and `Preview reviewers` admits people. Production hosts and Workers stay public.

Each site declares its staging hostname in its own `cloudflare.config.ts`, for example `defineSiteConfig({ name: "vandallabs", stagingHostname: "beta.vandallabs.com.br" })`. `bun run website:new <domain-style-slug>` writes it as `beta.<slug>`. A site without a domain yet (`workersDev: true`) omits it, and only its Worker is protected; any other site without one fails the staging deploy.

The staging deploy (`scripts/deploy.ts version-upload --stage staging`) runs `ensureStagingAccess` after the staging Worker exists. It finds the application by name, adds only the destinations the site is missing (a `preview_worker` destination for `<site>-staging` and a `public` one for the staging hostname), writes the application back with its other settings and policy ids, and does nothing when both are present. A destination already held by any other Access application (Cloudflare allows one application per destination) counts as present and is logged, not moved. It never removes a destination.

`CLOUDFLARE_API_TOKEN` needs the account permission **Access: Apps and Policies Edit** besides its deploy permissions. Without it the staging deploy fails with an error naming that permission. Fix it on the token; do not skip the step.

Known limitation: the write sends a fixed list of application fields taken from a call that worked, not the full application read back. A writable field outside that list would be dropped on write. If that happens, switch `ensureStagingAccess` to read-merge-write of the full application.

To revert one site, delete its two destinations (the staging hostname and the `<site>-staging` Worker) in Zero Trust, Access controls, Applications. The next staging deploy adds them back, so to make that lasting also remove the `ensureStagingAccess` call from `scripts/deploy.ts`. Deleting the whole application makes staging public again and makes the next staging deploy fail with "not found".

## Public assets

Original assets use `https://files.vandal.services/<site-key>`. This is an allowed public service, not a private infrastructure endpoint. No asset upload or bucket migration is part of this guide. Public access does not grant reuse rights; see each site's `CONTENT-LICENSE.md`.

Vandal Labs owner-facing asset URLs remain available even when no page currently consumes them:

- Cover: `https://files.vandal.services/vandallabs/cover.png`
- Social image: `https://files.vandal.services/vandallabs/og-image.png`
- WhatsApp profile: `https://files.vandal.services/vandallabs/whatsapp-profile.png`

Seeds contain committed public media URLs. CMS runtime URL resolution uses a nonempty `S3_PUBLIC_URL` first; otherwise both `S3_ENDPOINT` and `S3_BUCKET` are required. Joining endpoint and bucket normalizes their boundary slash. Supplying only one is not a public base. Local CMS development uses local uploads instead.

## Configuration owners

| Configuration                                               | Owner and stage                                                                            |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Non-CMS public asset default                                | Site Astro config; no mandatory asset secret                                               |
| Standard CMS runtime secrets                                | Infisical website path, separately in `staging` and `production`                           |
| `IMAGES_BASE_URL`                                           | GitHub environment secret injected by deployment; selected CMS previews use an empty value |
| `CF_ACCESS_TEAM_DOMAIN`                                     | GitHub secret used only for selected preview builds                                        |
| `CF_ACCESS_AUDIENCE`, `S3_ENDPOINT`, `S3_BUCKET` (previews) | Cloudflare Preview Base on `<site>-staging`, never standard runtime                        |
| Cloudflare, release and optional cache credentials          | GitHub CI secrets                                                                          |

CI reads Infisical only for the CMS sites (`brunabraz`, `kapitaldosdoces` and `pedrohenridesign`), from `/websites/<site-key>`. The production environment slug is **`production`**, not an abbreviation. OIDC subjects are scoped to `repo:andrevandal/websites:environment:staging` or `repo:andrevandal/websites:environment:production`. Repository variables select the Infisical identity/project and optional domain. Fork checks receive none of these credentials.

## Standard CMS runtime inventory

The seven mandatory keys for each standard CMS stage are:

- `TURSO_DATABASE_URL`
- `TURSO_AUTH_TOKEN`
- `S3_ENDPOINT`
- `S3_BUCKET`
- `S3_ACCESS_KEY_ID`
- `S3_SECRET_ACCESS_KEY`
- `EMDASH_ENCRYPTION_KEY`

`S3_PUBLIC_URL` is optional and derives from the validated S3 endpoint/bucket when absent. An explicitly empty supplied value is rejected, including an empty optional public URL, so uploads cannot inherit a stale value. Validation reports key names, not values. `CF_ACCESS_AUDIENCE` is filtered out of standard stage uploads.

Non-CMS targets have no mandatory keys and skip Infisical export. The deploy tool accepts their empty-file fallback. For a credential-free CLI check, point `SITE_SECRETS_FILE` at an empty temporary file and run `bun scripts/deploy.ts check-secrets bellypao --stage staging`.

## First-time CMS content on staging and production

For each standard CMS stage, deploy and apply core migrations first. Protect the setup route, then complete the admin wizard with sample content OFF. Do not let the wizard import content: its media downloader would upload duplicate objects under generated keys.

An operator then exports that stage's Infisical `/websites/<site-key>` secrets to the same dotenv file used by the deploy commands. Set `SITE_SECRETS_FILE` to its path; the default is `.site-secrets.env` in the repository root. Keep the file private and out of Git. From the repository root:

```sh
moon run sun-ui-emdash:build
SITE_SECRETS_FILE=/private/staging.env bun scripts/deploy.ts seed-content brunabraz --stage staging --dry-run
SITE_SECRETS_FILE=/private/staging.env bun scripts/deploy.ts seed-content brunabraz --stage staging
SITE_SECRETS_FILE=/private/production.env bun scripts/deploy.ts seed-content pedrohenridesign --stage production --dry-run
SITE_SECRETS_FILE=/private/production.env bun scripts/deploy.ts seed-content pedrohenridesign --stage production
```

Use either CMS site key with either stage, always with that stage's credentials. `--stage` labels the operation and validates the exported secrets; it does not fetch Infisical secrets or derive the database or bucket name. `S3_BUCKET` chooses the stage bucket, normally `<site-key>-staging` for staging and `<site-key>` for production.

Bruna Braz's `seed/seed.json` is structural only: public pages, schemas, settings, author and menus, without sample posts, categories or testimonials. Use this structural seed through `seed-content` on staging and production. The separate `seed/seed-demo.json` is opt-in for local development and reviewed previews only; never apply it to a standard stage. `--seed-path <file>` selects another seed relative to the website directory (or by absolute path); leaving it out keeps the structural default.

The command checks every distinct `$media` URL anywhere in `seed/seed.json`, including settings, SEO and byline extension metadata. Each URL must have the same origin as `S3_ENDPOINT` and start with `/<site-key>/`; the remaining percent-decoded path is the canonical object key. It reads that key from the selected stage bucket and computes EmDash's exact content hash. Invalid URLs or missing objects stop the run before database writes, including in dry-run mode. Dry-run lists candidate keys without opening the database or applying the seed.

The write run registers ready media rows on those existing keys, preserving filename and alt text. It leaves already registered rows alone; an existing row must be ready and match the object's hash. It then applies the core EmDash seed with content enabled and conflicts skipped. EmDash still downloads public seed URLs to check hashes, but reuses matching media rows instead of uploading. An upload guard rejects any attempt to create a duplicate object. Registration and seed application share a database transaction: failed downloads or attempted uploads roll back both, so a corrected retry can succeed. The summary reports registered, already registered, reused/skipped media and content counts. Reruns add no media rows for registered keys and skip existing content.

This deliberately uses media-library rows, not external media or `--skip-media`. The accepted trade-off is that deleting one of these items from the EmDash media library can delete the canonical bucket object that other pages or code use. Do not delete canonical library items casually. Unlike the local `seed` task, `seed-content` does not apply the repository's SEO or byline extensions (including avatars and custom fields); their metadata is still scanned for media registration. Configure those values in the stage's admin. Core seeding can replace menu items on rerun; preserve editorial menu changes before applying it again.

## Versioned CMS rollouts

After a stage's first seed, schema and content changes reach its database as numbered rollouts under `websites/<site>/seed/migrations`, for the CMS sites only. CI applies them after the core EmDash migrations and before the new Version is uploaded: to staging from main, to production from the promoted commit's files. Staging history is immutable, so the manual deploy workflow accepts these two sites from main only. `seed-content` is only the first-time baseline; never rerun it for a change.

### Run one by hand

Run a rollout by hand from a clean checkout of the commit deployed to that stage. Each attempt records the checkout's commit, and a branch or a dirty tree can record a rollout that later deploys from main refuse. A run that writes also needs the storage client built once, with `moon run sun-ui-emdash:build`; without it the backup step fails and nothing is written. A dry run and a run with nothing pending do not need it.

```sh
SITE_SECRETS_FILE=/private/staging.env bun scripts/deploy.ts rollout --site brunabraz --stage staging --dry-run
SITE_SECRETS_FILE=/private/staging.env bun scripts/deploy.ts rollout --site brunabraz --stage staging
```

`--stage` is `staging` or `production`; previews are never rolled out. The command reads the same stage secrets file as the others (no API token or admin session) and asks for each key only when a step needs it: the database keys (`TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`) once the site has rollouts, the backup keys (the `S3_*` credentials and `EMDASH_ENCRYPTION_KEY`) once an initialized stage has pending work, a dry run included. A site with nothing pending needs no backup key. `--dry-run` reads the setup marker, the history and the lock, checks the history for edited, unknown or misplaced rollouts and lists what is pending, writing no backup, lock, table or content. It does not run a rollout, so it cannot tell whether a pending rollout's prerequisites (for example a byline or media row it fills) exist: a clean dry run does not predict success. The log lists rollout ids, never secret values or the backup object.

### Write a rollout

Add a numbered pair under the site's `seed/migrations`: `NNNN-name.ts` exporting `up(db)`, and `NNNN-name.json`, its frozen payload. The prefix is fixed-width and unique. A recorded rollout is immutable: the history stores a checksum of both files, and a run stops before any write if a pair was edited, is missing, is unknown to the code or was inserted before an applied one. Change behavior with a new pair, and never read the live `seed.json` from a rollout: later seed edits must not change what was applied.

`up` returns how many changes it made. It must be safe to repeat and add only what is missing: fill absent values, keep editor-owned ones, and report 0 when everything is already in place (the rollout is then recorded as adopted). Rollouts stay compatible with the Worker still serving. Removing legacy fields is a later, separately reviewed rollout.

### Pending, adopted and failed

- A stage whose CMS setup is not finished is `uninitialized`: every rollout stays pending, nothing is written and the deploy goes on. Finish setup and `seed-content`; the next deploy of that stage applies them.
- On an initialized stage a missing required entry or media row fails the run rather than being skipped. A stage that already holds a rollout's result adopts it without content writes or new revisions; the run still takes a backup and records the rollout as adopted.
- A failed run keeps what it completed, records the failure and stops later rollouts. A retry takes a fresh backup and checks the real data again. Nothing is rolled back automatically.

### Older commits and rollback

Once a stage has recorded a rollout, the pipeline refuses to deploy or promote a commit that lacks it, such as an earlier commit of that site. The run stops at the rollout step, before the upload and without writing, because the history names a rollout that commit does not have, so promoting an older commit is not a general rollback. To roll the running code back, an owner reactivates a previous Worker Version in Cloudflare, outside the pipeline. Rollouts only add what an older Version can ignore, but that says nothing about EmDash's core migrations, which may have changed the core schema since: confirm that the older Version works with the current core schema first. The database is never rolled back automatically.

### Backups

Before its first write, control tables included, a run reads the stage database through the libSQL client in one read-only snapshot and writes a logical SQL dump in memory (the server's `/dump` endpoint is not used), encrypts it (AES-256-GCM, key derived from the stage's `EMDASH_ENCRYPTION_KEY`, bound to the site and stage), stores it in the stage bucket under `_cms-rollout-backups/<site>/<stage>/` and reads it back. If any step fails, nothing is written. The bucket can be public, so only ciphertext is stored; it is never registered as media and its object key stays out of logs, but the history table `_website_rollouts` records it.

The dump holds the schema, every row with its row id and the autoincrement counters, then indexes, triggers and views. Full-text search tables are written as their definition (plus their rows, when they hold their own content), and their index is rebuilt when the file is imported; their internal shadow tables are not copied. A database with another kind of virtual table, or a contentless FTS5 table, fails the backup rather than being dumped incompletely.

Keep every `EMDASH_ENCRYPTION_KEY` that encrypted a backup: without that key the backup cannot be recovered. A backup covers the stage database, not bucket media, and is taken after the core migrations, so it does not protect those.

### Restore

There is no automatic restore. To inspect or recover a backup:

1. Stop deploys and editor writes.
2. Download the object named in `_website_rollouts.backup_key` with the stage's S3 credentials, and obtain the retained `EMDASH_ENCRYPTION_KEY` that encrypted it.
3. Decrypt it into a private SQL file: set `umask 077` first and delete the plaintext after inspection. The call refuses a backup of another site, stage or database, and any key that does not match.

   ```ts
   import { decryptRolloutBackup } from "./scripts/cms-rollout-backup"

   const envelope = new Uint8Array(await Bun.file("backup.enc").arrayBuffer())
   const dump = decryptRolloutBackup(
     envelope,
     Bun.env.EMDASH_ENCRYPTION_KEY ?? "",
     {
       site: "brunabraz",
       stage: "staging",
       databaseUrl: Bun.env.TURSO_DATABASE_URL ?? "",
     }
   )
   await Bun.write("backup.sql", dump)
   ```

4. Import that file into a new, empty database file with the `sqlite3` command-line shell: `sqlite3 restored.db < backup.sql`, then `sqlite3 restored.db "PRAGMA integrity_check;"`. The full-text index is rebuilt during the import, so it takes longer on a large database. Check the schema and content of the result as well.

The file is a full snapshot, not SQL to append to the live database, and restoring discards later edits. Never import it into the live database: replacing a live database is an owner-authorized cutover that this guide does not cover.

### Stuck lock

A run holds one owner row in `_website_rollout_lock`. A killed job leaves it behind. It is never expired or taken over automatically, because a paused process must not resume beside its successor. Recover only after confirming that the job or process is stopped, with these statements against the stage database (for example in `turso db shell`). The database belongs to one site, and only the lock holder writes `running` attempts, so all of them are the dead run's:

```sql
SELECT owner, started_at FROM _website_rollout_lock;
UPDATE _website_rollouts SET status = 'abandoned', finished_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status = 'running' AND EXISTS (SELECT 1 FROM _website_rollout_lock WHERE id = 1 AND owner = '<owner read above>');
DELETE FROM _website_rollout_lock WHERE id = 1 AND owner = '<owner read above>';
```

Each statement names the exact owner, so none touches a successor's lock or attempts. Run them one at a time, in this order, then rerun the rollout. A run that finds its own lock row removed or replaced stops before its next rollout with a `lock` error and never takes the lock back, but the rollout in progress still completes, so confirm the old job is stopped first.

## Rotate without competing sources

Change CMS runtime values in the owning Infisical environment, not by hand-editing standard Worker secrets: the next version upload supplies that environment's file. A staging upload follows the eligible main push; production promotion uses the `production` environment and the saved staging artifact. Keep old credentials valid until every affected stage has received the replacement.

Deleting a key from the store does not necessarily delete a deployed Worker binding. During an owner-controlled cutover inspect actual Worker versions and bindings for obsolete `S3_PUBLIC_URL`, `S3_ENDPOINT` and `S3_BUCKET` overrides; reconcile unintended old values without removing intentional overrides. Do not repeat completed Infisical cleanup or bucket work.

JMAP credentials live in encrypted plugin settings, not environment variables. The stage encryption key must remain available to read them; losing it requires re-entering the plugin credential. Choose the configured plugin under EmDash Settings -> Email.

## Preview data boundary

Selected CMS PR previews use `EMDASH_BUILD_FLAVOR=preview`, native D1/R2 and Access, without Infisical or Turso/S3 credentials. Their session, database and media resources are named by Worker and PR number; redeploys reuse exact names, while cleanup removes only that PR's resources. Preview media stays on the Worker media route. Non-CMS previews do not require an S3 public-base secret because they retain their committed defaults.

Access policies, preview hostname/path coverage and audience matching are operator-owned. Use [the Access guide](cloudflare-access-for-previews.md); never copy production database or storage credentials into Preview Base. Local CMS development stays SQLite/local even when preview build inputs exist. See [the local guide](emdash-local-development.md) and [CI behavior](../ci-pipeline.md).
