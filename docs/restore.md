# Restore

Getting data back: from the app, or with the plain restic command line and
the recovery kit when the app is gone. The app never writes into a source;
restoring is a step a person takes.

## From the app

On a source's page, each snapshot has a **Download** link:

- **Meldgrove app:** a tar file (`backup.tar` of the snapshot) with
  `manifest.json`, `db.dump` and `volumes/<name>/`.
- **Google Drive, Personio, S3 bucket, GitHub, HubSpot, MailerLite, Gmail, Notion, Tally Forms:** a
  zip file of the copy at that time.

Every download is in the audit log.

## Without the app: the recovery kit

The recovery kit (**Settings → Target → Download recovery kit**) holds
everything restic needs. On any computer with
[restic](https://restic.net/) 0.17 or later:

```sh
export RESTIC_REPOSITORY=s3:https://hel1.your-objectstorage.com/acme-backups
export RESTIC_PASSWORD=…
export AWS_ACCESS_KEY_ID=…
export AWS_SECRET_ACCESS_KEY=…
export AWS_DEFAULT_REGION=hel1

restic snapshots                      # every snapshot with its tag (source:<id>)
restic snapshots --tag source:<id>    # the snapshots of one source
```

The kit lists which tag belongs to which source.

## Bundled IAM and ZITADEL

Follow [IAM's paired restore procedure](https://github.com/meldgrove/iam/blob/main/docs/bundled-operations.md#recover-a-held-generation)
for encrypted archives in `volumes/identity/`. Only a sealed pair with an
unspent approval can transfer sign-in while the originals remain stopped.
After IAM resumes, use the copy for offline reconciliation only. Skip the
ordinary app database procedure below.

## A Meldgrove app

Restore into a **new, isolated installation**. Use a separate project, an
empty database and fresh volumes. Keep the original installation intact.
Block outgoing mail, webhooks, workers, scheduled updates and network access
to other services. For Hub and CRM, follow the
[operator checklist](recovery-drill.md#operator-checklist-for-an-installation).

1. **Get the archive** from the app or with restic. Check the source,
   timestamp and snapshot ID before extracting it in a private directory.
   Use only a trusted snapshot. Inspect the entries for unexpected paths,
   links or files. Set `SNAPSHOT` to the verified ID.

   ```sh
   umask 077
   restic dump "${SNAPSHOT:?Set the snapshot ID}" /backup.tar > backup.tar
   tar -tf backup.tar
   mkdir restore && tar -xf backup.tar -C restore
   cat restore/manifest.json
   ```

2. **Prepare the database** with the correct PostgreSQL version and
   extensions. Use the same app version as the snapshot. Confirm the
   destination and restore as its owner. The examples skip grants to
   roles from the original server. Review and reapply the necessary
   database permissions before granting access. For a fresh PostgreSQL
   container from `compose.postgres.yaml`, with only the database running,
   set `RESTORE_USER` and `RESTORE_DB` to the new owner and database.

   ```sh
   docker compose exec -T postgres pg_restore --exit-on-error --no-owner \
     --no-privileges --username "${RESTORE_USER:?Set the new owner}" \
     --dbname "${RESTORE_DB:?Set the new database}" < restore/db.dump
   ```

   With a database elsewhere, use a protected PostgreSQL service definition
   for the new database and a matching or newer `pg_restore`.

   ```sh
   pg_restore --exit-on-error --no-owner --no-privileges --dbname=service=restore restore/db.dump
   ```

3. **Restore files** into each empty volume with the app's user and group.
   For Hub's `files`, set `RESTORE_FILES` to the new project's volume.
   The following example refuses to write into a nonempty volume.
   Use a trusted local copy of the utility image.

   ```sh
   docker run --rm --pull=never --network none \
     -v "${RESTORE_FILES:?Set the new files volume}:/target" \
     -v "$PWD/restore/volumes/files:/source:ro" alpine \
     sh -ec 'test -z "$(ls -A /target)" && cp -a /source/. /target/ && chown -R 1000:1000 /target'
   ```

4. **Recover keys** from the separate protected copy of the installation's
   settings. The manifest and recovery kit list names such as
   `ENCRYPTION_KEY`. The app backup does not contain their values.
5. **Verify the web process** with a local test identity provider. Compare
   row counts, owners and file hashes. Verify decryption and denied access.
   Invalidate stale sessions and reconcile revocations, queued work and
   pending deliveries before connecting external services. Follow the
   app's deployment guide for any other steps and for cutover. Remove
   temporary dumps and credentials after verification.

## Google Drive

```sh
restic restore <snapshot> --target ./restore
```

The files are under `./restore/data/staging/<source id>/`. Upload them back
to Drive (drag them into the drive in the browser, or with
[rclone](https://rclone.org) `copy`). Google Docs, Sheets and Slides come
back as Office files; Drive converts them when they are opened.

## Gmail

```sh
restic restore <snapshot> --target ./restore
```

Each user's mail is under `./restore/data/staging/<source id>/<address>/`:
`messages/` holds each message as an `.eml` file, which mail programs open;
`labels.json` names the labels each message had. To put messages back into
a mailbox, copy them into it with a mail program connected to it over IMAP.

## S3 bucket

```sh
restic restore <snapshot> --target ./restore
```

The objects are under `./restore/data/staging/<source id>/`, without the
folder's name if the source copied one folder. Copy them back into the
bucket, into that folder when the source copied one (for example
`originals/`), with [rclone](https://rclone.org) `copy` or `aws s3 sync`.

## Personio

```sh
restic restore <snapshot> --target ./restore
```

`employees.csv` and `employees.json` hold the people with their
attributes, `documents/` each person's documents. Personio has no import of
a whole export: take the records you need from the files.

## GitHub

```sh
restic restore <snapshot> --target ./restore
git clone ./restore/data/staging/<source id>/acme/website.bundle website
```

Each repository is a bundle, `<owner>/<name>.bundle` (its wiki:
`<owner>/<name>.wiki.bundle`); `git clone` restores every branch and tag. To
put a repository back on GitHub, create an empty repository and push the
branches and tags (GitHub refuses the refs of pull requests):

```sh
git clone --mirror ./restore/data/staging/<source id>/acme/website.bundle website.git
cd website.git
git push https://github.com/acme/website.git 'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
```

A wiki goes back the same way, to `https://github.com/acme/website.wiki.git`,
once the repository's wiki has a first page.

## HubSpot

```sh
restic restore <snapshot> --target ./restore
```

Each object's records are in `<object>/records-*.ndjson`, one JSON object
per line; `properties/`, `owners.json` and `pipelines/` explain their
values, and `associations/` links them (each pair's `labels.json` names
the association types). HubSpot has no import of a whole
export: take the records you need. HubSpot's import takes CSV files, for
example:

```sh
jq -r '[.id, .properties.email, .properties.firstname, .properties.lastname] | @csv' \
  contacts/records-*.ndjson > contacts.csv
```

Segments and marketing events are optional. Check `export.json` for
`segments` and `marketingEvents`. A missing count means the category
was skipped or predates support for it. Zero means the list was empty.
A `null` count means the read was incomplete and some files may be
from an earlier backup.

For a segment, open `segments/<list ID>/definition.json` for its object
type and filters. Match each `recordId` in `members-*.ndjson` to the
`id` of a record of that type. For a marketing event, open
`marketing-events/<event ID>/event.json`. Each line in that folder's
`participants-*.ndjson` links `associations.contact.contactId` to a
contact and gives its `properties.attendanceState`. Empty segments and
events have only the JSON file. If you recreate records in HubSpot, map
the IDs in the backup to the new IDs before rebuilding memberships or
attendance.

## MailerLite

Download the ZIP or restore the snapshot with restic.

```sh
restic restore <snapshot> --target ./restore
```

Read `subscribers/records-*.ndjson` one line at a time. Match each
subscriber's `fields` keys to `fields.json` and `groups[].id` to
`groups.json`. Keep IDs as strings. Each folder under `segments/` uses
the segment ID from `segments.json`. Its files list subscriber IDs
and statuses at backup time. Recreate dynamic filters by hand.

**Preserve opt-outs.** Check for newer unsubscribes before importing
records. Keep inactive addresses out of active lists and never use
`resubscribe` to replay a backup. See [MailerLite's subscriber status
rules](https://developers.mailerlite.com/api/subscribers).

## Notion

```sh
restic restore <snapshot> --target ./restore
```

`index.json` lists every page and database with its title and parent;
`pages/<page id>/page.json` holds a page's properties and blocks (text
is in each block's `rich_text`), `pages/<page id>/files/` its files, and
`data-sources/` the columns of each database. Notion has no import of
these files: take what you need from them, by hand or with Notion's API.

## Tally Forms

Download the snapshot or run `restic restore <snapshot> --target ./restore`.
Open `forms/<form ID>/form.json` for the form name, blocks, and settings.
Use these to rebuild the form in Tally. Backup does not write submissions
back into Tally.

Read each `submissions-*.ndjson` file one line at a time. Match each entry
in `responses` by `questionId` to an `id` in `questions.json`. For an upload
or signature, follow the answer's `path` from the directory containing
`forms/`. The file is stored by ID. Its original name is in `name`.
If the run warned about a missing file, check the run log and earlier snapshots.

## This app (Meldgrove Backup)

If this server [hosts an IAM witness](deployment.md#hosting-an-iam-restore-witness),
preserve its live ledger separately. Never roll it back with Backup or
initialize another ledger. If its history is uncertain, stop IAM restores.

Prepare an empty, isolated destination as above. Point the PostgreSQL
service named `restore` at that destination before running these commands.

```sh
restic snapshots --tag source:self
restic dump "${CATALOG_SNAPSHOT:?Set the catalogue snapshot ID}" /backups.dump > backups.dump
pg_restore --exit-on-error --no-owner --no-privileges --dbname=service=restore backups.dump
```

Start the app with the same `ENCRYPTION_KEY` as before: it opens the stored
secrets. Without the database, a new installation can use the existing
repository: under **Settings → Target**, enter the bucket, then
**Connect to an existing repository** with the password from the recovery
kit, and add the sources again.

## Test restores

Run the [Hub and CRM recovery drill](recovery-drill.md) to test separate
restores with synthetic records, uploaded files and independently held keys.

A backup is only as good as its last restore. Restore one snapshot of each
source to another place now and then (for example each quarter), and write
down that it worked.
