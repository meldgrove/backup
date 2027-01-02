# Architecture

How Meldgrove Backup works inside. Rules for changing it are in
`AGENTS.md`.

```text
app server(s)                                   Meldgrove Backup
┌ app · postgres · volumes ┐                    ┌ web ── agents' uploads ──┐
│ backup-agent ────────────┼── HTTPS (out) ────►│        restic backup ────┼──► S3 bucket
└──────────────────────────┘                    │ worker: schedules        │    (restic repository:
Google Drive ◄── rclone (read-only) ────────────┤  Drive, S3, Personio,    │     encrypted, deduplicated,
S3 bucket ◄───── rclone (read-only) ────────────┤  GitHub, HubSpot, Gmail, │     Object Lock)
Personio API ◄── fetch (read-only) ─────────────┤  MailerLite, Notion,     │
GitHub ◄──────── git (read-only) ───────────────┤  Tally, self, upkeep,    │
HubSpot API ◄─── fetch (read-only) ─────────────┤  alerts                  │
MailerLite API ◄ fetch (read-only) ─────────────┤                          │
Gmail API ◄───── fetch (read-only) ─────────────┤                          │
Notion API ◄──── fetch (read-only) ─────────────┤                          │
Tally API ◄───── fetch (read-only) ─────────────┤                          │
                                                └─ PostgreSQL ─────────────┘
```

## The engine: restic

Everything goes into one restic repository in the target bucket. Each
source's snapshots carry the tag `source:<source id>` (this app's own
database: `source:self`) and the host `meldgrove-backup`; retention groups
snapshots by tag, including those from previous hosts. restic encrypts (AES-256), deduplicates (content-defined
chunks, also across sources), compresses, and checks the repository.

restic runs as a child process with the repository in its environment
(`RESTIC_REPOSITORY`, `RESTIC_PASSWORD`, `AWS_*`), never in its arguments,
and without the app's own environment. Its cache is in `DATA_DIR/cache`.
Worker backups use `--retry-lock 30m` and upkeep uses `--retry-lock 2h`.
App uploads use `--retry-lock 10s` because they can request one fresh
stream after checking for stale locks again.

## Runs

A run is one backup of a source, one backup of this app's database
(`self`), or one upkeep (`maintenance`). Each has a status (`queued`,
`running`, `succeeded`, `warning`, `failed`, `cancelled`), a log of steps and
problems (at most 400 lines), and on success the snapshot ID and restic's
summary.

- **Planning** (worker, every 30 s): each enabled source whose `nextRunAt`
  passed gets a queued run (unless one is queued or running); its next time
  comes from its schedule (a cron expression in `TZ`). The daily upkeep
  queues `self` and `maintenance`.
- **Executing** (worker, one at a time; it looks for a queued run every
  second): Google Drive, S3 bucket,
  Personio, GitHub, HubSpot, MailerLite, Gmail, Notion and Tally Forms backups, `self`, and the
  upkeep. The upkeep starts only while no backup runs.
- **App sources** wait for their agent. A queued run nobody picks up within
  2 hours fails.
- **Cancelling** a queued run ends it at once; a running one stops within
  seconds (its process checks).
- **Restarts** ([below](#restarts-and-deploys)): a run that a deploy
  stopped is queued again, each time; a scheduled run that a crash
  interrupted, once.

## Restarts and deploys

A deploy can restart `web` and `worker` at any time. Interrupted work
can be queued again as long as it is safe to replay.
`endInterruptedRuns` in `runs/service.ts` ends every run that has no
process any more and honors admin cancellations. A run whose snapshot may
have been saved fails for operator reconciliation. The other outcomes
depend on how the run lost its process (`Interruption`).

- **`stopped`**: its process stopped it for a restart (`web` or `worker` got
  `SIGTERM`, or the agent was stopped). The run did not cause that: it goes
  back into the queue with its trigger as it was and a line in its log,
  however often that happens, including a `manual` run. The queue time
  resets unless the run has already used its lock retry.
- **`lost`**: its process ended without stopping it (a crash, `SIGKILL`), or
  the agent restarted during its upload. The run may be the cause and would
  end its process again and again: a run with the trigger `schedule` goes
  back into the queue once, with the trigger `retry`; any other run
  (`manual`, or a `retry` interrupted again) fails.
- **`over`**: no restart. The run ended or stalled without its end reaching
  the database (the worker's `lost_end` below, or an upload without activity
  for 65 minutes, `expireAgentRuns`): it fails and is never queued again.

restic's deduplication keeps the next try cheap: it stores only what the
earlier one did not, and an outline (below) goes on from its last saved
part.

- **The worker** stops on `SIGTERM`: the run it executes stops (restic gets
  `SIGINT`, saves no snapshot and removes its locks) and is queued again
  (`executeRun` with the worker's stop signal, `stopped`); the worker claims
  nothing more. When it starts, `failInterruptedRuns(db, "restart")` ends
  what a process that ended without stopping (a crash, `SIGKILL`) left
  running (`lost`). Before each claim, `failInterruptedRuns(db, "lost_end")` ends a
  run whose end the database did not take (`over`).
- **`web`** stops on `SIGTERM`: uploads that completed get 20 seconds to
  save their snapshot, the others stop and their runs are queued again
  (`abortAllUploads`, `stopped`); a stopping process hands out no job. When
  it starts, `failOrphanedUploads` ends the uploads a process left running
  (`lost`).
  The agent then gets `410` for its next part, goes back to polling, and the
  next eligible poll hands out a fresh job ID for the same run. Once
  totals match, `upload.saving` is stored before closing stdin. If a
  restart interrupts that save without a confirmed result, the run
  fails for operator reconciliation. An absent snapshot in a bucket
  listing cannot prove the save failed.
- **The agent:** an agent that is stopped during its upload (an update)
  reports `fail` with "The agent was stopped" (`AGENT_STOPPED_MESSAGE`):
  `stopped`. One that was killed polls while its upload is open: `lost`.
  Both end the upload; a run queued again is handed out by the next poll.
  Any other `fail` of the agent fails the run.
- **The upkeep** stays sound: a queued `maintenance` still waits until no
  backup runs, and `queueUpkeep` queues no second one while one is queued
  again. An interrupted `restic prune` leaves the repository consistent; the
  next one finishes the work. Prune waits while the bucket's listing leaves
  out a snapshot the upkeep knows of (`worker/listed-snapshots.ts`), and
  pack files the check finds missing are put back from the bucket's earlier
  versions (`target/objects.ts`); see [deployment](deployment.md#the-daily-upkeep).

`compose.yaml` gives `web` and `worker` a minute to stop
(`stop_grace_period`), so restic can remove its locks before Docker kills
the process.

## Repository locks

The worker checks for stale locks before each run. The web process does
the same for queued app backups, both scheduled and manual. Both use
`restic unlock` with its normal stale-lock detection. Only restic decides
which locks it can remove. A live shared lock allows another backup and
a live exclusive lock prevents it. Each run records the check result.
If cleanup fails, the backup still uses normal restic locking.

Overlapping checks share one promise per repository within a process.
A dedicated PostgreSQL session advisory lock serializes cleanup between
roles. The two-minute cleanup budget includes waiting for that lock.
Backups can run concurrently once cleanup ends.

A connectivity check or an idle poll never starts cleanup. During
cleanup a job stays queued and cancellable. After 35 seconds the poll
can return without a job, leaving time inside the agent's one-minute
timeout. The agent polls again within about ten seconds. Only an
eligible poll can claim the job. The short claim transaction rechecks
the run, token, repository, pickup deadline and maintenance exclusion.
No storage request runs inside it.

## App sources: the agent protocol

The protocol is the contract in the
[backup agent's README](https://github.com/meldgrove/backup-agent#protocol);
the server side is `sources/agent.ts`.

1. The agent polls `POST /api/agent/v1/poll` with its token (stored as
   SHA-256). The answer records what it reports and hands out the source's
   oldest queued run, unless the upkeep runs.
2. On pickup, `web` starts `restic backup --stdin --stdin-filename
backup.tar` and keeps an upload session in memory.
3. The agent sends the tar stream in parts (`PUT …/parts/<n>`, 16 MiB, each
   with its SHA-256). Parts are handled one at a time; each is answered only
   after restic took it, so a slow bucket slows the agent down. A repeated
   part (lost answer) is accepted once.
4. `POST …/complete` brings the totals (parts, bytes, SHA-256 of the whole
   stream). Only when they match does restic's input close and the snapshot
   get written; otherwise restic is stopped and nothing is saved.
5. `POST …/progress` keeps a long `pg_dump` alive; `POST …/fail` reports
   that the agent could not produce the stream. No part or progress for 60
   minutes ends the upload.

An accepted `complete` acknowledges the verified stream. Only the restic
result confirms a snapshot. Repeated completions with identical totals
get the same acknowledgement for 30 minutes, scoped to that job ID.
Each new attempt starts at part zero and gets its own ID, hash, timer
and child. Late parts and progress get `410`. Late failure reports
cannot end another attempt.

In the Linux image, `setpriv` arms a parent-death signal before restic
reads stdin. A web crash kills the child so it cannot interpret the lost
pipe as the end of a verified archive. The next check can remove the
abandoned lock.

The server watches the child even during the agent's database dump.
If stdin breaks, it allows two seconds for a normal exit, then sends
`SIGINT` and allows two more seconds before `SIGKILL`. It drains output
and waits for the child to close before releasing the run. Only exit 11
without a reported snapshot allows a lock retry. A broken pipe alone
says nothing about locks.

For a scheduled collection, including one recovering from a crash, the
server records `lockRetryAt` once, three to seven seconds ahead. The
agent's regular polling adds jitter. After a handoff the next poll
interval is capped at 30 seconds. The next eligible poll checks stale
locks again and starts a fresh upload. Pickup must fall within ten
minutes of `lockRetryAt` and within the original two-hour pickup window.
That allows a five-minute progress interval during a long dump and a
slow cleanup. It does not limit a healthy transfer. The lock budget
survives restarts independently of the crash retry. Manual collections
report contention directly so the operator controls the next attempt.
No lock retry runs an external preparation script.

## Google Drive, S3 buckets, Personio, GitHub, HubSpot, MailerLite, Gmail, Notion and Tally Forms

Each is backed up through an outline (`sources/outline.ts`): the copy in
`DATA_DIR/staging/<source id>` holds every file of the last snapshot with
its size and time but without content (sparse), and the manifest in
`DATA_DIR/outline/<source id>` lists them with their version (size and
time, or a hash) and the snapshot they are in (the parent). Each kind's
outline and its Test are named in `sources/kinds.ts`. A source lists
what it holds (`list`, given each file of the parent with its version) and
downloads what it is given (`fetch`); the outline does the rest (and calls
the source's `close` when the backup ends):

1. **Plan:** files and folders the source's settings skip (`skip`, from
   `sources/skip.ts`: by type, a folder above them, or size) are left out of
   the listing, kept files too; listed files that are new, changed (another
   version) or not as the manifest says on disk are downloaded; files
   neither listed nor kept (`keep`: their listing failed) leave the copy.
2. **Parts:** the downloads, sorted by path (or in the listing's order:
   `keepOrder`), are split into parts of half the free space (at least
   1 GB, at most 50,000 files). A changed file's empty version is
   removed first, so a file there after the download holds its new content;
   when a download fails, the empty version comes back and the snapshot
   keeps the earlier version.
3. **Snapshot:** `restic backup --parent <parent> --ignore-inode
--ignore-ctime --verbose --json`: restic takes each file whose size and
   time match the parent from it without reading. Times are whole seconds
   (Node sets fractions inexactly; restic compares to the nanosecond). A
   download with the size and time of the parent's version (changed within
   the same second) gets one second more, or restic would keep that
   version. Without a parent (a new outline), every file holds its content
   and `--force` reads them all: restic would otherwise pick a parent of its
   own. Every snapshot gets the tag `partial:<source id>` first.
4. **Check:** restic reports each file it read (`verbose_status` new or
   modified). A file read that the run did not download holds no content:
   the run forgets the snapshot, starts a new outline (the next run
   downloads everything) and fails. Files restic could not read (its JSON
   errors on stderr, exit code 3) leave the manifest: the snapshot does not
   hold them. Only then does the last part's snapshot become the source's
   (`restic tag`, which saves it under a new ID), and the run forgets the
   partial ones; a snapshot a restart or a failed check left behind is
   forgotten with them by the next run. The manifest's `partials` says
   whether there may be any: a run with a single part and nothing left
   behind does not look for them.
5. **Empty:** the manifest takes the downloaded files with the new parent
   (written under a temporary name, then renamed), and they are emptied:
   truncated to 0, then to their size, and their time set again.

The loops over the copy use Node's synchronous file calls (a promise per
call costs about ten times as much), in slices of 10 ms, between which the
process does its other work.

An entry enters the manifest only once a snapshot holds its file, and the
manifest keeps every file of the parent until a checked snapshot replaces
it: the download of a file the parent holds with the same size and time
needs that entry for its extra second. A manifest that cannot be read, another target or data
folder, a parent no longer in the repository, or no manifest at all (a first
run that stopped early, or a copy of version 0.1) start a new outline: the
copy is emptied and everything downloaded. Files without a manifest are never
taken as they are, whatever their size and time: nothing says which version
of the source's file they hold.

Personio, MailerLite, Notion and Tally Forms send their requests through
`pacedFetch` (`sources/paced-fetch.ts`): it keeps the pace, retries network
errors, 429 (as `Retry-After` says) and 5xx, and stops every wait and
request with the run. Each source gives its own pace and number of tries.

- **Google Drive:** rclone with a remote defined in its environment
  (`RCLONE_CONFIG_GDRIVE_*`: service account key, `impersonate`, scope
  `drive.readonly`, shared drive or root folder, export formats). `rclone
lsjson -R` per shared drive or folder lists it (all shared drives: `rclone
backend drives` lists the user's drives first; Google Docs have no size
  before their export; their time tells their changes); `rclone copy
--files-from0 --no-check-dest` downloads a part (`sources/rclone.ts`).
  rclone lists control characters in names as their pictures (␊ for a line
  break) but writes them as they are: the outline uses the local names
  (`localName`), the download list rclone's (`remoteName`).
  Errors about single files become warnings; any other error fails the run
  before restic runs.
- **S3 bucket:** `sources/s3-bucket.ts`, rclone with a remote defined in
  its environment (`RCLONE_CONFIG_S3SOURCE_*`: provider `Other`, endpoint,
  region, the key), listing and downloading as for Google Drive, with the
  server's upload time as modification time (no extra request per object).
- **Personio:** `sources/personio.ts`, with the v2 token (which v1
  endpoints accept; the v1 token as a fallback), at most about seven
  requests per second, retries on 429 and 5xx. The lists (people,
  attributes, each person's documents) are read while listing and saved as
  files whose version is their hash; documents are downloaded by ID. A
  person whose list failed keeps their folder as it is.
- **GitHub:** `sources/github.ts`, git as a child process with the token
  only in its environment: `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0`
  set `http.https://github.com/.extraheader` to a Basic header
  (`x-access-token` and the token), with `GIT_CONFIG_NOSYSTEM`, no global
  config, `GIT_TERMINAL_PROMPT=0`, `GIT_ALLOW_PROTOCOL=https`, a `HOME`
  under `DATA_DIR`, and nothing else of the app's environment. For an
  organization, the REST API (`/orgs/<name>/repos`, 100 a page) lists the
  repositories first and leaves out the archived ones; its sizes spare a
  question per repository. `git
ls-remote` per repository and wiki (six at a time) lists the refs; an
  item's version is the SHA-256 of its sorted ref lines, without the merge
  refs of pull requests. The REST API (`GET /repos/{owner}/{repo}`, its
  `size`) gives sizes for planning parts; without it, 50 MB is assumed. A
  download is `git clone --mirror` into `DATA_DIR/outline/<source id>/git`,
  then `git bundle create … --all` under a temporary name in the copy,
  renamed into place; the clone is removed, also on failure. A missing
  wiki ("not found") is no wiki; a repository that cannot be listed is
  kept, and the run fails when none can be listed. For an organization,
  look up each unlisted repository at `GET /repos/{owner}/{repo}`. GitHub
  redirects a rename to its new name. For an active destination in the
  listing, retire each old bundle only after the previous snapshot manifest
  contains the exact new path. A partial download in the local copy cannot
  establish that. A wiki bundle alone can identify the old repository.
- **HubSpot:** `sources/hubspot.ts`, with a service key (or a legacy
  private app's token), at most three requests at a time and about nine a
  second; a 429 holds back every request, also those already waiting
  (`Retry-After`, else 10 seconds), the daily limit and a refused token
  fail the run. `list` reads the selected data: each object's property
  names (also the sensitive tiers; a tier whose values the key may not
  read is a warning), its IDs (CRM v3 list, in pages of 100), its records
  (batch read, 100 per request, every property), the association types and
  labels of each pair, and the associations of the record types (v4 batch
  read, 1,000 per request; a record with more pages is asked for again
  with its cursor). A batch answer must account for every ID (a record, or
  an `OBJECT_NOT_FOUND` error naming it); anything else fails that object
  or pair, whose files are then kept. Records are written, sorted by ID, into files of the spool
  (`DATA_DIR/outline/<source id>/spool`, beside the copy) of at most 5,000
  lines; a file ends after a line whose ID's hash is a multiple of 2,000
  (and at least 1,000 lines), so that a record added or deleted changes
  one file. Each file's version is its SHA-256. `fetch` moves the files
  asked for into the copy (a rename; a copy under a temporary name across
  file systems), `close` removes the spool. The IDs are kept as numbers (8
  bytes each); only a few batches of records are in memory at once, and
  the associations of one batch, handed on as soon as the records before
  them are complete. An object HubSpot refuses (403) is an error line,
  and its folders are kept.
  Segments and marketing events are independent, opt-in reads. On the
  first run of an older source, `worker/hubspot.ts` checks the latest
  snapshot tagged for the source. A numeric count in `export.json`
  (including zero) or files in the previous manifest keep the category
  enabled. The worker fills in only missing choices in the source config.
  Disabled categories make no requests and have no counts in `export.json`.
  The Lists API uses offsets to find every segment. Backup reads each
  definition with filters and pages through its members by record ID.
  The Marketing Events API lists events across apps. Backup uses each
  event's HubSpot ID to page through its participation breakdown.
  Each segment or event has its own spool folder. Backup accepts it only
  after reading every page. If the outer listing fails, the whole category
  keeps its earlier files.
- **MailerLite** uses `sources/mailerlite.ts` and an API token. The worker
  makes GET requests to `connect.mailerlite.com` at most 120 times a minute.
  It checks page numbers and totals for fields, groups and segments. It
  reads subscribers in ID order with their groups, then queries each
  segment once per status because the default includes only active
  members. Both subscriber endpoints use cursors and pages of up to
  1,000 records. IDs stay strings to preserve all digits. MailerLite and
  HubSpot share the file writer and cleanup in `sources/export-spool.ts`.
  A failed or malformed MailerLite page ends the run before restic starts.
- **Gmail:** `sources/gmail.ts`, the Gmail API with a token per user: the
  OAuth 2.0 JWT bearer grant, an assertion signed (RS256, `node:crypto`)
  with the service account's key, `sub` the user and the scope
  `gmail.readonly`; a token is kept until 5 minutes before it expires. Per
  user, `messages.list` (500 a page, without spam and trash) lists the
  messages, and `labels.list` with `messages.list` per label gives
  `labels.json` (sorted, its version is its hash). A message's ID is its
  version (messages never change); a list page that is not complete (no
  messages while its estimate is not 0, a message without a valid ID, a
  bad `nextPageToken`) fails that mailbox's listing. The listing takes
  each mailbox's `labels.json` first, then the messages taking turns
  between the mailboxes (the first of each, then the second, …), and the
  outline keeps that order in its parts (`keepOrder`), so every part
  downloads from all mailboxes at once. Messages are downloaded with
  `format=raw`, at most 90 a minute per user (Gmail's quota: 6,000 units a
  minute per user, 60 per download), 2 at a time per user and at most 8
  in flight in all (a place is taken once the user's pace allows, and held
  until the message is saved or discarded), checked to be non-empty
  base64url, and saved with the time Gmail received them. 5xx are retried;
  a rate limit (429, or 403 with a rate-limit reason) makes every request
  of that user wait (`Retry-After`, if given), also after the last try. A
  failure of the whole source stops the part's other downloads, also those
  waiting for a place. A mailbox whose listing failed keeps its folder
  (also when Google refuses the service account for that user); a refusal
  of the key, or of every user, fails the run.
- **Notion:** `sources/notion.ts`, with `Notion-Version: 2026-12-01`, at
  most about three requests per second, retries on 429 (as `Retry-After`
  says) and 5xx. Search lists pages and data sources, but not every page:
  each data source's rows are queried, and child pages and databases are
  found in blocks. A list that says it goes on without a new cursor fails
  (search: the run); a query that stops at Notion's 10,000 rows is an
  error. A page's version (of its `page.json`) is its `last_edited_time`,
  the list of its files with theirs (their place in Notion's storage,
  without the signature), and its child pages and databases: when the
  parent holds that edit time, the page is listed from the version alone,
  without a request; a file whose download failed is listed again, and its
  children are asked for again. A changed page is read while listing
  (`GET /v1/pages`, properties Notion cut off at 25 values in full, the
  rollups over them to their final result, its blocks recursively) into a spool beside the copy, which `fetch` moves
  into the copy and `close` removes; an edit time less than three minutes
  old (Notion rounds them to the minute) is marked, so the next run reads
  the page again. A data source's version is the hash of its content
  without signed addresses. `fetch` asks for each file's block or page
  again for a fresh address, and downloads it without the token and
  without a trace span. Pages of the parent that nothing else lists are
  asked for by ID (404: gone). A page that cannot be read completely, or a
  data source whose rows cannot all be listed, keeps its folder (also its
  columns).
- **Tally Forms** uses `sources/tally.ts` to list all forms, read each
  form and page through its submissions with `filter=completed` and
  a fixed `endDate` per form. It checks completion again before processing
  answers. Page numbers, unique
  IDs and totals guard against incomplete lists. The worker writes the
  JSON and NDJSON files to `outline/<source id>/spool`, hashes their
  content and removes the temporary export when the run ends. Only
  upload and signature answers trigger downloads. The file ID identifies
  the upload across runs. Signed links stay in memory and downloads use
  neither the API key nor tracing.

## Retention

The upkeep asks restic which snapshots each retention no longer keeps
(`restic forget --dry-run --group-by tags`), once per distinct retention
with the tags of all sources that share it, and forgets those, at most 100
per process (`applyRetention`). Every restic process opens the repository
in the bucket anew, which takes longer than its work here. Snapshots with
the tags of two sources (added by hand: the app never does) wait for a
second round, one source after the other, as the order matters for them.

## The target

`target/target.ts` stores the bucket's address and keys and the repository
password (encrypted with `ENCRYPTION_KEY`) in the `settings` table. **Test
connection** opens the repository (`restic cat config`: ready, missing, or
wrong password) and reads the bucket's versioning, Object Lock and lifecycle
rules with three signed S3 requests (`target/bucket.ts`). **Create
repository** runs `restic init` with a new random password; **Connect**
takes the password of an existing one. Both run one at a time, also across
processes (the web app and the operator command), under a PostgreSQL
advisory lock. The recovery kit is generated from the stored values on each
download.

## Alerts

Every minute the worker checks public HTTPS endpoints and evaluates
preparation deadlines. A separate job sends alerts so slow delivery
cannot delay the checks. PostgreSQL
keeps consecutive failures, outstanding deadlines, preparation attempts
and the last Slack and email results for each source and check. These
survive restarts. The worker retries failed channels and repeats critical
alerts every 15 minutes. Only channels that received a problem get its
optional recovery message. The heartbeat runs every 15 minutes while
all checks pass and the repository is ready.

The alert check groups confirmed app lock failures and pending lock
retries into a single repository notice. It tracks delivery separately
for email and Slack and repeats the notice if any affected source is
critical. Other backup problems, service checks and preparation alerts
remain independent. A pending lock retry suppresses the heartbeat.

A source whose backups all had the same kind of warning (the text
without its counts) for about a week gets one alert. The alert's record
holds the kinds it told about, so only a new kind sends another one.

[Preparation reports](sources.md#report-preparation) use a dedicated
token stored as a SHA-256 hash. Reports lock the source row and match
the current run ID. They never create or settle backup runs. The agent
protocol and snapshot acceptance rules stay independent.

## Access

Only assigned administrators sign in through OpenID Connect. Better Auth
verifies the ID token. `auth/sign-in.ts` checks the issuer, subject, age
and group policy against the [reviewed mapping](configuration.md#sign-in-and-admins).
The callback and session belong to one mapping revision. Changes through
`cli staff` revoke the old revision. External mode discards provider
tokens. With IAM passkeys, each browser session stores its own encrypted
ID token for the logout form. Access and refresh tokens are discarded.

With IAM passkeys, `auth/native.ts` checks the signed authentication time
and session ID. IAM confirms protection, subject, session, groups and
access revision through its status endpoint. The native IAM issuer also
signs the access decision. With bundled ZITADEL only IAM supplies that
decision. The reviewed policy pins the IAM and app origins alongside the
issuer and client ID. ZITADEL logout events require a session ID. The
switcher checks the person separately. A failed request never advances
the last successful check. A long snapshot download rechecks the session
while streaming. Signed back-channel logout events end one browser by
session ID or all sessions and switcher access by subject. Agent tokens
and scheduled jobs have no dependency on a browser session.
Staff routes require an admin. Integration settings, audit logs, software
updates and management of Hub connections require a superadmin. Changes need the app's own
`Origin`. Changes and downloads are in the audit log.

## The operator command

`cli` in the image runs `dist/cli.mjs` (`src/cli.ts`): `cli settings`
lists, shows, applies, removes and tests the settings of the admin pages
(`target`, `maintenance`, `sources`, `notifications`), and `cli target`,
`cli sources run` and `cli tokens create agent` press the pages' buttons.
Each setting name is a module in `src/cli/` that calls the same service
functions as the routes, with the same shared schemas and `parseJsonBody`
(`http/json.ts`). The actor is an `operator` (`auth/principal.ts`), which
only `src/cli` creates and no request can carry; the audit log shows it as
`operator`, with the command after the summary. The command reads bodies
from stdin, logs to stderr, starts no server or worker, and exits; web and
worker read these settings from the database on each use, so nothing has
to be told.
