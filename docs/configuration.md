# Configuration

Environment variables of Meldgrove Backup, set in `.env` next to
`compose.yaml` (or in Coolify's environment variables). Blank values count
as unset. Everything else (the target, sources, schedules, retention,
alerts) is set up in the app: on its pages, or on the server with
`cli settings` ([Deployment](deployment.md#settings-from-the-command-line)).

## Required

| Variable                                              | Meaning                                                                                                                                                                                                                                                   |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_VERSION`                                      | Compose only: the release to run, e.g. `0.3.0`, or a series such as `0.3`.                                                                                                                                                                                |
| `APP_URL`                                             | The public URL, e.g. `https://backup.example.org`. Agents use it too.                                                                                                                                                                                     |
| `DATABASE_URL`                                        | PostgreSQL, e.g. `postgres://backup:…@postgres:5432/backup`.                                                                                                                                                                                              |
| `AUTH_SECRET`                                         | Signs sessions. At least 32 characters: `openssl rand -base64 32`.                                                                                                                                                                                        |
| `ENCRYPTION_KEY`                                      | Encrypts stored secrets (the bucket's keys, the repository password, service account keys, client secrets, the SMTP password, the heartbeat URL). 32 bytes, base64: `openssl rand -base64 32`. [Changing it](#changing-encryption_key) takes a few steps. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | The OpenID Connect provider; redirect URL `<APP_URL>/api/auth/callback/oidc`.                                                                                                                                                                             |

With bundled PostgreSQL, `POSTGRES_USER` and `POSTGRES_DB` both default
to `backup`. For an existing volume, keep the original role, database and
`DATABASE_URL`. See [the rename instructions](deployment.md#moving-from-meldgrove-backups).

### Changing ENCRYPTION_KEY

`ENCRYPTION_KEY` takes several keys, separated by commas. The first one
encrypts, all of them decrypt.

1. Create a key: `openssl rand -base64 32`.
2. Set `ENCRYPTION_KEY=<new>,<old>` in `.env` and run `docker compose up -d`.
   `docker compose restart` would keep the old value.
3. Run `docker compose run --rm -T migrate cli rotate-secrets`. It encrypts
   every stored credential again. Repeat it until it reports
   `Encrypted again: 0` and nothing else to do.
4. Set `ENCRYPTION_KEY=<new>` and run `docker compose up -d` again. Keep the old
   key for as long as you keep backups made with it.
5. Replace the copy of `.env` that you keep with the recovery kit.

The command names what cannot be read: enter that secret again. Until
then, keep the old key.

A value in `sessions` belongs to one sign-in and cannot be entered again: it
goes away when that person signs out or the session ends.

Stored credentials name the format they were encrypted in
(`apps/server/src/core/envelope.ts`). When a release changes the algorithm,
its notes say so; the same command then moves the stored credentials to it.

This key does not encrypt the backups themselves: that is the repository
password.

## Sign-in and admins

Opening a protected page without a local session checks the shared
login once. With an active login and access to Backup, the requested
page opens directly. Otherwise sign in or check the error shown.
The app switcher, bookmarks and direct links work the same way.

For Keycloak or another external provider, register `<APP_URL>/` as
the exact post-logout redirect URI, including the final slash. **Sign
out** ends the app session and sends this browser to the provider's
end-session endpoint on the issuer origin. If the app cannot start
shared sign-out, including for sessions created before the upgrade,
sign out at the provider too. Other apps can keep their own sessions
until notified or until those sessions expire.

Admins can monitor, run and cancel backups, browse snapshots and download
backed-up files. Superadmins also manage sources, agents, the target,
recovery kit, notifications, Hub connections and software updates. Only
superadmins see the audit log.

Sign-in stays locked until a server operator assigns at least one
administrator. Existing admins keep ordinary access after upgrade.
An address in `ADMIN_EMAILS` no longer grants access. Remove that variable
and the obsolete `OIDC_PKCE` and `OIDC_REQUIRE_EMAIL_VERIFIED` switches.
Use HTTPS in production and a provider with discovery, PKCE and signed ID
tokens. Register the callback above.

| Variable             | Default                | Meaning                                                                                  |
| -------------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| `IAM_NATIVE`         | `0`                    | Use `1` for IAM passkeys on a new installation. Leave existing installations on `0`.     |
| `IAM_BUNDLED`        | `0`                    | Use `1` with `IAM_NATIVE=1` for the IAM bundle with ZITADEL on a new installation.       |
| `IAM_ORIGIN`         |                        | The separate HTTPS origin for IAM status checks when ZITADEL is the issuer.              |
| `IAM_ZITADEL_TOKEN`  |                        | Dedicated IAM status token for Backup. Keep separate from the OIDC client secret.        |
| `ADMIN_GROUPS`       |                        | Comma-separated exact names, e.g. `/backup-admins`. For ordinary admins in group mode.   |
| `SUPERADMIN_GROUPS`  |                        | Dedicated groups, e.g. `/backup-superadmins`. A mapped member qualifies as a superadmin. |
| `OIDC_GROUPS_CLAIM`  | `groups`               | Array of group names. A dotted name reads a nested claim.                                |
| `OIDC_PROVIDER_NAME` | `single sign-on`       | Shown on the sign-in button.                                                             |
| `OIDC_SCOPES`        | `openid email profile` | Keep `openid`. Include the provider's group scope if necessary.                          |
| `SESSION_HOURS`      | `12`                   | Upper limit on browser sessions. The shorter identity limits below also apply.           |
| `APP_NAME`           | `Backup`               | Name in the browser and on the sign-in page.                                             |

### IAM passkeys on a new installation

Choose one provider for the installation. Keep direct external OpenID
Connect with `IAM_NATIVE=0`, or use IAM passkeys as follows. Changing
an existing installation to or from IAM passkeys is unsupported.

1. Have an IAM superadmin register Backup as a Meldgrove client on the
   login service. Use authorization code flow with S256 PKCE, client
   authentication by `client_secret_post` and signed RS256 ID tokens.
   Approve `openid profile email groups`. Register these exact URLs.

   - Sign-in callback `<APP_URL>/api/auth/callback/oidc`
   - Back-channel logout `<APP_URL>/api/auth/backchannel-logout`
   - Return after logout `<APP_URL>/sign-in`

2. Set `IAM_NATIVE=1`, `OIDC_PROVIDER_NAME=IAM`, `OIDC_ISSUER` to the stable
   login origin such as `https://login.example.org`, and the issued
   `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. Use HTTPS origins without a
   path or trailing slash for the issuer and `APP_URL`. Clear
   `ADMIN_GROUPS` and `SUPERADMIN_GROUPS`. Keep `OIDC_GROUPS_CLAIM=groups`.
   Backup requests the four scopes above automatically.
3. Enable protected recovery in IAM for each assigned person. Backup
   admits only administrators. Groups alone never grant a role. Review
   the exact IAM subject and an explicit `admin` or `superadmin` role for
   each person. Use the review commands below with a mapping like this.

   ```json
   {
     "policy": {
       "issuer": "https://login.example.org",
       "clientId": "backup",
       "mode": "native",
       "maxAgeSeconds": 900
     },
     "admins": [{ "email": "admin@example.org", "subject": "verified-iam-subject", "role": "superadmin" }]
   }
   ```

Sessions last up to 12 hours from passkey verification. Lower
`SESSION_HOURS` to shorten that limit. Changes, recovery kit and snapshot downloads
require verification within five minutes. After verification, repeat the
action. Sign out ends the shared IAM login on this browser.

Backup silently rechecks IAM access during use. Set `maxAgeSeconds` from
60 to 900. If IAM is unavailable, existing browser and switcher access
stop at this limit after the last successful check. New sign-ins need IAM.
A change to IAM groups or access revision ends the previous access.
Backup agents and scheduled jobs use separate credentials and keep running.

### Bundled ZITADEL on a new installation

Use an empty database. Register a confidential Backup client with
ZITADEL in the IAM bundle. Use the same three URLs, S256 PKCE,
`client_secret_post` and RS256 as above. Backup requests
`openid profile email`. Keep the back-channel URL reachable from ZITADEL.

Set these values in Compose or Coolify before reviewing administrators.
Use three different HTTPS domain names without a path, trailing slash or
port. Supply the same client ID to IAM and Backup. Store the ZITADEL
client secret and the dedicated IAM token in the deployment's private
settings. The token must be 64 random lowercase hex characters unique to
Backup.

```dotenv
APP_URL=https://backup.example.org
IAM_NATIVE=1
IAM_BUNDLED=1
IAM_ORIGIN=https://iam.example.org
IAM_ZITADEL_TOKEN=REPLACE
OIDC_ISSUER=https://login.example.org
OIDC_CLIENT_ID=REPLACE
OIDC_CLIENT_SECRET=REPLACE
OIDC_PROVIDER_NAME=IAM
ADMIN_GROUPS=
SUPERADMIN_GROUPS=
```

Review and apply the native policy above **before configuring the backup
target, notifications or sources**. Replace the client ID and use the
verified numeric ZITADEL subject for each administrator. IAM must approve
the person for Backup and confirm protected recovery. During sign-in and
browser checks, IAM also confirms the current passkey session. Backup
calls `POST /api/v1/bundled/status` on IAM. The same session limits apply.

The review records the origins and client ID. Changing them or switching
to another sign-in mode locks administrator access. The credentials can
rotate without changing the mapping. For direct sign-in or the native
IAM issuer, leave `IAM_BUNDLED` off and the IAM origin and token empty.

### Isolated ZITADEL pilot

Only the disposable local pilot uses these settings. Start with an empty
database, `IAM_NATIVE=1`, `IAM_BUNDLED=0` and the reviewed administrator
mapping above. Set
`APP_URL=https://backup.localhost`, `OIDC_ISSUER=https://login.localhost`
and `IAM_ORIGIN=https://iam.localhost` with the same HTTPS port on all three.
Give Backup its own read-only `IAM_ZITADEL_TOKEN` of 64 lowercase hex
characters, independent of the OIDC client secret. The staff review pins
the pilot origin. Switching an existing installation is blocked.

Backup requests `openid profile email` from ZITADEL. At sign-in and on
rechecks, IAM's `/pilot/status` must confirm the issuer, client, subject
and protected recovery. Only IAM supplies the access revision and groups.
The session limits and local administrator review above still apply.

### Review and assign administrators

1. Run `docker compose exec -T web cli staff status` in a private terminal.
   It shows app user IDs and contact addresses. Verify each person's
   issuer and subject (`sub`) for this client with the provider administrator.
   Addresses are review hints only. Save a private copy of the mapping.
2. Write `staff.json` with the exact configured issuer and client ID. Use
   the mapping above for IAM passkeys. The example below covers direct
   external OpenID Connect. For a
   **new** administrator supply a contact email as in the example. For an
   **existing** account replace that entry with
   `{"userId":"APP-USER-UUID","subject":"PROVIDER-SUBJECT"}`. Keep the app
   ID to preserve ownership and audit history.

   ```json
   {
     "policy": {
       "issuer": "https://sso.example.org/realms/staff",
       "clientId": "backup",
       "mode": "groups",
       "source": "id_token",
       "maxAgeSeconds": 600
     },
     "admins": [{ "email": "admin@example.org", "subject": "verified-provider-subject" }],
     "unassigned": []
   }
   ```

   Group mode requires **both** assignment and membership in an allowed
   group. Configure at least one of `ADMIN_GROUPS` or `SUPERADMIN_GROUPS`.
   Use separate groups. Keep superadmin groups outside IAM provisioning,
   including team and profile grants. A member of both receives superadmin
   access. Choose exactly one source, `id_token` or `userinfo`. A missing
   claim, mismatched subject or unavailable group service denies sign-in.
   For a provider without usable groups choose `"mode":"local"` and omit
   `source`. Add `"role":"superadmin"` to each elevated entry in `admins`.
   An omitted role or `"role":"admin"` grants ordinary access. Keep the
   explicit role on every review. In group mode omit `role` entirely.
   Both modes always require OIDC.

3. Include every assigned or active administrator in `admins` or put their
   app user ID in `unassigned` to revoke access. Once set up, an empty
   `admins` list can revoke the final administrator. A previously unassigned
   account requires a separate review with `"enable":true` on its entry
   under the same issuer. Never reassign an old subject to another user.
4. Dry-run the mapping, compare the proposed IDs and removals against the
   file, then substitute the returned `review` hash for `HASH`. A stale
   review fails. Apply ends all browser sessions and pending sign-ins.
   Agent credentials and scheduled backups stay in place.

   ```sh
   docker compose exec -T web cli staff plan < staff.json
   docker compose exec -T web cli staff apply --review HASH < staff.json
   docker compose exec -T web cli staff status
   ```

5. Check an assigned account and an unassigned account. In group mode an
   assigned account becomes active when membership is verified. A failed
   group check ends that user's sessions. For direct external OpenID Connect,
   set `maxAgeSeconds` from 60 to 3600. Sessions expire no later than that many seconds after the ID token
   was issued, or at token expiry if earlier. Sessions cannot refresh in
   place. During an outage existing sessions last at most this long.
   For immediate removal apply an updated mapping.

### Designate or recover a superadmin

With server access, verify the subject and review the full roster as above.
Use the existing app user ID. In local or native mode set the entry's role to
`superadmin`. In group mode configure the dedicated group, restart the web
service and add the person at the provider. Run plan and apply, then sign
in and check access to the audit log. This also works when no superadmin
can sign in. A rollback cannot restore a revoked local superadmin grant.

### Change external providers or group rules

Keep the previous configuration and mapping. For an initial upgrade take
a database backup first. Prefer migrating existing users on the original
provider before changing provider. For a simultaneous upgrade and provider
change, verify and supply the old issuer in the top-level `legacyIssuer`
field. Without it, earlier subjects are reserved on the configured issuer.

Configure the new provider or group rules and restart the web service.
Changed settings lock sign-in until the matching mapping is reviewed and
applied. Use existing app IDs and verified new subjects. Test sign-in,
verify the same user IDs and confirm removed accounts stay out.
To roll back, restore the former settings, restart the service and run
`docker compose exec -T web cli staff rollback --revision UUID` with the
**current** revision from `staff status`. Only accounts assigned in both
revisions return. If none remain or there is no previous reviewed revision,
review and apply a corrected mapping instead.

## Backups

| Variable                                                         | Default         | Meaning                                                                                                                                                                          |
| ---------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TZ`                                                             | `UTC`           | The time zone of schedules and the daily upkeep, e.g. `Europe/Berlin`.                                                                                                           |
| `DATA_DIR`                                                       | `/data` (image) | Source outlines (`staging/`, `outline/`), a run's downloads and clones (HubSpot, MailerLite and Tally exports in `outline/<id>/spool`), and restic's cache (`cache/`). A volume. |
| `AGENT_PART_MB`                                                  | `16`            | Size of the parts in which agents send their streams. The reverse proxy must accept request bodies of this size.                                                                 |
| `AGENT_POLL_SECONDS`                                             | `30`            | How often agents ask for work.                                                                                                                                                   |
| `RUN_HISTORY_DAYS`                                               | `180`           | Finished runs older than this are deleted (the newest of each source stays). `0` keeps them all.                                                                                 |
| `AUDIT_LOG_DAYS`                                                 | `730`           | Audit log entries older than this are deleted. `0` keeps them all.                                                                                                               |
| `RESTIC_BINARY`, `RCLONE_BINARY`, `GIT_BINARY`, `PG_DUMP_BINARY` | the image's     | The programs, for development outside the image.                                                                                                                                 |

## Alerts

The email settings and the heartbeat URL are set in the app (**Settings →
Notifications**). Slack needs one value here, so that superadmins only enter a
Slack ID.

| Variable          | Default | Meaning                                                                                                                                                                                                         |
| ----------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SLACK_BOT_TOKEN` |         | The bot token (`xoxb-…`) of a Slack app with the scope `chat:write`: alerts go to the channel or member ID saved under **Settings → Notifications** ([Slack](deployment.md#slack)). No Slack alerts when unset. |

## Processes and server

| Variable                             | Default                         | Meaning                                                                                                                                                                                                                                    |
| ------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `APP_ROLE`                           | `all`                           | Set by the image's command: `all`, `web`, `worker`, `migrate`.                                                                                                                                                                             |
| `PORT`, `HOST`                       | `3000`, `0.0.0.0`               | Where `web` listens in the container.                                                                                                                                                                                                      |
| `BACKUP_PORT`                        | `3000`                          | Compose only: the host port on `127.0.0.1`.                                                                                                                                                                                                |
| `TRUST_PROXY`                        | `true` in Compose               | Reverse proxies in front that set `X-Forwarded-For`: `true` (one), a number, or `false`.                                                                                                                                                   |
| `RUN_MIGRATIONS`                     | `false`                         | Apply migrations at start (single-container setups).                                                                                                                                                                                       |
| `DATABASE_POOL_SIZE`                 | `10`                            | Connections per process.                                                                                                                                                                                                                   |
| `DATABASE_STATEMENT_TIMEOUT_SECONDS` | `60`                            | Longest statement; `0`: no limit.                                                                                                                                                                                                          |
| `LOG_LEVEL`                          | `info`                          | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`.                                                                                                                                                                              |
| `WORKER_HEARTBEAT_FILE`              | `/tmp/worker-heartbeat` (image) | Touched by the worker every few seconds, for health checks.                                                                                                                                                                                |
| `UPDATER_URL`                        | `http://updater:8080`           | The updater's API for the update button; empty switches the button off.                                                                                                                                                                    |
| `UPDATER_TOKEN`                      |                                 | Recommended. The token the app sends to the updater (`openssl rand -hex 32`); `compose.yaml` gives the updater the same, and it then refuses requests without it ([Protect the update service](deployment.md#protect-the-update-service)). |

## Automatic updates (Compose only)

| Variable                                               | Default | Meaning                                                                         |
| ------------------------------------------------------ | ------- | ------------------------------------------------------------------------------- |
| `UPDATE_COOLDOWN`                                      | `3d`    | Stable releases install once out this long.                                     |
| `UPDATE_WINDOW`                                        |         | Automatic installs only between two times, e.g. `05:30-07:00` (time zone `TZ`). |
| `UPDATE_REGISTRY_USERNAME`, `UPDATE_REGISTRY_PASSWORD` |         | Only while the image is private.                                                |
| `UPDATE_DEPLOY_HOOK_URL`, `UPDATE_DEPLOY_HOOK_TOKEN`   |         | Coolify only ([Coolify](coolify.md)).                                           |

## Error reports (Sentry)

| Variable                    | Default                | Meaning                                                          |
| --------------------------- | ---------------------- | ---------------------------------------------------------------- |
| `SENTRY_DSN`                |                        | Error reports to Sentry or a compatible service; off when unset. |
| `SENTRY_ENVIRONMENT`        | `NODE_ENV`             |                                                                  |
| `SENTRY_RELEASE`            | `backup@<APP_VERSION>` |                                                                  |
| `SENTRY_TRACES_SAMPLE_RATE` | `0`                    | Share of requests and page loads traced, 0 to 1.                 |

## Switch between Meldgrove apps

Set `HUB_ORIGIN` to the exact HTTPS origin of Hub, for example
`https://hub.example.invalid`. In Hub set `BACKUP_ORIGIN` to the
HTTPS origin of Backup. Use different origins without paths or trailing
slashes. Restart both apps. Keep request and response bodies out of
logs. Both servers must reach `POST /api/v1/hooks/switcher` on the other.

The same account must be an explicitly assigned superadmin in both apps.
Both clients must receive the same OpenID Connect issuer and subject.
In **Updates**, find **App switcher**, verify the Hub address
and choose **Create connection code**. Within ten minutes, enter the
code in **Hub → Administration → App switcher** for this installation.

The sidebar shows the short app name even in administration. The menu
includes only destinations that confirm current access for that person.
The servers share the issuer and subject for this check. Each destination
still checks sign-in and access. An unavailable app stays hidden.
Switching grants no access to records or AI clients. Personal session
links are no longer used.

Signing out leaves the connection in place. If previously verified
groups expire, Hub can use its existing Keycloak directory to check the
same enabled account against the app's role rules. The app must still
have an active mapping. Backup requires an exact match for a full group
path in the admin or superadmin rules.
Use the `groups` claim with full paths for this check.
The result only controls the shortcut. It never renews access.

A superadmin can disconnect from either app. If a server is offline,
disconnect its remaining entry before reconnecting. For more detail see
[Hub's setup guide](https://github.com/meldgrove/hub/blob/main/docs/app-switching.md).
