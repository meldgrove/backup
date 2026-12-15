# Hub and CRM recovery drill

This exercise backs up two disposable installations through the real backup
agent and Backup web server. It restores them separately while the source
apps and Backup are offline. Run it before rolling out a change to an app's
schema, storage, encryption, sign-in or backup agent. Repeat the checks on a
protected copy of each actual installation before relying on its backups.

## Run with synthetic data

Use a local Linux Docker Engine, Docker Compose v2, OpenSSL 3 and Python 3.11 or newer.
The runner uses `/var/run/docker.sock` and creates a random Compose project
with internal networks and no host ports. Containers have no access to
the Docker socket. The runner uses no existing volume, database, bucket
or sign-in provider. All application servers run in web mode. Workers,
email delivery, external providers and scheduled jobs stay off. A local
HTTPS issuer supplies signed OpenID Connect responses for the test accounts.
OpenSSL creates a one-day certificate for the drill. Only the probe receives
its private key, in temporary memory.
The apps mount the public certificate read-only. The probe connects to each
web process over the internal network, preserving the configured origin as
a reverse proxy would.

Load the images before starting. Use trusted builds of the three apps, with
the same entrypoints as their release images. All three builds must support
reviewed staff identities. Hub and CRM need their app switch migrations.
Hub also needs its Projects migration history. The example assumes
neighboring Git checkouts of
Backup, Hub and CRM. Run it from the Backup checkout.
Build one image at a time.

```sh
export BACKUP_IMAGE="backup-drill:$(git rev-parse --short=12 HEAD)"
export HUB_IMAGE="hub-drill:$(git -C ../hub rev-parse --short=12 HEAD)"
export CRM_IMAGE="crm-drill:$(git -C ../crm rev-parse --short=12 HEAD)"
export AGENT_IMAGE=ghcr.io/meldgrove/backup-agent:0.1
docker build -t "$BACKUP_IMAGE" .
docker build -t "$HUB_IMAGE" ../hub
docker build -t "$CRM_IMAGE" ../crm
for image in "$AGENT_IMAGE" postgres:18 pgvector/pgvector:pg18 \
  rustfs/rustfs:1.0.5 amazon/aws-cli:2.40.2 node:26.13.1-bookworm-slim
do
  docker pull "$image"
done
```

With those images present the drill runs offline. The runner generates its
own credentials and keeps the recovery kit, app keys and session cookies in
memory. The runner writes a JSON report to standard output. Save it with
the release evidence.

```sh
python3 -B scripts/recovery/run.py > recovery-result.json
```

Check the exit status. Only a zero exit and a complete report count as a
pass. The runner removes its containers, networks and volumes on exit. If
the host stops mid-run, identify the project by the random name printed at
startup and inspect its resources before cleanup. Never point this exercise
at a production Docker context or copy any real credentials into it.

## What the drill proves

- Backup starts with sign-in locked. A reviewed local assignment grants
  one administrator access. The drill recovers the catalogue and its
  encrypted storage settings using the offline recovery kit before
  starting the restored web server. The same administrator can then sign
  in and see both sources. A different subject cannot. The restored
  Backup server and database stop before either app is restored.
- The drill applies Hub's migrations up to the last version with Projects. It
  seeds two staff identities and a private inbox task, then runs the full
  upgrade. The operator commands `people inventory` and `people map` move
  an administrator to a new subject while keeping the same local ID. Hub
  derives roles and teams from provider groups. A former staff member
  remains disabled even with a valid member group. The private task and
  owner survive in the restricted archive.
- A new CRM installation starts without a password or staff policy. The
  drill runs `cli staff plan` and `cli staff apply --review` to bootstrap
  the administrator. The administrator assigns a local role and team to an
  invited person. That person cannot sign in until a second reviewed mapping
  links both accounts. Applying it invalidates the first session. Password
  sign-in stays disabled. All three apps refuse a different subject using the
  administrator's email.
- Hub receives a private Handbook page and a 2 MiB upload in a team space.
  CRM imports a contact owned by the administrator. The other active person
  signs in but receives 404 for the page, file and contact. CRM imports parsed
  rows into PostgreSQL. There is no separate CRM uploads volume.
- Each app saves a synthetic encrypted credential through its normal API.
  The exercise never calls the configured AI or email service. It verifies
  that the API can decrypt the restored value. A missing encryption key must
  cause a visible startup failure. CRM redacts the configuration details.
- With both apps stopped, each agent must receive HTTP 401 for a random
  token. With the correct token each agent must identify its own source.
  Backup must report success without warnings. The drill checks
  the recovery kit with `restic check --read-data`. It takes a separate
  catalogue dump with `pg_dump` and restic, restores it without the original
  Backup server and verifies its encrypted target configuration.
- A clean PostgreSQL instance and a new Hub volume receive the exact
  snapshot selected by source tag and run ID. The drill compares database
  versions, extensions, migration records, selected row counts and contents,
  then checks the downloaded upload against the original SHA-256. It
  checks the source installations again after each restore.
- A pre-backup signed session must work inside isolation. The exercise
  invalidates the restored sessions, verifies rejection of the old cookie,
  then signs in both accounts again. It checks ownership, roles, teams,
  private access and the absence of unexpected grants and connections.
  The CRM invitation email and its delivery job must still be pending with
  zero attempts. The drill removes both from the restored database only and
  verifies empty email and webhook queues. Hub's search work stays queued
  without its worker.

Each report includes the image references, agent and restic versions,
snapshot IDs and timestamps, record counts, checksums and two measurements.
`restoreSeconds` starts before provisioning the new database and ends after
the application checks. `dataAgeSeconds` measures the time between the
agent's snapshot timestamp and those checks. These small fixtures exercise
the procedure. Measure downtime and data loss again at deployment scale.

## Example result

The 12.12.2026 drill passed with local application builds from Backup
`99bc571e2b15`, Hub `8de2f5fdb280` and CRM `0a675a908bb8`. It used Node.js
26.13.1, backup agent 0.1.2, restic 0.19.1, PostgreSQL 18.7 and PL/pgSQL 1.0.
The separate catalogue restore recovered the encrypted storage settings,
both completed runs and the reviewed administrator's access.

- **Hub** restored in 18.71 seconds. The snapshot was 41.86 seconds old at
  verification. The database held pgvector 1.0.0, 28 migrations, two active
  accounts and a disabled owner of a private archived task. The team space
  had one page, one file and a pending search job. The original, archived
  and downloaded file all had SHA-256
  `a93fdab0592fa0cc3cfd92c166c5feb9b44441a714dfae0b3ef8dac459dc484d`.
- **CRM** restored in 18.91 seconds. The snapshot was 55.37 seconds old at
  verification. The database held pg_trgm 1.6, unaccent 1.1, eight
  migrations, two staff accounts, one team and one restricted contact.
  Removing one obsolete invitation email and its job from the restored
  copy left both delivery queues empty. The original remained untouched.

All three installations passed the sign-in, permissions, decryption and
revocation checks above. No messages left the test networks. This run used
locally packaged app bundles and synthetic identities. Repeat the drill on
the actual release images before deployment. The exercise does not test
external providers, scheduled backups, cutover or recovery at production
scale.

## Operator checklist for an installation

1. **Inventory the installation.** Record the app image digest, PostgreSQL
   major and extension versions, enabled features, upload locations,
   ownership and expected file hashes. Include Hub's `files` volume, any
   installed pgvector extension, its private `hub_retired_work` archive
   if present, and CRM's Graphile Worker schema. Record
   the source tag and who can retrieve the recovery kit. Keep the Backup
   catalogue snapshot, its own `ENCRYPTION_KEY` and an offline recovery kit
   available even after losing the Backup server. Store the reviewed
   [Backup administrator mapping](configuration.md#review-and-assign-administrators)
   separately and verify it against the current provider before restoring
   administrator access.
2. **Protect the keys separately.** Keep each app's `AUTH_SECRET`,
   `ENCRYPTION_KEY`, `OIDC_CLIENT_SECRET`, OIDC settings, integration credentials
   and other configuration in the installation's protected secret store.
   Record how an authorized second operator retrieves each version. The
   manifest lists key names only. A matching database without its encryption
   key cannot recover encrypted credentials.
3. **Check the agent.** Give each source a unique token and only its own
   database and read-only mounts. Run `backup-agent check`, then verify a
   full backup. A schema-only check can succeed while the CRM dump fails
   because of row-level security on the private job tables. On upgraded
   Hub installations, verify the reader can back up `hub_retired_work.records`
   without granting access to ordinary users. The drill uses
   a dedicated read login in each isolated cluster. Its CRM reader can see
   rows protected by those policies. Do not copy this cluster-wide privilege
   to a shared server. Use the supported application owner or a backup role
   reviewed for that installation and verify the full dump.
4. **Capture a consistent point.** Pause deployments, imports, web writes and
   workers. Keep PostgreSQL and the agents running. Take fresh snapshots.
   Confirm that the source, image, timestamp, volumes, sizes and counts match
   and that there are no warnings. Preserve a list of changes and revocations
   after the snapshot. Resume the source writers when the copies are complete.
5. **Restore into isolation.** Follow the [restore instructions](restore.md)
   with a new, empty database and fresh volumes for one app at a time.
   Keep the source installation intact. Use the same PostgreSQL extensions
   and app image. Restore the matching files and keys, preserving volume
   permissions. Block external network access, mail and webhooks, and start
   only the web process. Use a separate test identity provider. Protect all
   temporary dumps and remove them after verification.
6. **Verify before reconnecting.** Compare counts and file hashes, confirm
   the correct owner can download a private file and an outsider cannot,
   and verify decryption through the app. Review Hub's `people inventory`
   and CRM's `cli staff status`. Compare subjects, roles, local assignments
   and teams with the approved mapping and current provider records.
   Never bootstrap a restored database. Reconcile any provider or client
   change using the identity migration procedures for
   [Hub](https://github.com/meldgrove/hub/blob/main/docs/identity-and-access.md#review-staff-identities)
   and [CRM](https://github.com/meldgrove/crm/blob/main/docs/staff-identity.md).
   Invalidate old sessions and reconcile
   disabled users, shares, connected accounts, OAuth grants and revoked
   tokens against the current authorization records. Review queued work,
   especially mail, webhooks, imports and directory sync. Cancel obsolete
   work and avoid duplicate deliveries. If these decisions cannot be
   reconstructed, keep access and delivery disabled.
7. **Record and decide.** Record commands, versions, snapshot age, elapsed
   time, verification results and any gaps without secrets. Get an
   independent operator to repeat the checks. Reconnect only the intended
   installation after approval. Keep the original data available until
   cutover is verified. If verification fails, stop the restored copy and
   investigate while the original remains intact.
