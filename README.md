# Meldgrove Backup

Self-hosted backups of what an organization cannot lose: the database and
files of every Meldgrove app, Google Drive, Personio, S3 buckets, GitHub,
HubSpot, MailerLite, Gmail, Notion and Tally Forms,
encrypted and deduplicated into one repository in S3-compatible storage such
as Hetzner Object Storage.

- **One dashboard.** Every source with its status (OK, failed, overdue,
  running), its last successful backup, size and next run; the target with
  its size, integrity check and protection; the runs with their logs.
- **Meldgrove apps** through the
  [backup agent](https://github.com/meldgrove/backup-agent), a small
  sidecar in each app's compose file: it streams a `pg_dump` and the app's
  volumes on request, connects out over HTTPS, and opens no port.
- **Google Drive** (Google Workspace): folders, one shared drive or all shared
  drives of a user through a
  service account with domain-wide delegation and read-only access. Google
  Docs, Sheets and Slides are saved as Office files.
- **Personio:** every person with every attribute the API credential may
  read (JSON and CSV), and each person's documents.
- **S3 buckets:** the objects of an S3-compatible bucket, or of one folder
  in it, through a read-only key; for example the uploads an app keeps in a
  bucket.
- **GitHub:** every active (not archived) repository of an organization,
  or selected repositories, with every branch, tag and pull request, and
  their wikis, as git bundles, through a read-only token.
- **HubSpot:** contacts, companies, deals, tickets and activities with
  their properties, associations, owners and pipelines. You can also include
  segments with their members and marketing events with their participants.
- **MailerLite** backs up subscribers in every status, including those
  who unsubscribed, with custom fields, groups and segment memberships.
- **Gmail** (Google Workspace): the mailboxes of selected users, each
  message as an `.eml` file with the mailbox's labels, through a service
  account with domain-wide delegation and read-only access.
- **Notion:** the pages and databases of the teamspaces an integration is
  connected to, with their blocks, properties and the files Notion hosts;
  each run reads only the pages that changed.
- **Tally Forms** backs up all accessible forms, including drafts, with
  their settings, completed submissions and uploads.
- **Skip files:** Google Drive and S3 bucket sources can leave out video
  files, other file types, folders and files over a size; Notion sources,
  uploaded videos and other file types.
- **restic does the work:** encryption, deduplication, compression,
  snapshots, retention per source and integrity checks. One schedule and
  one retention per source; a daily upkeep.
- **Restore without the app:** the recovery kit holds the bucket's address,
  keys and the repository password, so the plain restic command line
  restores everything even when this app is gone. In the app, each snapshot
  downloads as a tar or zip file.
- **[Monitoring and alerts](docs/sources.md#monitoring-and-alerts)** for service outages, missing or failed preparation and failed or overdue backups. Email and Slack can repeat critical alerts. Set a heartbeat URL
  for an outside monitor, which raises the alarm when the app itself stops.
- **Admins only:** [IAM passkeys](docs/configuration.md#iam-passkeys-on-a-new-installation)
  or direct external OpenID Connect sign-in requires a
  [reviewed assignment](docs/configuration.md#sign-in-and-admins).
  An audit log records every change and download.
- **Settings from the command line:** `cli settings` sets the target, the
  sources and the alerts on the server, without a browser, with the same
  checks as the pages.

Hono server, React web app, PostgreSQL, restic, rclone, git, one Docker image; the
backup agent is a Go program with an image of its own.

## Install on Linux

For stable 0.3.0, use the [manual setup](https://github.com/meldgrove/backup/blob/v0.3.0/docs/deployment.md#setup).
To move an existing installation, follow the [rename instructions](docs/deployment.md#moving-from-meldgrove-backups).

On a new Docker server with systemd, a checkout of `main` also supports
[guided installation](docs/deployment.md#guided-installation) with its
matching signed build.

```sh
sudo ./meldgrove install backup
```

## Documentation

- [Deployment](docs/deployment.md): the server, the bucket (Hetzner Object
  Storage with Object Lock and lifecycle rules), settings from the command
  line, upgrades, automatic updates.
- [Coolify](docs/coolify.md): running it on Coolify instead.
- [Sources](docs/sources.md): connecting Meldgrove apps, Google Drive,
  Personio, S3 buckets, GitHub, HubSpot, MailerLite, Gmail, Notion and Tally Forms.
- [Restore](docs/restore.md): getting data back, with or without the app.
- [Hub and CRM recovery drill](docs/recovery-drill.md) and operator checklist.
- [Configuration](docs/configuration.md): every environment variable.
- [Architecture](docs/architecture.md): how it works inside.
- [Contributing](CONTRIBUTING.md): development setup, checks, releases.

## Quick start (development)

Follow the [development setup](CONTRIBUTING.md#development-setup) to
start the services, migrate the database and review the staff mapping.
After applying the reviewed mapping, sign in as `grace@example.org` (admin)
or `lin@example.org` (superadmin).
As a superadmin, open **Administration** from the user menu or the shield
in the header. Under **Settings → Target**, enter the values from
`.env.example`, create the repository, then add a source.

## License

Copyright 2026 Meldgrove

Licensed under the [GNU Affero General Public License, version 3 only](LICENSE)
(`AGPL-3.0-only`). See [third-party notices](THIRD_PARTY_NOTICES).
