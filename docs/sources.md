# Sources

What Meldgrove Backup backs up, and how to connect it. Add a source under
**Sources → Add source**. Each source has its own schedule (every few
hours, daily or weekly, in the server's time zone `TZ`) and its own
retention: the last N snapshots, and the newest snapshot of each of the last
N hours, days, weeks, months and years; the newest snapshot always stays.
For a source backed up every few hours, the upkeep can remove snapshots
taken on the same day; set Snapshots or Hours to keep more.
**Test** checks the connection, **Back up now** starts a backup at once. On the server, `cli settings` adds
and changes sources without a browser ([below](#from-the-command-line)).

If a backup fails or finishes with warnings, the source page shows the
error or the first five warnings. **View run** opens the full list and log.
A queued, running or cancelled retry leaves the previous result visible.
A successful backup clears it.

Files that cannot be downloaded end a run with a warning, as long as the
snapshot holds any file. When not one could be saved, the run fails.

## Monitoring and alerts

Edit any source to enable the checks independently. Both are off by
default. Pausing the source stops its checks and alerts. The dashboard
shows service health, preparation and collection separately. A successful
upload cannot clear a service outage. Backup never restarts a service or
runs a preparation script.

- **Public health URL** checks an HTTPS endpoint every minute. Use a
  public DNS name on port 443 without credentials, query, fragment or
  secrets in the path. Backup expects a 2xx response within five seconds
  and follows no redirects. After three consecutive failures it alerts.
  One success clears the outage. After three minutes without a check
  result, Backup shows **Monitoring overdue**, alerts separately and
  suspends the healthy heartbeat. A new result clears this warning even
  if the service is still down. For sign-in, use
  `https://login.example.org/.well-known/openid-configuration`. The JSON
  issuer must match `https://login.example.org`. This checks discovery
  without signing in to an account.
- **Daily preparation deadline** watches a script that produces an
  archive before collection. Choose a time after the expected finish,
  e.g. 02:25 for a 02:15 start. The check runs daily in the server's
  time zone, independently of collection. Report success on the same
  calendar day before the deadline. The worker alerts on its next
  minute check after a failure or a missed deadline, even when the script
  never started. A late success clears the problem. It cannot cover
  tomorrow's deadline. A skipped deadline moves forward by the clock
  change (02:25 becomes 03:25 for a one-hour jump). A repeated deadline
  counts once, at its first occurrence.
- **Lasting warnings** need no setting. When every backup of a source had
  the same warning for a week, Backup sends one alert, for example when a
  mailbox stays refused. Critical sources get no reminders for it either,
  and the heartbeat goes on. Another kind of warning alerts on its own
  after a week.
- **Critical alerts** repeat every 15 minutes until recovery. Normal
  alerts go out once per problem. The source page shows the latest
  attempt for each channel. Sent means Slack or the mail server accepted
  the message. Backup retries a failed channel independently while the
  problem persists. Configure [email or Slack](deployment.md#alerts)
  and test delivery. The outside heartbeat stops during an incident.

The operator command accepts the following field in a source's JSON.
Omit it to preserve the settings or set it to `null` to remove them.
Set either optional check to `null` to disable just that check.

```json
{
  "monitoring": {
    "healthUrl": "https://login.example.org/.well-known/openid-configuration",
    "preparationBy": "02:25",
    "severity": "critical"
  }
}
```

### Report preparation

Save the deadline, then choose **Create preparation token** on the
source, or run `cli tokens create preparation --source <id>`. Store the
one-time output as a secret. The token can only report preparation for
this source. Replacing it or clearing the deadline revokes it.

Send JSON to `POST /api/preparation/v1/report` over HTTPS with
`Authorization: Bearer <preparation token>` and `Content-Type: application/json`.

1. Before interrupting service, send `{"status":"started"}`. Keep the
   `runId` from the JSON response.
2. After publishing the archive and checking service recovery, send
   `{"status":"succeeded","runId":"<runId>"}`. On error send
   `{"status":"failed","runId":"<runId>"}` from the failure handler.
   Keep the service's own recovery steps independent of reporting.
3. A duplicate completion for the current run is safe. A conflicting
   start or stale completion returns HTTP 409. A paused source rejects
   reports. After a missed deadline a new start can replace a stalled run.

## Meldgrove apps

The app's server runs the
[backup agent](https://github.com/meldgrove/backup-agent), a sidecar
service in the app's compose file. When a backup is due, the agent dumps the
app's database (`pg_dump`) and reads the app's volumes (read-only), and
streams both as one tar file to Backup, which stores it with restic. The
agent connects out over HTTPS; it opens no port and holds no key of the
bucket.

1. In Backup, add a source of the kind **Meldgrove app**, e.g. "Handbook".
   The app shows the agent's token once, with the two lines for the app's
   `.env`:

   ```sh
   BACKUP_URL=https://backup.example.org
   BACKUP_TOKEN=mgb_…
   ```

2. On the app's server, put the lines into the app's `.env` and make sure
   its compose file has the `backup-agent` service (the app's deployment
   guide shows it; apps without it get it with an update). Then
   `docker compose up -d`.
3. The source page shows when the agent last asked, its version, the app's
   image, and the volumes it sees. **Back up now** runs the first backup.

**The agent's user.** Run the agent as the app's user (`user:` of the
agent's service). An app that keeps private folders readable only by their
owner (`0700`) needs it, such as `user: "10001:10001"`. A folder the agent
cannot read fails the backup.

**Keys a restore needs.** The agent's `APP_SECRETS` names the settings in
the app's `.env` that a restore needs, such as `ENCRYPTION_KEY`. The agent
reports the names, never the values; the source page and the recovery kit
list them. The backups do not hold these keys: keep a copy of the app's
`.env` apart from its server, with the recovery kit.

**Restarts.** A restart of Backup’s `web` or of the agent during a backup
ends the upload; the backup is then queued again, and the agent sends it
again from the beginning at its next poll
([Upgrades](deployment.md#upgrades)). After a crash of either, only a
scheduled backup is queued again, once. Schedule an app's backup before the
times its own updates run database migrations: a fresh backup is the way
back.

**Repository locks.** Backup checks for stale locks before handing out
an app job. If a lock still blocks a scheduled backup, the agent can
receive one fresh job for that collection. A manual backup reports
the problem after a short wait. Check the run and its snapshot before
[retrying a missed collection](deployment.md#a-repository-lock-blocked-a-backup),
especially if a restart interrupted the save.

**Existing agents.** An agent already configured with a legacy `bkp_` token
keeps working with its original source and database. Backup checks the
entire token against the stored hash. New and replacement tokens use
`mgb_`. When switching to the Meldgrove agent, replace the token and
update the agent together, then verify the source with `backup-agent check`.

The token belongs to the source; **New token** replaces it (the old one
stops working at once). Each snapshot holds one file, `backup.tar`:
`manifest.json`, `db.dump` (`pg_dump` custom format) and `volumes/<name>/`.

A backup that the agent does not pick up within 2 hours fails ("The agent did
not ask for the job"), so a stopped agent shows up as a failed or overdue
source.

## Google Drive

For Google Workspace. A service account acts, with domain-wide delegation,
as a Workspace user with read-only access to Drive, and lists a shared
drive, a set of folders, or all shared drives the user is a member of. Each
run downloads only what is new or changed
([below](#how-large-sources-fit)). Google Docs, Sheets, Slides and Drawings
are saved as `.docx`, `.xlsx`, `.pptx` and `.svg`.

1. **Service account:** in the [Google Cloud console](https://console.cloud.google.com),
   in a project of your organization, enable the Google Drive API, create a
   service account, and create a JSON key for it.
2. **Domain-wide delegation:** in the
   [Google Admin console](https://admin.google.com) under Security → Access
   and data control → API controls → Manage domain-wide delegation, add the
   service account's client ID with the scope
   `https://www.googleapis.com/auth/drive.readonly`.
3. **The user to act as:** a Workspace user that sees what to back up, for
   example a dedicated `backup@example.org`, a member (Viewer is enough) of
   the shared drives, or with the folders shared with it.
4. In Backup, add a source of the kind **Google Drive**: the user's
   address, what to back up (the shared drive's ID; the folders' IDs, the
   last part of their address, `drive.google.com/drive/folders/<id>`, with
   a name for each; or all shared drives), and the JSON key.
5. **Test** checks access and counts the files.
6. Optional: under **Skip files**, leave out videos, other file types,
   folders or large files ([below](#skip-files)).

**All shared drives** backs up every shared drive the user is a member of,
each in a folder named after the drive (`Finance`, and `Finance 2` for a
second drive of that name). Each run lists the drives again: a drive the
user joins is backed up from the next run on, and a drive the user leaves
(or that is deleted) is no longer in new snapshots; older snapshots keep it
until the retention forgets them. A renamed drive is downloaded again under
its new name. When the user is a member of no shared drive, the run fails,
so a wrong user never saves an empty snapshot. A Workspace admin is not a
member of every drive: add the backup user to each shared drive to back up
(Viewer is enough).

Drive allows several files of one name in a folder. Each of them is backed
up with its Drive ID in its name: `minutes (1AbC…).docx`, so it can be
found in Drive (`drive.google.com/file/d/<id>`). The files of folders of
one name are backed up together, in one folder. Files Google flags as
malware or spam are backed up too when the user is a manager of the shared
drive; otherwise Google refuses them and the run ends with a warning.

Files that cannot be downloaded (for example a Google document larger than
Google's export limit) are listed in the run's log, and the run ends with a
warning; the snapshot holds their earlier version, if there is one. When
Google refuses the listing (wrong key, missing delegation, a folder that
cannot be read), the run fails and saves nothing, so an old state is never
saved as if it were current. Whether Google's export limit of 10 MB applies
to rclone's way of exporting is not verified.

## Personio

Every person with every attribute the API credential may read, and each
person's documents. Each run saves:

| File                                        | Content                                                                             |
| ------------------------------------------- | ----------------------------------------------------------------------------------- |
| `employees.json`                            | Every person as Personio sends them                                                 |
| `employees.csv`                             | One row per person, one column per attribute (UTF-8, opens in spreadsheet programs) |
| `attributes.json`                           | The attributes the credential may read                                              |
| `documents/<id> <last name>, <first name>/` | The person's documents and `documents.json` (their list)                            |
| `document-categories.json`, `export.json`   | Document categories; when and how much was exported                                 |

1. In Personio, create API credentials (Marketplace → Connected
   integrations → Create custom integration; it needs the Core Pro plan)
   with **read** access to the employee attributes to back up and to
   documents. Personio sends only the attributes ticked for the credential.
2. In Backup, add a source of the kind **Personio**: the client ID and
   secret, and whether to back up documents.
3. **Test** counts the people and checks that documents can be listed.

People come from Personio's API v1, documents from its Document Management
API v2, which Personio calls beta. Documents already in a snapshot are not
downloaded again ([below](#how-large-sources-fit)). Documents that cannot be downloaded (for example marked
unsafe by Personio's virus scan) are listed in the run's log, and the run
ends with a warning. Documents of Personio Payroll and DATEV are not
available through the API.

**Privacy:** these are personnel records under the GDPR. Only admins can
see or download them, and every download is in the audit log. The
retention decides how long the data of people who left stays in the
backups; choose and document that period. A deleted source can take its
snapshots with it (**Delete → Forget its snapshots**); the next upkeep then
removes the data, and the bucket's lifecycle rules remove the old versions
once their lock ends.

## S3 bucket

The objects of an S3-compatible bucket (Hetzner Object Storage, AWS S3,
MinIO, RustFS, …), or of one folder in it. For example the uploads of an
app that keeps its files in a bucket, which its backup agent does not see:
back up the bucket with this source, and the app's database with an app
source.

rclone lists the bucket; each run downloads only the objects whose size or
upload time changed ([below](#how-large-sources-fit)).

1. **A key that may only read the bucket:** list and read its objects
   (`s3:ListBucket`, `s3:GetObject`); Backup never writes to it. Hetzner's
   keys are valid for every bucket of their project, and whether Hetzner can
   limit a key to reading one bucket is not verified. A key that may also
   write works, but then a taken-over Backup server could change the bucket.
2. In Backup, add a source of the kind **S3 bucket**: the endpoint (e.g.
   `https://fsn1.your-objectstorage.com`), the region if the provider needs
   one, the bucket's name, optionally a folder in it (only the objects under
   it), and the key. The secret key is stored encrypted and never shown
   again.
3. **Test** counts the objects and their size.
4. Optional: under **Skip files**, leave out videos, other file types,
   folders or large objects ([below](#skip-files)).

Objects that cannot be downloaded are listed in the run's log, and the run
ends with a warning; the snapshot holds their earlier version, if there is
one. When the bucket refuses the listing (wrong key, missing bucket), the
run fails and saves nothing, so an old state is never saved as if it were
current. A folder that does not exist counts as empty: **Test** then says
that it found no objects.

## GitHub

Repositories on GitHub, each with every branch, tag and pull request, and
their wikis: every repository of an organization that is not archived, or
the repositories you name. git lists each repository's refs; each run clones only the
repositories whose refs changed, and saves each as one
[git bundle](https://git-scm.com/docs/git-bundle) that `git clone` restores
([below](#how-large-sources-fit)):

| File                         | Content                                                   |
| ---------------------------- | --------------------------------------------------------- |
| `<owner>/<name>.bundle`      | The repository: every branch, tag and pull request's refs |
| `<owner>/<name>.wiki.bundle` | Its wiki, when it has pages                               |

A repository holds the code and its history, nothing else: issues, pull
request reviews and comments, releases and their files, and the settings
are not backed up. Files in Git LFS are not either: the bundle holds their
pointers only.

1. **A read-only token:** in GitHub under Settings → Developer settings →
   Personal access tokens, create a fine-grained token for the
   repositories' owner (an organization may have to approve it), with
   access to all its repositories (for an organization's repositories) or
   only these repositories, and the repository permissions
   **Contents: Read-only** and **Metadata: Read-only**. A fine-grained
   token belongs to one owner: for repositories of several owners, add a
   source per owner. A classic token with the `repo` scope works for all
   of them, but it may also write. Tokens expire: enter a new one in the
   source before the old one does.
2. In Backup, add a source of the kind **GitHub**, choose what to back up,
   and enter the token. The token is stored encrypted and never shown
   again.
   - **All active repositories of an organization:** the organization's
     name as in its address (`acme` for `https://github.com/acme`). Each
     run and **Test** ask GitHub's API for the organization's repositories,
     so a new one is backed up from the next run on. Archived repositories
     are left out: a repository that is archived later leaves the next
     snapshot, and older snapshots keep it until the retention forgets
     them. Backup follows renames within the organization and logs the
     old and new names. It keeps the old repository and wiki bundles until
     a snapshot contains their replacements, checking each separately.
     If a repository moves outside the organization, disappears or becomes
     inaccessible, Backup keeps its last copy and issues a warning.
     **Test** lists these cases separately from renames.
     A new fine-grained token that waits for the
     organization's approval sees only public repositories. When the
     organization has no active repository, or GitHub does not list it,
     the run fails and saves nothing.
   - **Selected repositories:** one per line as `owner/name` (at most 200;
     a pasted address such as `https://github.com/acme/website` works too).
3. **Test** checks every repository and its wiki, and shows the size
   GitHub reports and how many archived repositories it leaves out.

A repository counts as changed when one of its refs does: a push, a new
branch or tag, new commits in a pull request. GitHub's merge refs of pull
requests (`refs/pull/<n>/merge`), which GitHub computes again now and then,
do not count and are not backed up. A changed repository is cloned whole (a
mirror clone under `/data/outline/<source id>/git`, removed after the run)
and bundled into the copy. The bundles of a part stay on the data volume
until its snapshot is saved, so a run needs free room for one part's
bundles plus the clone being built: at least about twice the largest
repository. A repository whose size GitHub does not say, and a wiki, is
downloaded in a part of its own ([below](#how-large-sources-fit)).

A repository that cannot be listed (deleted, renamed, or out of the
token's reach) is named in the run's log, the run ends with a warning, and
the snapshot keeps its last bundle. When none can be listed (a wrong or
expired token), the run fails and saves nothing. A repository without
commits has nothing to back up: its runs end with a warning until it has
one. A wiki without pages counts as no wiki, and so does a wiki the token
cannot read: GitHub answers both alike. A wiki that the last snapshot holds
and that answers so now (deleted, or out of the token's reach) is kept: the
run ends with a warning, and the snapshot keeps its last bundle. Whether a
fine-grained token reads the wiki of a private repository is not verified;
**Test** shows how many wikis it found.

## HubSpot

The CRM of a HubSpot account: contacts, companies, deals and tickets, and
the activities on their timelines (calls, emails, meetings, notes and
tasks), each with every property (also the sensitive ones the key may
read); the associations between them, with their labels; the owners, the
pipelines of deals and tickets, and each object's property definitions.
You can include segments (formerly lists) with their filters and current
members, marketing events with their participants and attendance states,
or both. These options are off for new sources.

The snapshot contains the files for the data you select.

| File                                                            | Content                                                                                                                                                     |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<object>/records-<ID>.ndjson`                                  | The records from that ID on, sorted by ID, at most 5,000 per file; one JSON object per line: `id`, `createdAt`, `updatedAt` and the properties with a value |
| `associations/<from>-<to>/from-<ID>.ndjson`                     | For each record, the records associated with it, with each association's type and label                                                                     |
| `associations/<from>-<to>/labels.json`                          | The pair's association types and labels, in both directions                                                                                                 |
| `properties/<object>.json`                                      | The object's property definitions: names, labels, types, options                                                                                            |
| `owners.json`, `pipelines/deals.json`, `pipelines/tickets.json` | The owners (also deactivated ones); the pipelines with their stages                                                                                         |
| `segments/<list ID>/definition.json`                            | The segment's name, object type, processing type, filters and other settings                                                                                |
| `segments/<list ID>/members-<first record ID>.ndjson`           | Member record IDs and when they joined                                                                                                                      |
| `marketing-events/<event ID>/event.json`                        | Event details, including custom properties                                                                                                                  |
| `marketing-events/<event ID>/participants-<first row>.ndjson`   | Participation records with contact IDs, attendance states and times                                                                                         |
| `export.json`                                                   | When, which account, how many records                                                                                                                       |

1. In HubSpot, as a super admin (or a user with the Developer tools
   access permission), create a service key (**Development** → **Keys** →
   **Service keys** → **Create service key**). Grant the read scopes
   for the CRM data you need.
   - `crm.objects.contacts.read`, `crm.objects.companies.read`,
     `crm.objects.deals.read` and `crm.objects.tickets.read`: the records;
   - `crm.schemas.contacts.read`, `crm.schemas.companies.read`,
     `crm.schemas.deals.read`: the property definitions;
   - `crm.objects.owners.read`: the owners;
   - `sales-email-read`: the content of emails;
   - for the values of sensitive properties (Sensitive Data, on
     _Enterprise_ accounts), also `crm.objects.<object>.sensitive.read`
     and `crm.objects.<object>.highly_sensitive.read` for `contacts`,
     `companies`, `deals` and `tickets`.

   Grant either of the following permissions only if you enable the
   corresponding option in Backup.

   - **Segments and memberships** requires `crm.segments.read`. Existing
     keys with `crm.lists.read` also work.
   - **Marketing events and participants** requires
     `crm.objects.marketing_events.read`.

   Calls, meetings, notes and tasks are read with the contacts scope.
   Whether an account asks for more is not verified: when HubSpot refuses
   an object, the run's log names the scope it asks for.

2. Copy the key (on its page: **Show**, then **Copy**).
3. In Backup, add a source of the kind **HubSpot** with the key as the
   access token. It is stored encrypted and never shown again. Turn on
   the optional categories you want to back up.
4. **Test** reads the account's ID and one contact. Use **Back up now**
   to check the other permissions in the run log.

HubSpot no longer lets accounts create legacy private apps (since
October 26, 2026); the token of an existing one works too. Backup sends
either as a bearer token, as HubSpot asks. When the key is rotated in
HubSpot, save the new one in Backup before the old one expires.

Existing CRM backups need no new permissions. On the first run after
upgrading, **Keep previous coverage** continues each category that the
last snapshot counted (even if empty) or that still has files in the local
manifest. You can also choose **Include** or **Exclude** before that run.
Turning a category off stops its API requests and leaves it out of new
snapshots. Earlier snapshots remain available under your retention policy.

Each run reads the selected data: the IDs of every record (HubSpot's list,
not its search, which stops at 10,000 results), then the records in
batches of 100 with every property, then their associations in batches of
1,000 (HubSpot's limit), and each pair's association types. That is about
two requests per 100 records, plus the associations. Each segment adds a
definition request and one request per page of up to 250 members. Each
event adds one request per page of up to 100 participants. Backup sends at most
about 9 requests a second, below the smallest limit of a service key (100
per 10 seconds); when HubSpot answers that there are too many, every
request waits as HubSpot asks.

The records are written, sorted by ID, into files of at most 5,000 records
beside the copy (`/data/outline/<source id>/spool`); only files that
changed go into the snapshot ([below](#how-large-sources-fit)), and the
run removes the rest when it ends. The data volume needs room for one
whole export during a run. A file ends after a record whose ID says so
(its hash), not after a fixed count: a record added or deleted changes
one file, not every file after it. Any change of a record, also of a
property HubSpot calculates, changes its file.

When HubSpot refuses an object (a scope is missing), the run's log names
the scope, the run ends with a warning, and the snapshot keeps that
object's earlier files. The same holds when an answer is incomplete: a
batch that leaves out a record without saying it was deleted, or an
answer with an error other than "not found", keeps the earlier files of
that object or association pair. If a membership or participation page
fails, the snapshot keeps the whole previous folder for that segment or
event. A failed search for segments or listing of events keeps the
corresponding top-level folder. When the key may not read a tier of
sensitive properties, the run ends with a warning naming the scope, and
the records are saved without those values. A refused token, or
HubSpot's daily limit, fails the run, which then saves nothing. Not
backed up: deleted records (in HubSpot's recycle bin), custom objects, the
history of property values, files and attachments, marketing emails,
workflows and direct links between events and segments.
[HubSpot requires write access](https://developers.hubspot.com/docs/api-reference/legacy/marketing/marketing-events/list-associations/get-events-marketingEventId)
to read those links.

**Privacy:** the CRM holds personal data under the GDPR, as Personio does
([above](#personio)): only admins see the backups, every download is in
the audit log, and the retention decides how long deleted contacts stay in
the backups.

## MailerLite

Use the current MailerLite API. MailerLite Classic uses a separate API.

1. In MailerLite, open **Integrations → MailerLite API → Generate new
   token**. Name the token and copy it. The [token](https://developers.mailerlite.com/getting-started)
   stops working if the user who created it leaves the account.
2. In Backup, choose **Sources → Add source → MailerLite**, paste the API
   token and save. **Test** shows the subscriber count.

Each run reads all subscribers in the account. It includes active,
unsubscribed, unconfirmed, bounced and junk subscribers. Each snapshot
contains these files.

| File                                               | Content                                                                             |
| -------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `fields.json`                                      | Field names, keys and types                                                         |
| `groups.json` and `segments.json`                  | Groups and segments, including empty ones, as MailerLite lists them                 |
| `subscribers/records-<first ID>.ndjson`            | One subscriber per line, including status, email, field values, dates and group IDs |
| `segments/<segment ID>/<status>-<first ID>.ndjson` | One member per line with subscriber ID and status                                   |

[Segment membership](https://developers.mailerlite.com/api/segments) is
dynamic. The backup captures who matched when each list was read.
MailerLite's list omits the filter rules. Campaigns, forms, automations
and individual activity logs are outside this backup.

Allow room for one full export on the data volume. A failed page stops
the backup before it saves a snapshot. See [Restore](restore.md#mailerlite)
for how to match the files and preserve opt-outs.

## Gmail

For Google Workspace. A service account acts, with domain-wide delegation,
as each of the listed users (up to 100 per source) with read-only access to
their mail, through the Gmail API. Each run saves:

| File                          | Content                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `<address>/messages/<id>.eml` | Each message as Gmail holds it, with its attachments, and the time Gmail received it  |
| `<address>/labels.json`       | The user's labels (Inbox, Sent, Starred, their own labels, …), each with its messages |

Spam and trash are left out. A message never changes, so each run downloads
only the messages that are new since the last snapshot
([below](#how-large-sources-fit)). A message deleted in Gmail is no longer
in the next snapshot; earlier snapshots keep it.

1. **Service account:** in the [Google Cloud console](https://console.cloud.google.com),
   in a project of your organization, enable the Gmail API, create a service
   account, and create a JSON key for it. The service account of a Google
   Drive source can be used, with the Gmail API enabled in its project.
2. **Domain-wide delegation:** in the
   [Google Admin console](https://admin.google.com) under Security → Access
   and data control → API controls → Manage domain-wide delegation, add the
   service account's client ID with the scope
   `https://www.googleapis.com/auth/gmail.readonly`. A client ID that has
   the Drive scope already gets both scopes, separated by a comma.
3. In Backup, add a source of the kind **Gmail**: the users' addresses (one
   per line) and the JSON key.
4. **Test** signs in as each user and counts their messages.

A mailbox that cannot be listed (for example of a user who was deleted,
has no Gmail or is in another domain) is named in the run's log, and the
run ends with a warning; the snapshot keeps that mailbox as it was. When
Google refuses the service account for every user (no delegation, a
missing scope, a deleted key), the run fails and saves nothing. Messages
that cannot be downloaded are listed in the run's log, and the run ends
with a warning.

Gmail limits how fast each user's mail can be read
([quota](https://developers.google.com/workspace/gmail/api/guides/quotas):
6,000 units a minute per user, 60 per message downloaded). Backup
downloads the mailboxes of a source at the same time, each at most 90
messages a minute, about 5,400 an hour: the largest mailbox sets how long a
first backup takes, about 19 hours for 100,000 messages. That holds while
the 8 downloads Backup runs at a time keep every mailbox at its pace; with
many mailboxes or slow answers, those 8 set the time for the whole source
(at about a second per message, 8 at a time, about 28,800 messages an
hour). Later runs download only new messages. The worker runs one backup
at a time, so other sources wait during a long first backup; a run you
cancel (**Cancel run**) goes on from its last part next time.

**Privacy:** mail is personal data, also of the people who wrote it. Tell
the users whose mail is backed up, and choose the retention with that in
mind. Only admins can see or download snapshots, and every download is in
the audit log.

## Notion

The pages and databases of Notion teamspaces, with the files Notion hosts,
through an internal integration that may only read content. Notion's API
has no choice of teamspaces: an integration sees exactly the pages it is
connected to, with their subpages and databases. To back up a teamspace,
connect the integration to each of its top-level pages. Each run saves:

| File                                 | Content                                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.json`                         | Every page and database: title, parent and address                                                                                                           |
| `pages/<page id>/page.json`          | The page with every property, and its blocks as Notion's API sends them (each block's own blocks in its `children`)                                          |
| `pages/<page id>/files/`             | The files Notion hosts: of file, image, video, audio and PDF blocks and callout icons (`<block id>-<name>`), the page's cover and icon, and files properties |
| `data-sources/<id>/data-source.json` | A database's columns; its rows are pages                                                                                                                     |

1. **The integration:** in Notion, as a workspace owner, under
   Settings → Connections → Develop or manage integrations, create an
   internal integration for the workspace. Under Capabilities, tick only
   **Read content** (no inserting, updating, comments or user information).
   Copy its secret (`ntn_…`).
2. **What it sees:** in each teamspace to back up, open each top-level
   page, then **•••** → **Connections** → the integration. Its subpages and
   databases follow. A new top-level page needs the same step.
3. In Backup, add a source of the kind **Notion** with the secret.
4. **Test** shows the integration's name and whether it sees pages.

Backup speaks Notion's API version `2026-12-01`. Search lists the pages and
databases the integration sees, but not always all of them: Backup also
lists the rows of each database and the subpages and databases in each
page. A page whose edit time is that of the last
snapshot is not read again, and its files are not downloaded again
([below](#how-large-sources-fit)); a changed page is read with all its
blocks. Notion rounds edit times to the minute, so a page edited in the
last three minutes is read again by the next run. Notion's file addresses
expire after an hour: each file gets a fresh one when it is downloaded.
Files that are only linked (external) are not downloaded; `page.json` keeps
their address. Notion allows about three requests per second: a first
backup reads every page, about one page per second.

If Notion returns 404 when Backup reads the contents of a synced block
copy, Backup tries the original block and keeps the copy's reference in
`page.json`.

When Notion refuses the secret or its search fails, the run fails and saves
nothing. It also fails when the integration no longer sees any page although
the last snapshot holds some. A page that cannot be read completely (any of its blocks) is listed
in the run's log, the run ends with a warning, and the snapshot holds the
page's earlier version, if there is one; the next run tries again. So does a
database whose rows cannot all be listed: Notion lists at most 10,000 rows
of a database, and rows past them that no earlier snapshot holds are
missing. Search can lag behind: a page of the last snapshot that
search leaves out is asked for by its ID. Deleted pages, pages in the trash
and pages no longer shared with the integration leave the next snapshot;
earlier snapshots keep them.

Not in the backup: comments, page history, and anything the integration is
not connected to. Blocks Notion's API cannot read show up as `unsupported`.
Relations, people and mentions, which Notion's answer for a page cuts off
at 25 per property, are read in full; so are the rollups of a page whose
relations it cut off. Notion cannot compute the rollups "Show unique
values", "Count unique values" and "Median" that way: they keep the value
of Notion's answer for the page, which counts at most 25 related pages. The
relation itself is saved in full.

Under **Skip files**, a Notion source can leave out uploaded files by type,
such as videos ([below](#skip-files)). Pages and databases are always
backed up; `page.json` keeps a skipped file's name. Notion does not say a
file's size before it is downloaded, so there is no size limit here.

## Tally Forms

Every run finds all forms the key can access across workspaces, including
drafts and newly created forms. It saves the form structure and settings,
questions, completed submissions, uploaded files and signatures. Partial
submissions and their files are excluded.

1. In Tally, open [Settings → API keys](https://tally.so/settings/api-keys)
   and create a key. [Tally keys](https://developers.tally.so/api-reference/api-keys)
   inherit the user's permissions, including permission to make changes.
   Use an account with access only to the workspaces you want to back up.
   Backup only reads from Tally.
2. In Backup, choose **Sources → Add source → Tally Forms**, name the
   source, set its schedule and retention, and paste the key.
3. **Test** counts accessible forms. Check that count, then choose
   **Back up now**.

Each form has a folder named `forms/<form ID>/`. It contains `form.json`,
`questions.json` and, for forms with completed submissions, one or more
`submissions-*.ndjson` files. Each line holds one submission. File answers
keep their original names and point to copies under `uploads/`.
[Restore](restore.md#tally-forms) explains how to match answers to questions.

Each run reads all forms and completed submissions again. Submissions that
arrive while Backup reads a form join the next backup. Uploads already
in the last snapshot are reused. If Tally lists no forms or Backup cannot
read a form or its submissions completely, the run fails without saving a
snapshot. A failed file download gives a warning. A deleted form or one
the key can no longer see drops out of new snapshots and stays in older
ones until retention removes them.

## Skip files

Google Drive, S3 bucket and Notion sources back up every file unless their
settings skip some, under **Skip files** when adding or editing the source:

- **Skip video files:** MP4, MOV, AVI, MKV, WebM, WMV, MPEG, MTS, MXF and
  other video formats, by their ending.
- **Skip these file types:** endings separated by commas, such as
  `psd, iso, zip`.
- **Skip these folders** (Google Drive, S3 bucket): one per line, each with
  everything in it. A name such as `Raw footage` skips every folder with
  that name, wherever it is. To skip only one of them, add the folder above
  it: `Marketing/Raw footage`.
- **Skip files larger than** (Google Drive, S3 bucket): a size in MB or GB.
  Google Docs, Sheets and Slides have no size before their export and are
  never skipped by size.

Upper and lower case don't matter. Skipped files are never downloaded and
are not in new snapshots; the source's page lists the settings, and each
run's log says how many files it skipped and their size. **Test** counts
them apart. Earlier snapshots keep the files they hold until the
retention forgets them, so the space in the bucket frees up only then (and
not before the bucket's object lock ends, if it has one).

A skipped file is not backed up at all: an `.mp4` may be the only
recording of an event. Prefer skipping a folder of raw material over a
file type, and check the run's log after changing the settings.

## How large sources fit

Google Drive, S3 buckets, Personio, GitHub, HubSpot, MailerLite, Gmail, Notion and Tally Forms can hold far more than
Backup server has room for. Their local copy (`/data/staging/<source id>`) is an
outline: every file of the last snapshot is there with its size and time,
but empty (a sparse file that takes no room). Each run:

1. lists the source and compares it with the files of the last snapshot;
2. downloads only what is new or changed;
3. saves the snapshot: restic takes every unchanged file from the last
   snapshot, without reading it, and reads the downloaded ones;
4. empties the downloaded files again.

So the data volume needs room for one run's downloads, not for the source.
HubSpot and MailerLite also need space for one complete export while
the run is in progress. For GitHub, Backup downloads the whole bundle
when a repository changes.
When they do not fit in half of the free space (a first backup, for
example), the run downloads them in parts and saves a snapshot after each
(tag `partial:<source id>`, not shown as the source's); once the last part
is saved, the run forgets them. A run that stops in between goes on from
the last part next time.

restic reports every file it reads. A snapshot becomes the source's only
after that check. Should restic read a file the copy holds without
content, the run discards that snapshot and fails, and the next run
downloads everything again: a snapshot never holds an empty file in place
of a real one. The same happens when the last snapshot is gone from the
repository or the target changed.

Downloads are not encrypted on Backup server while a run saves them; the
snapshots in the bucket are.

## From the command line

`cli settings apply sources` adds a source with the body the **Add source**
page sends; with `--id <id>` it changes that source
([Deployment](deployment.md#settings-from-the-command-line)). Every kind has
a `name`, a `schedule` and a `retention`:

- `schedule`: `{"type": "daily", "time": "02:00"}`,
  `{"type": "weekly", "day": 0, "time": "03:00"}` (0 is Sunday), or
  `{"type": "hourly", "every": 6, "minute": 0}` (every 1, 2, 3, 4, 6, 8 or
  12 hours). Server time, `TZ`.
- `retention`: `{"daily": 14, "weekly": 8, "monthly": 12, "yearly": 0}`.
  `"last": 5` also keeps the last 5 snapshots, `"hourly": 24` the newest of
  each of the last 24 hours; both are 0 when left out.
- `"enabled": false` pauses the source.

A **Meldgrove app**. stdout holds only `BACKUP_URL` and `BACKUP_TOKEN` for
the app's `.env` (run it with `docker compose exec -T web cli …` and redirect
it into a new file with `umask 077` and `set -C`);
`cli tokens create agent --source <id>` issues a new token later.

```json
{
  "kind": "app",
  "name": "Handbook",
  "schedule": { "type": "daily", "time": "02:00" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 }
}
```

**Google Drive**: a shared drive (`"scope": {"type": "folders", "folders":
[{"id": "<folder id>", "label": "Finance"}]}` for folders,
`"scope": {"type": "all_shared_drives"}` for all shared drives), and the service
account's JSON key as a string. With `jq`:
`jq -n --rawfile key service-account.json '{…, secrets: {serviceAccountKey: $key}}'`.

```json
{
  "kind": "google_drive",
  "name": "Shared drive",
  "schedule": { "type": "daily", "time": "01:00" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "config": {
    "subject": "backup@example.org",
    "scope": { "type": "shared_drive", "driveId": "<shared drive id>" }
  },
  "secrets": { "serviceAccountKey": "<the JSON key, as a string>" }
}
```

**Personio** (`baseUrl` only when Personio names another one):

```json
{
  "kind": "personio",
  "name": "Personio",
  "schedule": { "type": "daily", "time": "01:30" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "config": { "clientId": "<client ID>", "documents": true },
  "secrets": { "clientSecret": "<client secret>" }
}
```

**S3 bucket** (`prefix`: a folder in the bucket, or `""` for all of it):

```json
{
  "kind": "s3_bucket",
  "name": "Library files",
  "schedule": { "type": "daily", "time": "03:00" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "config": {
    "endpoint": "https://fsn1.your-objectstorage.com",
    "region": "fsn1",
    "bucket": "acme-library",
    "prefix": "",
    "accessKeyId": "<access key>",
    "skip": {
      "videos": true,
      "fileTypes": ["psd", "iso"],
      "folders": ["Raw footage", "Marketing/Archive"],
      "largerThan": 5368709120
    }
  },
  "secrets": { "secretAccessKey": "<secret key>" }
}
```

`skip` ([Skip files](#skip-files)) works the same for Google Drive; each
field is optional, and `largerThan` is in bytes (5 GB above:
5 × 1024³). A change with `--id` replaces the settings: a body without
`skip` skips nothing.

**GitHub** (`organization`: every repository of the organization that is not
archived; or `repositories`: `owner/name`, at most 200, without
`organization`):

```json
{
  "kind": "github",
  "name": "Code",
  "schedule": { "type": "daily", "time": "04:00" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "config": { "organization": "acme" },
  "secrets": { "token": "<token>" }
}
```

With `"config": { "repositories": ["acme/website", "acme/handbook"] }`
instead, it backs up these repositories only.

**HubSpot** takes the service key as `accessToken`. To include optional
data, set `segments` or `marketingEvents` to `true` in `config`. If you omit
an option, it defaults to off for a new source and stays unchanged on edits.

```json
{
  "kind": "hubspot",
  "name": "CRM",
  "config": { "segments": false, "marketingEvents": false },
  "schedule": { "type": "daily", "time": "00:30" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "secrets": { "accessToken": "<access token>" }
}
```

**MailerLite** takes the API token as `accessToken`.

```json
{
  "kind": "mailerlite",
  "name": "Newsletter",
  "schedule": { "type": "daily", "time": "00:30" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "secrets": { "accessToken": "<API token>" }
}
```

**Gmail**: the users' addresses, and the service account's JSON key as a
string (as for Google Drive).

```json
{
  "kind": "gmail",
  "name": "Mail",
  "schedule": { "type": "daily", "time": "00:30" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "config": { "users": ["ada@example.org", "grace@example.org"] },
  "secrets": { "serviceAccountKey": "<the JSON key, as a string>" }
}
```

**Notion** (the integration sees what it is connected to; `config` only to
skip files by type):

```json
{
  "kind": "notion",
  "name": "Notion",
  "schedule": { "type": "daily", "time": "00:30" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "config": { "skip": { "videos": true, "fileTypes": ["zip"] } },
  "secrets": { "token": "<the internal integration's secret>" }
}
```

**Tally Forms** (all workspaces the API key can access):

```json
{
  "kind": "tally",
  "name": "Surveys",
  "schedule": { "type": "daily", "time": "03:30" },
  "retention": { "daily": 14, "weekly": 8, "monthly": 12, "yearly": 0 },
  "secrets": { "apiKey": "<Tally API key>" }
}
```

Then `cli settings test sources --id <id>` checks the source, and
`cli sources run <id>` starts its first backup.
`cli settings remove sources --id <id>` deletes it; its snapshots stay in
the repository unless `--snapshots forget` is given.

## This app

The app backs up its own database every day during the upkeep (tag
`source:self`), so the sources, schedules and run history can be restored
too. Its secrets are encrypted with `ENCRYPTION_KEY`: keep a copy of `.env`
with the recovery kit.
