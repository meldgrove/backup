# Deployment

For the person who runs Meldgrove Backup on a Linux server, such as a VPS
with Debian or Ubuntu: requirements, [the bucket](#the-bucket),
[setup](#setup), [settings from the command line](#settings-from-the-command-line),
upgrades, automatic updates, and what the app backs up of itself. Every environment variable is described in
[Configuration](configuration.md). To run it on Coolify instead, see
[Coolify](coolify.md). Connecting sources: [Sources](sources.md).

## Requirements

- **A server with Debian 12 or later** (or a similar system with systemd and
  apt, such as Ubuntu 24.04), with Docker Engine and its Compose plugin, and a
  domain name that points at it. Preferably its own server, not the one of
  the apps it backs up: then losing that server does not take the backups'
  orchestration with it.
- **PostgreSQL 16 or later:** a database of your own, or the one
  `compose.postgres.yaml` adds.
- **Caddy** (or another reverse proxy on the server) that terminates HTTPS
  and accepts request bodies of 16 MiB (the agents send their streams in
  parts of that size; `AGENT_PART_MB` changes it). Caddy and Traefik accept
  them as they are; nginx needs `client_max_body_size 20m;`.
- **An OpenID Connect provider** for sign-in. Choose
  [IAM passkeys](configuration.md#iam-passkeys-on-a-new-installation) or
  a direct external provider such as Keycloak.
- **An S3-compatible bucket** for the backups ([below](#the-bucket)).
- **Disk space** in the `data` volume for the downloads of a backup run and
  restic's cache (a few percent of the repository). The local copies of
  Google Drive, S3 buckets, Personio, GitHub, HubSpot, MailerLite, Gmail, Notion and Tally Forms hold
  no content between runs ([Sources](sources.md#how-large-sources-fit)); more
  room only means fewer parts in a first backup. HubSpot and MailerLite each need
  room for one full export while the backup runs. A Tally backup needs room
  for the forms and completed responses, plus one part of their uploads.
  The volume must keep empty files sparse (ext4, XFS and Btrfs do).

## Hosting an IAM restore witness

If bundled IAM runs on a different server, the Backup server can keep
IAM's record of single-use restore approvals. One administrator can run
both hosts. Separate administration adds protection against a compromised
administrator account.

Follow the [IAM witness setup](https://github.com/meldgrove/iam/blob/main/docs/bundled-restore.md#on-the-backup-server)
on the host. The witness uses its own restricted SSH key, system account
and dedicated storage outside Docker. Keep it independent of the Backup
database, repository and server rollbacks. The Backup app and its agents
have no role in approving restores.

## What runs

Each [release](https://github.com/meldgrove/backup/releases) publishes the
image `ghcr.io/meldgrove/backup` for linux/amd64 and linux/arm64, tagged
with its version (`0.3.0`), its series (`0.3`; from 1.0.0 the major version,
`1`) and `latest`. A release that needs manual steps starts a new series, so
the releases within a series install without anyone acting. After CI passes,
development images get a version such as `0.3.1-main.3` for one-time manual
installation. Release candidates use `-rc.N`.

| File                    | Contains                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------- |
| `Dockerfile`            | The image, with restic, rclone, git and pg_dump 18. Its command picks the role.    |
| `compose.yaml`          | A one-off `migrate`, the web app (`web`), the `worker` and the optional `updater`. |
| `compose.postgres.yaml` | Adds a PostgreSQL 18 container, for servers without a database of their own.       |
| `compose.coolify.yaml`  | The same as `compose.yaml`, for [Coolify](coolify.md).                             |

- **`web`** serves the interface and receives the agents' uploads (each
  upload runs a restic process in it). Run exactly one `web`: an upload lives
  in its memory.
- **`worker`** plans the runs, backs up Google Drive, S3 buckets, Personio,
  GitHub, HubSpot, MailerLite, Gmail, Notion, Tally Forms and the app's own database
  one at a time, runs the daily upkeep, and sends alerts. Run exactly one `worker`: it ends runs that count as running
  without it, so a second one would end the first one's.

The image runs as an unprivileged user (uid 1000). `web` listens on port
3000, published on `127.0.0.1:3000` for a reverse proxy on the same machine;
`BACKUP_PORT` changes the host port. `web` and `worker` share the volume
`data` (`/data`).

### One container

Platforms that run a single image (no Compose) can use the command `all`
with `RUN_MIGRATIONS=true`: the web app and the worker then share one
process. Mount a volume at `/data`.

## The bucket

Any S3-compatible storage works: Hetzner Object Storage, AWS S3, Backblaze
B2, Scaleway, OVHcloud, IONOS, MinIO. These steps are for Hetzner Object
Storage. They give the backups three protections:

- **Another place:** the bucket in another location than the servers (servers
  in Falkenstein or Nuremberg, the bucket in Helsinki).
- **Other keys:** the bucket in a Hetzner project of its own. Hetzner's S3
  keys are valid for every bucket of their project, so the apps' projects
  never hold keys that reach the backups.
- **Object Lock:** stored objects cannot be changed or deleted for 30 days,
  not even with the keys. When restic deletes old data, the bucket keeps the
  locked versions, so a stolen key or ransomware cannot wipe the backups
  within that time.

Steps:

1. In the [Hetzner Console](https://console.hetzner.com), create a project,
   for example `backups`.
2. In it, create a bucket under Object Storage: a location other than the
   servers', private, and **Object Lock enabled**. Object Lock can only be
   turned on when the bucket is created; it also turns on versioning.
3. In the same project, create S3 credentials (a key pair) in the Console.
   Copy the secret key: Hetzner shows it once.
4. Set the default retention and the lifecycle rules with the AWS command
   line (Hetzner sets lifecycle rules only through the S3 API, not in the
   Console). With the key in `AWS_ACCESS_KEY_ID` and
   `AWS_SECRET_ACCESS_KEY`:

   ```sh
   E=https://hel1.your-objectstorage.com   # the bucket's location
   B=acme-backups                          # the bucket's name
   aws s3api put-object-lock-configuration --endpoint-url "$E" --bucket "$B" \
     --object-lock-configuration '{"ObjectLockEnabled":"Enabled","Rule":{"DefaultRetention":{"Mode":"COMPLIANCE","Days":30}}}'
   aws s3api put-bucket-lifecycle-configuration --endpoint-url "$E" --bucket "$B" \
     --lifecycle-configuration '{"Rules":[
       {"ID":"old-versions","Status":"Enabled","Prefix":"",
        "NoncurrentVersionExpiration":{"NoncurrentDays":31},
        "AbortIncompleteMultipartUpload":{"DaysAfterInitiation":7}},
       {"ID":"delete-markers","Status":"Enabled","Prefix":"",
        "Expiration":{"ExpiredObjectDeleteMarker":true}}]}'
   ```

   - **Old versions** (what restic deleted) are removed 31 days after restic
     deleted them, and never while their lock (30 days from their upload)
     lasts. Without this rule, Hetzner keeps them, and bills them, forever. Hetzner supports only
     `NoncurrentDays` here, no "keep the last N versions".
   - **Delete markers** that are left alone are removed.
   - **Incomplete uploads** are removed after 7 days.

   Deleted data thus stays in the bucket for 31 days after restic deletes
   it. Longer periods protect longer and cost more storage; keep
   `NoncurrentDays` longer than the lock.

5. As a superadmin, open **Administration** from the user menu or the shield
   in the header. Under **Settings → Target**, enter the endpoint
   `https://hel1.your-objectstorage.com`, region `hel1`, the bucket, the
   key. **Test connection**, then **Create repository**: the app generates
   the repository password. The page shows what the bucket protects
   (versioning, Object Lock, lifecycle rules), read from the bucket itself.
6. **Download the recovery kit** and store it offline (password manager,
   safe). It holds the bucket's address, the key and the repository
   password: with it, restic restores everything without this app
   ([Restore](restore.md)). Without it, nobody can restore the backups when
   this app and its database are lost.

The commands set **compliance** mode: nobody can delete a locked version
before its lock ends, not even with the bucket's keys. In governance mode, a
key with the bypass permission can delete locked versions early. Hetzner's
own Object Lock guide shows such a bypass, and Hetzner's keys are valid for
every bucket of their project, so the key that Backup holds can most likely
do it: exactly the case the lock is for, a taken-over Backup server. This
is not tested against a real Hetzner bucket. Governance mode
(`"Mode":"GOVERNANCE"`) stays an option for those who accept that.

In compliance mode, nobody can empty or delete the bucket before the locks
of its objects end. Hetzner deletes all data when the contract ends, Object
Lock or not.

## Guided installation

Stable 0.3.0 uses the [manual setup for that release](https://github.com/meldgrove/backup/blob/v0.3.0/docs/deployment.md#setup).
For a fresh Linux installation from `main`, use a trusted checkout
with the matching signed image. Start in its root folder, writable only
by trusted operators. Install Docker Engine, Docker Compose 2.24 or newer, Git, curl
and Python 3.10+ on a server with systemd. Have a domain and the sign-in
provider's client registration page ready.

```sh
sudo ./meldgrove install backup
```

Choose the port and either bundled PostgreSQL or an empty external database.
The installer shows the redirect URI, asks for OpenID Connect details,
writes private settings to `.env` and starts the full stack. It enables
**Stable** updates and tests the private updater from the running app.
It reads the exact version from a release tag or asks for the version
matching the checkout. Use only a reviewed, digest-pinned build before
the first release. Keep automatic updates off for local source builds.

For [IAM passkeys](configuration.md#iam-passkeys-on-a-new-installation),
register the additional logout URLs and set `IAM_NATIVE=1` in `.env`.
Clear the group mappings and run `docker compose up -d` before assigning
any administrators.

Finish HTTPS, [map the first superadmin](configuration.md) and set up [the bucket](#the-bucket).
Back up `.env` privately. The following manual setup is an alternative.

For an existing installation, run these from the active Compose folder.
If the launcher is missing after an image update, copy `meldgrove` from
the trusted checkout of the matching release and make it executable.
Take the Compose files from the same release and update or remove any
`UPDATER_VERSION` in `.env`: repair refuses the host setup script of
another updater version.
The first command only checks. Use the second to restore a missing updater,
token or server watcher. Repair can restart the web service. Keep the
current version pinned and the updater volume intact to retain the selected
mode. Stop separate deployment automation first.

```sh
sudo ./meldgrove check backup
sudo ./meldgrove repair backup
```

The [shared installer](https://github.com/meldgrove/updater#guided-installation)
checks the downloaded files against pinned hashes. The host setup runs as
root. Platform deployments use their own deploy hook.

## Setup

For stable 0.3.0, follow the [matching setup instructions](https://github.com/meldgrove/backup/blob/v0.3.0/docs/deployment.md#setup).
These steps cover a manual installation from `main`. Use the version and
digest of the signed image from the same commit.

On a server with Debian 12 or later, or a similar system such as Ubuntu,
run the commands as root (`sudo -i`).

1. **Docker:** install Docker Engine and the Compose plugin from Docker's
   apt repository ([Debian](https://docs.docker.com/engine/install/debian/),
   [Ubuntu](https://docs.docker.com/engine/install/ubuntu/)), and Git:
   `apt install git`.
2. **Get the files** and check out the commit matching the signed image:

   ```sh
   git clone https://github.com/meldgrove/backup.git /srv/backup
   cd /srv/backup
   git checkout --detach "${IMAGE_COMMIT:?Set the verified commit SHA}"
   ```

3. **Register the app at your provider** with the redirect URL
   `<APP_URL>/api/auth/callback/oidc`. For
   [IAM passkeys](configuration.md#iam-passkeys-on-a-new-installation),
   register both logout URLs too and set `IAM_NATIVE=1` in the next step.
4. **Create `.env`** from `.env.example` (`cp .env.example .env`,
   `chmod 600 .env`) and set production values: `BACKUP_VERSION`
   (`<version>@sha256:<digest>`), `APP_URL`, `DATABASE_URL`, a new `AUTH_SECRET` and a new
   `ENCRYPTION_KEY` (each `openssl rand -base64 32`), the `OIDC_*` values,
   `ADMIN_GROUPS` and `SUPERADMIN_GROUPS` for group mode, `TZ` (the schedules'
   time zone, e.g. `Europe/Berlin`), and `UPDATER_TOKEN`
   (`openssl rand -hex 32`; recommended, see
   [Protect the update service](#protect-the-update-service)). Remove `NODE_ENV=development`,
   `RUN_MIGRATIONS` and `DATA_DIR`. With an `https` `APP_URL`, the app does
   not start with the example secrets. Without a database of your own, add
   `COMPOSE_FILE=compose.yaml:compose.postgres.yaml`, a `POSTGRES_PASSWORD`
   (`openssl rand -hex 32`) and
   `DATABASE_URL=postgres://backup:<POSTGRES_PASSWORD>@postgres:5432/backup`.
   Keep a copy of `.env` with the recovery kit: `ENCRYPTION_KEY` opens the
   secrets the database stores.
5. **Start:** `docker compose up -d --pull always`. Then
   [review and assign the administrators](configuration.md#sign-in-and-admins).
   [Designate a superadmin](configuration.md#designate-or-recover-a-superadmin)
   for the initial target, sources, notifications and updates. Existing
   administrators keep ordinary access after upgrade.
6. **HTTPS:** point the domain's DNS at the server, install Caddy
   (`apt install caddy`), and put this site into `/etc/caddy/Caddyfile`, in
   place of the package's example site `:80` and next to the sites of other
   apps:

   ```text
   backup.example.org {
   	reverse_proxy 127.0.0.1:3000
   }
   ```

   Then `systemctl reload caddy`. With `BACKUP_PORT` set, use that port
   instead of 3000.

7. Open `APP_URL`, sign in, and set up the target as
   [above](#the-bucket), then the alerts (**Settings → Notifications**) and
   the [sources](sources.md). On the server, `cli settings` sets the same
   ([below](#settings-from-the-command-line)).
8. **Automatic updates:** [set them up](#setup-on-the-server).

## Alerts

Under **Settings → Notifications**:

- **Email** sends source and upkeep alerts over SMTP. Use **Send test
  email** to verify the recipients.
- **Slack** sends the same alerts to a channel or member. Superadmins
  enter the **Slack ID**. The [server's Slack app](#slack) posts the
  messages. Verify delivery with **Send test message**.
- Under [Monitoring and alerts](sources.md#monitoring-and-alerts), each
  source can check service availability and preparation, and repeat
  critical alerts. The worker retries each failed channel separately.
- **Heartbeat URL:** while every source is fine and the repository is
  ready, the worker calls this URL every 15 minutes. Create a check at a
  monitor (healthchecks.io, Uptime Kuma, Better Stack, …) with a period of
  15 minutes and a grace time of about an hour: it alerts when the calls
  stop, also when this app or its server is down.

### A repository lock blocked a backup

Check **Runs** for the affected time and open the run log. It shows
the stale-lock check, time spent waiting for restic, any retry and the
outcome. A successful cleanup by itself needs no action. The next alert
check groups blocked app backups into one email or Slack notice per
channel. Critical reminders continue every 15 minutes.

1. Check for an active integrity check, prune or other exclusive restic
   operation, including clients outside Backup. Let it finish. Never
   force an unlock or delete lock objects.
2. A scheduled app backup can request one fresh upload. Wait for its
   result. Manual runs report the block immediately after the short lock
   wait. If cleanup itself failed, check repository access and storage
   connectivity.
3. Compare the run time and snapshot ID with the source's **Snapshots**.
   If a save was interrupted, verify whether it produced a snapshot
   before starting another backup. A delayed storage listing can omit
   snapshots. Verify the contents by restoring to a separate location
   when in doubt.
4. After the block clears, use **Back up now** for a fresh collection
   if needed. A failed run without a snapshot marks a missed collection.
   A later backup or software update cannot recreate that point in time.
   Keep the historical result. Check all enabled sources and system jobs
   if the heartbeat remains silent. It resumes automatically when all
   health conditions clear.

### Slack

Once per installation, someone who may add apps to the Slack workspace:

1. At [api.slack.com/apps](https://api.slack.com/apps), **Create New App**
   → **From scratch**, e.g. named Backup, in the workspace.
2. **OAuth & Permissions** → **Bot Token Scopes**: add `chat:write`. Then
   **Install to Workspace**, and copy the **Bot User OAuth Token**
   (`xoxb-…`).
3. Set `SLACK_BOT_TOKEN` in the server's private `.env`
   ([Configuration](configuration.md#alerts)) and run `docker compose up -d`.

Then a superadmin, under **Settings → Notifications → Slack**, enters the
**Slack ID**:

- A channel: its ID is at the bottom of the channel's details (`C…`).
  Invite the app to the channel (`/invite @Backup`); a private channel
  needs it too.
- A member, for direct messages from the app: in the menu of their
  profile, **Copy member ID** (`U…`). The app's **App Home** needs the
  **Messages Tab** turned on.

## The daily upkeep

At the time set under **Settings → Target** (default 04:30, time zone `TZ`),
the worker backs up the app's own database (`pg_dump`, tag `source:self`,
kept 14 days, 8 weeks, 12 months), then applies each source's retention,
removes data no snapshot needs (`restic prune`), checks the repository's
structure (on Sundays it also reads and verifies a random 5% of the
data), measures its size, and reads the bucket's protection
settings again. A failed upkeep sends an alert.

Two safeguards protect against a storage that leaves files out of its
listing for a while (prune removes the data of every snapshot it does not
see):

- **Before removing anything**, the upkeep compares the bucket's listing
  with the snapshots it knows of: the ones it listed before its last prune
  and the ones backups saved since, less the ones it forgot. It compares
  before the retention and again right before prune. While a snapshot is
  missing, it skips prune (and the retention, when it is missing before it)
  and fails with the snapshot's ID. A snapshot missing for more than 7 days
  no longer holds prune back (it was most likely removed outside the app);
  the upkeep then warns.
- **When the check finds pack files missing**, the upkeep looks for their
  earlier versions in the bucket (versioning, kept by Object Lock and the
  lifecycle rule), puts back each version whose content matches the pack's
  name (its SHA-256), and checks again. The run ends with a warning that
  names how many it put back.

## Settings from the command line

What superadmins set under **Settings → Target**, **Settings → Notifications**
and **Sources** can also be set on the server, without a browser, with
`cli`. It runs the same code as the pages: the same checks, the same
encryption, and an entry in the audit log with the actor `operator` and the
command. In `/srv/backup`:

```sh
docker compose run --rm -T migrate cli settings list
```

In a running container, such as a terminal on Coolify, the command is just
`cli …` (`docker compose exec web cli settings list`).

| Command                                                         | What it does                                                                                                        |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `cli settings list [--json]`                                    | Each setting and each source (with its ID): `set`, `not set` or `incomplete`, with hints such as `secret key …a1b2` |
| `cli settings show <name> [--id <id>]`                          | The setting as JSON, as the page reads it: secrets only as hints. `sources` without `--id`: every source            |
| `cli settings apply <name> [--id <id>]`                         | Saves the JSON body on stdin, as the page's **Save** does; prints what `show` prints                                |
| `cli settings remove sources --id <id>`                         | Deletes a source; its snapshots stay. `--snapshots forget`: the next upkeep forgets them                            |
| `cli settings test <name> [--id <id>]`                          | What the page's test button does                                                                                    |
| `cli settings test notifications --email\|--slack\|--heartbeat` | Sends a test email to the recipients or a test message to the Slack ID, or calls the heartbeat URL                  |
| `cli target initialize`                                         | **Create repository**: `restic init` with a new password                                                            |
| `cli target connect`                                            | **Connect to an existing repository** with the password in the body `{"password": "…"}`                             |
| `cli target recovery-kit`                                       | **Download recovery kit**, into a new private file (below): never onto a terminal                                   |
| `cli target confirm-recovery-kit`                               | **I stored the recovery kit**                                                                                       |
| `cli sources run <id>`                                          | **Back up now**                                                                                                     |
| `cli tokens create agent --source <id>`                         | **New token** of an app source: prints only the token                                                               |
| `cli rotate-secrets`                                            | Encrypts stored credentials again after [changing `ENCRYPTION_KEY`](configuration.md#changing-encryption_key)       |
| `cli help`                                                      | The commands and the setting names                                                                                  |

- The setting names: `target` (the bucket and its keys), `maintenance` (the
  time of the daily upkeep), `sources` (a list: one entry per source) and
  `notifications` (alert emails, the Slack ID and the heartbeat URL).
- Secrets go only in the body on stdin, never in an argument (arguments show
  in `ps` and the shell history). Nothing prints a saved secret, except the
  recovery kit and a new agent token, which exist to be handed over.
- `apply` replaces the whole setting or source, as the page does: start from
  what `show` prints. As on the page, an empty or missing secret keeps the
  saved one.
- `apply sources` without `--id` adds a source; its ID goes to stderr. For a
  Meldgrove app, stdout holds only the two lines for the app's `.env`,
  `BACKUP_URL` and `BACKUP_TOKEN`, shown this once: redirect them into a
  new file that only its owner may read, as for the recovery kit and a new
  token: `(umask 077; set -C; docker compose exec -T web cli … > agent.env)`
  (`set -C` refuses to overwrite a regular file that is there already).
- Run every command that prints a secret with `docker compose exec`, as
  above, not `run`: Docker's log driver keeps what a container started with
  `run` prints, so the secret would end up in a log (with `journald` or a
  remote driver also after `--rm`).
- Exit codes: `0` done; `1` refused, with the page's message and the field
  on stderr (also a failed test); `2` a wrong command or a body that is not
  JSON.

The bodies, as the pages send them:

`target`: the bucket ([above](#the-bucket)). Then `cli settings test target`,
`cli target initialize` (or `cli target connect` for an existing
repository), the recovery kit into a new file that only its owner may read,
`(umask 077; set -C; docker compose exec -T web cli target recovery-kit > recovery-kit.txt)`,
store the kit offline and delete the file, and
`cli target confirm-recovery-kit`.

```json
{
  "endpoint": "https://hel1.your-objectstorage.com",
  "region": "hel1",
  "bucket": "acme-backups",
  "prefix": "",
  "accessKeyId": "<access key>",
  "secretAccessKey": "<secret key>"
}
```

`maintenance`: the time of the daily upkeep, in the time zone `TZ`.

```json
{ "maintenanceTime": "04:30" }
```

`notifications` (`security`: `tls` on port 465, `starttls` on 587, or
`none`). The heartbeat URL's path authorizes the pings, so it is a secret as
on the page: `show` prints only its server as `heartbeatUrlHint`, a body
without `heartbeatUrl` keeps the saved one, and `"heartbeatUrl": ""` turns the
heartbeat off. `slackId` is a Slack channel or member ID ([Slack](#slack)):
`""` turns Slack alerts off, and a body without it keeps the saved one.
Then `cli settings test notifications --email`, `--slack` and `--heartbeat`.

```json
{
  "email": {
    "enabled": true,
    "host": "mail.example.org",
    "port": 587,
    "security": "starttls",
    "username": "backup@example.org",
    "password": "<password>",
    "from": "backup@example.org",
    "recipients": ["it@example.org"]
  },
  "heartbeatUrl": "https://hc-ping.com/<check>",
  "slackId": "C0123456789",
  "notifyRecovery": true
}
```

`sources`: a Meldgrove app. The bodies of the other kinds are in
[Sources](sources.md#from-the-command-line).

```json
{
  "kind": "app",
  "name": "Handbook",
  "schedule": { "type": "daily", "time": "02:00" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 }
}
```

An AI with access to the server sets a key this way: it receives the secret
as a file, pipes the body into `cli settings apply`, runs
`cli settings test` and deletes the file. With `jq`, the secret never
appears in an argument:

```sh
jq -n --rawfile key s3-secret '{endpoint: "https://hel1.your-objectstorage.com", region: "hel1",
  bucket: "acme-backups", prefix: "", accessKeyId: "<access key>", secretAccessKey: ($key | rtrimstr("\n"))}' \
  | docker compose run --rm -T migrate cli settings apply target
docker compose run --rm -T migrate cli settings test target
rm s3-secret
```

## Health checks

- `GET /-/livez`: the web process runs.
- `GET /-/readyz`: it reaches the database.
- The worker touches `/tmp/worker-heartbeat` every few seconds;
  `compose.yaml` checks its age. It stops while a job runs far longer than
  it should, so the check fails.

The heartbeat URL is the outside check of the backups themselves; set up an
uptime check on `<APP_URL>/-/readyz` too, if you have one.

## Upgrades

### Moving from Meldgrove Backups

Stable 0.3.0 has the features of 0.2.0 under the name **Backup**.
Do not install it over 0.3.0-rc.1 or a newer development build. Those
contain additional features and database changes. Use a matching or
newer build of the renamed app for those installations.

1. Pause automatic updates, wait for running jobs to finish and stop
   `web`, `worker` and `updater`. Save the deployed image reference,
   Compose files and private `.env`. Back up the database and `data` volume.
2. Keep the existing directory and Compose project so Docker reuses the
   volumes. Point the checkout at `https://github.com/meldgrove/backup.git`.
   Use the Compose files for the new version and the image
   `ghcr.io/meldgrove/backup`.
3. Rename `BACKUPS_VERSION` to `BACKUP_VERSION` in `.env` and set the new
   version. Rename `BACKUPS_PORT` to `BACKUP_PORT` if set. For the original
   bundled PostgreSQL volume, set `POSTGRES_USER=backups` and
   `POSTGRES_DB=backups`. Keep the database URL, public URL, OIDC client,
   keys and tokens. Update `APP_NAME` only if it still says `Backups`.
4. Run `docker compose up -d --pull always --wait`. Refresh the
   [host setup](#setup-on-the-server) if installed. Verify sign-in,
   sources, schedules and a restore before resuming automatic updates.
   For rollback, stop the new services and restore the saved files,
   database, volume and image together.

### Later releases

1. Read the release notes. Releases with **Upgrade steps needed** start a
   new series and list what to do.
2. Take the steps, then move to the new series: in `/srv/backup`, run
   `git pull` (the newest release's `compose.yaml`), change
   `BACKUP_VERSION` in `.env`, and run `docker compose up -d --pull always`.
   With automatic updates, run only the `git pull` and let the update
   button install it (**Install anyway…**).

The `migrate` service applies database migrations before `web` and `worker`
start. With the new Compose files, both processes have a minute to stop.
An orderly stop queues interrupted runs again, including manual backups.
Agents resend from the beginning. Large downloads can resume at the last
saved part. After a crash, scheduled runs retry once and other interrupted
runs fail. A save with an uncertain result needs [verification](#a-repository-lock-blocked-a-backup) before replay
([restart behavior](architecture.md#restarts-and-deploys)).

### Upgrading an existing installation

Stop scheduling changes and wait for queued and running jobs to finish.
Stop the old web and worker processes before starting new ones. Keep a
tested, isolated copy of the database, `/data` volume, configuration and
encryption key. Keep the same repository and source IDs. Restore the
database and volume together for rollback. Never start the old app
against sparse outlines created by the new version.

Use the [reviewed administrator mapping](configuration.md#sign-in-and-admins)
before sign-in. Existing [agents](sources.md#meldgrove-apps) can keep their
tokens. Verify each source, schedule, retention policy and snapshot history.
Test a restore from an earlier snapshot and a new one before enabling
automatic updates.

## Automatic updates

The [guided installation](#guided-installation) already configures the updater.
Use its check and repair commands to diagnose an existing Linux installation.

The `updater` service ([meldgrove/updater](https://github.com/meldgrove/updater))
checks for new releases.

A superadmin selects one mode for the installation in **Updates**.

- **Stable** (default) installs final releases in the current series
  after the configured delay (`UPDATE_COOLDOWN`, normally three days).
- **Unstable** installs the newest eligible release candidate or final
  release. Candidates may include experimental features.
- **main** follows the latest verified build of the current main commit
  for development. It may contain untested changes.
- **Manual only** keeps checking. Each installation needs a click in the app.

Unstable and main skip the delay and install at the next successful check,
normally within an hour. All automatic modes respect `UPDATE_WINDOW` and
`TZ`. Updates that need operator action wait for review. A one-time install
does not change the mode. Changing modes never installs an older version.

Compose defaults to [Meldgrove Updater 0.3.2](https://github.com/meldgrove/updater/releases/tag/v0.3.2).
On an existing Linux installation, check the backup and pin the running
image before leaving a moving tag. Update the Compose files and any
`UPDATER_VERSION` override. Unstable and main require a host that pins
the verified image digest. If the host lacks that support, refresh the
[host setup](https://github.com/meldgrove/updater#debian-and-similar-systems)
on active installations. A saved Preview setting becomes Stable. Disable
external hooks that track development tags.

Set `UPDATE_WINDOW` (such as `05:30-07:00`, in the time zone `TZ`) outside
all backup times and the daily upkeep: an update restarts `web` and
`worker`, and a restart of `web` ends every running upload of an agent. The
apps have update windows of their own: each app's backup should finish
before its app's `UPDATE_WINDOW`, because automatic updates run the app's
migrations without anyone present ([Sources](sources.md#meldgrove-apps)).
Superadmins see an update icon in the header and check the settings under
**Settings → Updates**.

### Setup on the server

As root in `/srv/backup`:

```sh
docker compose up -d --pull always
docker compose run --rm -T --pull always updater host-setup > updater-setup.sh
sh updater-setup.sh
```

The second command writes the setup script from the updater's image; read
it before you run it. It installs a systemd unit that waits for the
updater's requests: for each installation, it writes the exact version into
`BACKUP_VERSION` in `.env`, pulls the image, runs `docker compose up -d
--wait`, and goes back to the version before when the app does not become
healthy. `journalctl -u meldgrove-updater-backup.service` shows each
installation; `sh updater-setup.sh remove` switches it off.

### Protect the update service

The updater’s API installs versions and sets the update mode. With
`UPDATER_TOKEN` set in `.env`, `compose.yaml` gives the same token to the
app and to the updater, and the updater takes only requests that carry it.
Without it, everything works as before, but anything on the app's Compose
network can call the API. The token is recommended, not required. From
updater 0.2.4, superadmins see a warning under **Settings → Updates** while it
is missing.

For an installation that runs without it, as root in `/srv/backup`:

1. Install the newest release first (**Settings → Updates** shows the
   installed version). The restart below keeps the version in
   `BACKUP_VERSION`, and an older version does not send the token: its
   update button would stop working.
2. Add a line `UPDATER_TOKEN=<token>` to `.env`, with a new token from
   `openssl rand -hex 32`.
3. Get the newest release's `compose.yaml`: `git pull`.
4. Restart with it: `docker compose up -d --pull always`.

## Error reports and performance data (Sentry)

With `SENTRY_DSN` set, the server and the web app send error reports to
Sentry (or a compatible service). The release is `backup@<version>`.
Reports never contain file names, names, email addresses, keys, request data
or variables. The worker's alert job checks in as the cron monitor
`backup-alerts`.

## Logs

Every process logs JSON lines to standard output (`docker compose logs
web`). Logs carry identifiers (source, run, request), never file names,
personal data or secrets. A run's own log (steps, files that could not be
copied) is on its page in the app.

## Hardening

- Serve the app over HTTPS only. Agents send their token and the backups
  over this connection.
- Keep the admins few: they can download every backup, including the HR
  data from Personio, the CRM from HubSpot, MailerLite subscribers and mail from Gmail. Every
  download is in the audit log.
- Keep the recovery kit and a copy of `.env` offline, apart from the server.
- Use a bucket in a project of its own, with Object Lock
  ([The bucket](#the-bucket)).
- Use read-only access for the sources: the service account's scopes are
  `drive.readonly` and `gmail.readonly`; Personio credentials, the keys of
  S3 bucket sources and GitHub tokens need only read permissions; HubSpot's
  service key has only read scopes; the Notion integration needs only Read
  content. Use a dedicated API token for MailerLite. Backup only makes
  read requests with it. Tally keys inherit the user's permissions. Limit that user to
  the workspaces you want to back up.
