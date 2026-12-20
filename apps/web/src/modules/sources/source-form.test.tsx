import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appSource,
  driveSource,
  githubSource,
  gmailSource,
  hubspotSource,
  IDS,
  mailerliteSource,
  notionSource,
  personioSource,
  s3Source,
  tallySource,
  target,
} from "@/test-fixtures";
import { renderPage, requests, stubApi } from "@/test-utils";
import { sourceToInput } from "./form";
import { EditSourcePage, NewSourcePage } from "./source-form-page";

afterEach(() => vi.unstubAllGlobals());

/** The settings of a source that skips no files. */
const NO_SKIP = { videos: false, fileTypes: [], folders: [], largerThan: null };

const TOKEN = "mgb_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
/** A pasted key's private key, cut short. */
const PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n";

describe("source form", () => {
  it("offers the kinds first", async () => {
    stubApi({});
    renderPage(<NewSourcePage />);
    expect(await screen.findByRole("link", { name: /^Tally Forms/ })).toHaveAttribute(
      "href",
      "/sources/new?kind=tally",
    );
    expect(await screen.findByRole("link", { name: /^Google Drive/ })).toHaveAttribute(
      "href",
      "/sources/new?kind=google_drive",
    );
  });

  it("edits optional monitoring and can clear all three settings", async () => {
    const source = appSource({
      monitoring: {
        healthUrl: "https://login.example.org/health",
        preparationBy: "02:25",
        severity: "critical",
      },
    });
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${source.id}`]: { body: source },
      [`PUT /sources/${source.id}`]: { body: appSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={source.id} />);
    const endpoint = await screen.findByLabelText("Public health URL");
    expect(endpoint).toHaveValue(source.monitoring!.healthUrl);
    await user.clear(endpoint);
    fireEvent.change(screen.getByLabelText("Daily preparation deadline"), { target: { value: "" } });
    await user.click(screen.getByRole("switch", { name: "Critical alerts" }));
    await user.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() =>
      expect(requests(fetch, `PUT /sources/${source.id}`)[0]?.body).toMatchObject({ monitoring: null }),
    );
  });

  it("sets the schedule and retention, then shows the agent token once", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: appSource(), token: TOKEN } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="app" />);
    expect(await screen.findByText("Times are in the server's time zone, Europe/Berlin.")).toBeVisible();

    await user.type(screen.getByLabelText("Name"), "Handbook");
    // Daily by default; hourly asks for the step and the minute.
    expect(screen.getByLabelText("Repeat")).toHaveValue("daily");
    expect(screen.getByLabelText("Time")).toHaveValue("02:00");
    await user.selectOptions(screen.getByLabelText("Repeat"), "hourly");
    expect(screen.queryByLabelText("Time")).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Every"), "6");
    await user.clear(screen.getByLabelText("At minute"));
    await user.type(screen.getByLabelText("At minute"), "15");
    // Hourly backups: the default numbers keep one a day, so the form says how to keep more.
    const hourlyNote =
      "Backups run every few hours, but with these numbers the upkeep can remove snapshots taken on the same day. Set Snapshots or Hours to keep more.";
    expect(screen.getByText(hourlyNote)).toBeVisible();
    await user.clear(screen.getByLabelText("Hours"));
    await user.type(screen.getByLabelText("Hours"), "24");
    expect(screen.queryByText(hourlyNote)).not.toBeInTheDocument();
    expect(
      screen.getByText(
        "With these numbers: the newest snapshot of each of the last 24 hours, 14 days, 8 weeks, and 12 months.",
      ),
    ).toBeVisible();
    // Weekly asks for the day and the time.
    await user.selectOptions(screen.getByLabelText("Repeat"), "weekly");
    await user.selectOptions(screen.getByLabelText("Day"), "Monday");
    fireEvent.change(screen.getByLabelText("Time"), { target: { value: "03:30" } });

    await user.clear(screen.getByLabelText("Hours"));
    expect(
      screen.getByText(
        "With these numbers: the newest snapshot of each of the last 14 days, 8 weeks, and 12 months.",
      ),
    ).toBeVisible();
    await user.clear(screen.getByLabelText("Weeks"));
    await user.clear(screen.getByLabelText("Years"));
    await user.type(screen.getByLabelText("Years"), "2");
    await user.clear(screen.getByLabelText("Snapshots"));
    await user.type(screen.getByLabelText("Snapshots"), "5");
    expect(
      screen.getByText(
        "With these numbers: the last 5 snapshots and the newest snapshot of each of the last 14 days, 12 months, and 2 years.",
      ),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    expect(requests(fetch, "POST /sources")[0]!.body).toEqual({
      kind: "app",
      name: "Handbook",
      enabled: true,
      schedule: { type: "weekly", day: 1, time: "03:30" },
      retention: { last: 5, hourly: 0, daily: 14, weekly: 0, monthly: 12, yearly: 2 },
      config: {},
    });

    // The token stays hidden; the copy buttons copy it as it is.
    const dialog = await screen.findByRole("dialog", { name: "Connect the app's backup agent" });
    const token = within(dialog).getByLabelText("Agent token");
    expect(token).toHaveValue(TOKEN);
    expect(token).toHaveAttribute("type", "password");
    const lines = within(dialog).getByLabelText("Lines for the .env file");
    expect(lines).toHaveTextContent(`BACKUP_URL=${window.location.origin} BACKUP_TOKEN=••••••••`);
    expect(lines).not.toHaveTextContent(TOKEN);
    await user.click(within(dialog).getByRole("button", { name: "Copy" }));
    expect(await navigator.clipboard.readText()).toBe(TOKEN);
    await user.click(within(dialog).getByRole("button", { name: "Copy lines" }));
    expect(await navigator.clipboard.readText()).toBe(
      `BACKUP_URL=${window.location.origin}\nBACKUP_TOKEN=${TOKEN}`,
    );
    await user.click(within(dialog).getByRole("button", { name: "Show" }));
    expect(token).toHaveAttribute("type", "text");
    expect(dialog).toHaveTextContent("The app's compose file must contain the backup-agent service");
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.app}`));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("checks fields before sending", async () => {
    const fetch = stubApi({ "GET /target": { body: target() } });
    const user = userEvent.setup();
    renderPage(<NewSourcePage kind="app" />);
    await user.clear(await screen.findByLabelText("Days"));
    await user.clear(screen.getByLabelText("Weeks"));
    await user.clear(screen.getByLabelText("Months"));
    expect(screen.getByText("These numbers keep no snapshot.")).toBeVisible();
    await user.type(screen.getByLabelText("Snapshots"), "1");
    expect(screen.getByText("With these numbers: the newest snapshot.")).toBeVisible();
    await user.clear(screen.getByLabelText("Snapshots"));
    await user.click(screen.getByRole("button", { name: "Add source" }));
    expect(await screen.findByText("Enter a name")).toBeVisible();
    expect(screen.getByLabelText("Name")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Keep at least one snapshot")).toBeVisible();
    expect(screen.getByLabelText("Days")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Check the highlighted fields.")).toBeVisible();
    expect(requests(fetch, "POST /sources")).toHaveLength(0);
  });

  it("asks for the Google Drive settings and shows the server's field errors at the fields", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": {
        status: 400,
        body: {
          error: {
            code: "validation_failed",
            message: "Check the highlighted fields",
            fields: {
              "config.subject": "This user is not in the Workspace",
              "config.scope.folders.1.id": "No folder with this ID",
              "secrets.serviceAccountKey": "Not a service account key",
            },
          },
        },
      },
    });
    const user = userEvent.setup();
    renderPage(<NewSourcePage kind="google_drive" />);
    await user.type(await screen.findByLabelText("Name"), "Team drive");
    await user.type(screen.getByLabelText("Workspace user to act as"), "backup@example.org");

    expect(screen.getByLabelText("Shared drive ID")).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Folders" }));
    expect(screen.queryByLabelText("Shared drive ID")).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Folder ID 1"), "1AbCdEfGhIjKlMn");
    await user.type(screen.getByLabelText("Name of folder 1"), "Finance");
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.type(screen.getByLabelText("Folder ID 2"), "1ZyXwVuTsRqPoNm");
    await user.type(screen.getByLabelText("Name of folder 2"), "Contracts");
    await user.click(screen.getByRole("button", { name: "Add folder" }));
    await user.click(screen.getByRole("button", { name: "Remove folder 3" }));
    expect(screen.queryByLabelText("Folder ID 3")).not.toBeInTheDocument();

    // The key is hidden. Pasted with its line breaks, it loses them, and the client ID for
    // domain-wide delegation shows at once.
    expect(screen.getByText("The client ID shows here once a key is pasted.")).toBeVisible();
    const key = screen.getByLabelText("Service account key (JSON)");
    expect(key).toHaveAttribute("type", "password");
    await user.click(key);
    await user.paste(
      JSON.stringify(
        {
          type: "service_account",
          client_id: "998877665544",
          client_email: "sa@project.iam.gserviceaccount.com",
          private_key: PRIVATE_KEY,
        },
        null,
        2,
      ),
    );
    expect(screen.getByText("998877665544")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show" }));
    expect(key).toHaveAttribute("type", "text");
    expect(screen.getByText("https://www.googleapis.com/auth/drive.readonly")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    const body = requests(fetch, "POST /sources")[0]!.body as Record<string, unknown>;
    expect(body.config).toEqual({
      subject: "backup@example.org",
      scope: {
        type: "folders",
        folders: [
          { id: "1AbCdEfGhIjKlMn", label: "Finance" },
          { id: "1ZyXwVuTsRqPoNm", label: "Contracts" },
        ],
      },
      skip: NO_SKIP,
    });
    const pasted = (body.secrets as { serviceAccountKey: string }).serviceAccountKey;
    expect(pasted).not.toContain("\n");
    expect(JSON.parse(pasted)).toMatchObject({
      client_id: "998877665544",
      private_key: expect.stringContaining("PRIVATE KEY"),
    });

    expect(await screen.findByText("This user is not in the Workspace")).toBeVisible();
    expect(screen.getByLabelText("Workspace user to act as")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Folder ID 2")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("No folder with this ID")).toBeVisible();
    expect(screen.getByText("Not a service account key")).toBeVisible();
    expect(screen.getByText("Check the highlighted fields.")).toBeVisible();
  });

  it("keeps a stored Google key unless a new one is pasted", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.drive}`]: { body: driveSource() },
      [`PUT /sources/${IDS.drive}`]: { body: driveSource() },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<EditSourcePage id={IDS.drive} />);
    expect(
      await screen.findByText(
        "A key is stored (backup@project.iam.gserviceaccount.com). Paste a new key to replace it.",
      ),
    ).toBeVisible();
    expect(screen.getByText("112233445566778899")).toBeVisible();
    expect(screen.getByLabelText("Shared drive ID")).toHaveValue("0AbCdEfGhIjKlMnOp");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.drive}`)).toHaveLength(1));
    const body = requests(fetch, `PUT /sources/${IDS.drive}`)[0]!.body as Record<string, unknown>;
    expect(body.secrets).toEqual({});
    expect(body.config).toEqual({
      subject: "backup@example.org",
      scope: { type: "shared_drive", driveId: "0AbCdEfGhIjKlMnOp" },
      skip: NO_SKIP,
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.drive}`));
  });

  it("backs up all shared drives of the user", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.drive}`]: { body: driveSource() },
      [`PUT /sources/${IDS.drive}`]: { body: driveSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.drive} />);
    await user.click(await screen.findByRole("radio", { name: "All shared drives" }));
    expect(screen.queryByLabelText("Shared drive ID")).not.toBeInTheDocument();
    expect(screen.getByText(/Every shared drive the user is a member of/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.drive}`)).toHaveLength(1));
    const body = requests(fetch, `PUT /sources/${IDS.drive}`)[0]!.body as Record<string, unknown>;
    expect(body.config).toEqual({
      subject: "backup@example.org",
      scope: { type: "all_shared_drives" },
      skip: NO_SKIP,
    });
  });

  it("asks for the Personio settings, with a write-only secret", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.personio}`]: { body: personioSource() },
      [`PUT /sources/${IDS.personio}`]: { body: personioSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.personio} />);
    expect(await screen.findByLabelText("API URL")).toHaveValue("https://api.personio.de");
    expect(screen.getByText(/Settings → Integrations → API credentials/)).toBeVisible();
    expect(screen.getByText("Uses Personio's document API, which is in beta.")).toBeVisible();
    expect(screen.getByText("Stored (…f00d)")).toBeVisible();
    await user.click(screen.getByRole("switch", { name: "Back up documents" }));
    await user.click(screen.getByRole("button", { name: "Replace" }));
    await user.type(screen.getByLabelText("Client secret"), "new-secret");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.personio}`)).toHaveLength(1));
    expect(requests(fetch, `PUT /sources/${IDS.personio}`)[0]!.body).toMatchObject({
      kind: "personio",
      config: { baseUrl: "https://api.personio.de", clientId: "papi-123", documents: false },
      secrets: { clientSecret: "new-secret" },
    });
  });

  it("asks for a Notion integration's secret and says how to connect it", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: notionSource(), token: null } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="notion" />);
    await user.type(await screen.findByLabelText("Name"), "Wiki pages");
    expect(screen.getByText(/the integration backs up the pages it is connected to/)).toBeVisible();
    expect(screen.getByText(/••• → Connections → add the integration/)).toBeVisible();
    const secret = screen.getByLabelText("Internal integration secret");
    expect(secret).toHaveAttribute("type", "password");
    await user.type(secret, "ntn_example");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    expect(requests(fetch, "POST /sources")[0]!.body).toEqual({
      kind: "notion",
      name: "Wiki pages",
      enabled: true,
      schedule: { type: "daily", time: "02:00" },
      retention: { last: 0, hourly: 0, daily: 14, weekly: 8, monthly: 12, yearly: 0 },
      config: { skip: { videos: false, fileTypes: [] } },
      secrets: { token: "ntn_example" },
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.notion}`));
  });

  it("keeps a stored Notion secret unless it is replaced", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.notion}`]: { body: notionSource() },
      [`PUT /sources/${IDS.notion}`]: { body: notionSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.notion} />);
    expect(await screen.findByText("Stored (…c0de)")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.notion}`)).toHaveLength(1));
    expect(requests(fetch, `PUT /sources/${IDS.notion}`)[0]!.body).toMatchObject({
      kind: "notion",
      config: {},
      secrets: {},
    });
  });

  it("asks for the S3 bucket's address and a write-only secret key", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: s3Source(), token: null } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="s3_bucket" />);
    await user.type(await screen.findByLabelText("Name"), "Library files");
    await user.type(screen.getByLabelText("Endpoint"), "https://fsn1.your-objectstorage.com");
    await user.type(screen.getByLabelText("Region"), "fsn1");
    await user.type(screen.getByLabelText("Bucket name"), "acme-library");
    await user.type(screen.getByLabelText("Folder in the bucket"), "originals");
    await user.type(screen.getByLabelText("Access key"), "LIBRARYREAD");
    await user.type(screen.getByLabelText("Secret key"), "library-secret");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    expect(requests(fetch, "POST /sources")[0]!.body).toMatchObject({
      kind: "s3_bucket",
      config: {
        endpoint: "https://fsn1.your-objectstorage.com",
        region: "fsn1",
        bucket: "acme-library",
        prefix: "originals",
        accessKeyId: "LIBRARYREAD",
      },
      secrets: { secretAccessKey: "library-secret" },
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.s3}`));
  });

  it("skips video files, file types, folders and large files, with errors at the fields", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.s3}`]: { body: s3Source() },
      [`PUT /sources/${IDS.s3}`]: {
        status: 400,
        body: {
          error: {
            code: "validation_error",
            message: "Check the highlighted fields.",
            fields: { "config.skip.folders.1": "At most 500 characters" },
          },
        },
      },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.s3} />);
    await user.click(await screen.findByRole("switch", { name: "Skip video files" }));
    await user.type(screen.getByLabelText("Skip these file types"), ".PSD, iso");
    await user.type(screen.getByLabelText("Skip these folders"), "Raw footage{Enter}Marketing/Archive");
    await user.type(screen.getByLabelText("Skip files larger than"), "1,5");
    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveValue("GB");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.s3}`)).toHaveLength(1));
    const body = requests(fetch, `PUT /sources/${IDS.s3}`)[0]!.body as { config: Record<string, unknown> };
    expect(body.config.skip).toEqual({
      videos: true,
      // The server makes ".PSD" psd.
      fileTypes: [".PSD", "iso"],
      folders: ["Raw footage", "Marketing/Archive"],
      largerThan: 1.5 * 1024 ** 3,
    });
    // The server's message names the folder it is about.
    expect(await screen.findByText("Marketing/Archive: At most 500 characters")).toBeVisible();
    expect(screen.getByLabelText("Skip these folders")).toHaveAttribute("aria-invalid", "true");

    // A size that is no number is caught before sending.
    await user.clear(screen.getByLabelText("Skip files larger than"));
    await user.type(screen.getByLabelText("Skip files larger than"), "lots");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter a size, such as 2")).toBeVisible();
    expect(requests(fetch, `PUT /sources/${IDS.s3}`)).toHaveLength(1);
  });

  it("shows the stored files to skip, and saves the same size limit again", async () => {
    // 1,100 MB is no whole number of GB with two decimals: it stays in MB.
    const skip = { videos: true, fileTypes: ["psd"], folders: ["Raw footage"], largerThan: 1100 * 1024 ** 2 };
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.drive}`]: {
        body: driveSource({ config: { ...driveSource().config, skip } as never }),
      },
      [`PUT /sources/${IDS.drive}`]: { body: driveSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.drive} />);
    expect(await screen.findByRole("switch", { name: "Skip video files" })).toBeChecked();
    expect(screen.getByLabelText("Skip these file types")).toHaveValue("psd");
    expect(screen.getByLabelText("Skip these folders")).toHaveValue("Raw footage");
    expect(screen.getByLabelText("Skip files larger than")).toHaveValue("1100");
    expect(screen.getByRole("combobox", { name: "Unit" })).toHaveValue("MB");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.drive}`)).toHaveLength(1));
    expect(
      (requests(fetch, `PUT /sources/${IDS.drive}`)[0]!.body as { config: { skip: unknown } }).config.skip,
    ).toEqual(skip);
  });

  it("skips Notion's files only by type: pages always stay", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.notion}`]: { body: notionSource() },
      [`PUT /sources/${IDS.notion}`]: { body: notionSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.notion} />);
    expect(await screen.findByText(/Pages and databases are always backed up/)).toBeVisible();
    expect(screen.queryByLabelText("Skip these folders")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Skip files larger than")).not.toBeInTheDocument();
    await user.click(screen.getByRole("switch", { name: "Skip video files" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.notion}`)).toHaveLength(1));
    expect(requests(fetch, `PUT /sources/${IDS.notion}`)[0]!.body).toMatchObject({
      config: { skip: { videos: true, fileTypes: [] } },
    });
  });

  it("backs up an organization's active repositories unless told which ones", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: githubSource(), token: null } },
    });
    const user = userEvent.setup();
    renderPage(<NewSourcePage kind="github" />);
    await user.type(await screen.findByLabelText("Name"), "Code");
    expect(screen.getByRole("radio", { name: "All active repositories of an organization" })).toBeChecked();
    expect(screen.queryByLabelText("Repositories")).toBeNull();
    const organization = screen.getByLabelText("Organization");
    expect(screen.getByText(/archived ones are left out/)).toBeVisible();
    await user.type(organization, "acme labs");
    await user.type(screen.getByLabelText("Access token"), "token-token-token");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    expect(
      await screen.findByText("Enter the organization's name as in its address, e.g. acme"),
    ).toBeVisible();
    expect(organization).toHaveAttribute("aria-invalid", "true");
    expect(requests(fetch, "POST /sources")).toHaveLength(0);

    await user.clear(organization);
    await user.type(organization, "https://github.com/acme");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    expect(requests(fetch, "POST /sources")[0]!.body).toMatchObject({
      kind: "github",
      config: { organization: "https://github.com/acme", repositories: [] },
      secrets: { token: "token-token-token" },
    });
  });

  it("asks for the GitHub repositories, one per line, and a write-only token", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: githubSource(), token: null } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="github" />);
    await user.type(await screen.findByLabelText("Name"), "Code");
    expect(screen.getByText(/Issues, pull request comments and releases are not part/)).toBeVisible();
    await user.click(screen.getByRole("radio", { name: "Selected repositories" }));
    const repositories = screen.getByLabelText("Repositories");
    await user.type(repositories, "acme{Enter}{Enter}");
    const token = screen.getByLabelText("Access token");
    expect(token).toHaveAttribute("type", "password");
    await user.type(token, "token-token-token");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    // Checked before sending: each line is owner/name.
    expect(await screen.findByText("acme: use owner/name, e.g. acme/website")).toBeVisible();
    expect(repositories).toHaveAttribute("aria-invalid", "true");
    expect(requests(fetch, "POST /sources")).toHaveLength(0);

    await user.clear(repositories);
    await user.type(repositories, "acme/website{Enter}  https://github.com/acme/handbook.git {Enter}");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    expect(requests(fetch, "POST /sources")[0]!.body).toMatchObject({
      kind: "github",
      config: { organization: null, repositories: ["acme/website", "https://github.com/acme/handbook.git"] },
      secrets: { token: "token-token-token" },
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.github}`));
  });

  it("keeps a stored GitHub token unless it is replaced", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.github}`]: { body: githubSource() },
      [`PUT /sources/${IDS.github}`]: { body: githubSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.github} />);
    expect(await screen.findByLabelText("Repositories")).toHaveValue("acme/website\nacme/handbook");
    expect(screen.getByText("Stored (…c0de)")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.github}`)).toHaveLength(1));
    const body = requests(fetch, `PUT /sources/${IDS.github}`)[0]!.body as Record<string, unknown>;
    expect(body.config).toEqual({ organization: null, repositories: ["acme/website", "acme/handbook"] });
    expect(body.secrets).toEqual({});
  });

  it("adds all Tally forms with one write-only API key", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: tallySource(), token: null } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="tally" />);
    await user.type(await screen.findByLabelText("Name"), "Surveys");
    expect(screen.getByText(/Partial submissions are excluded/)).toBeVisible();
    const key = screen.getByLabelText("API key");
    expect(key).toHaveAttribute("type", "password");
    await user.type(key, "tly-example-1234");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.tally}`));
    expect(requests(fetch, "POST /sources")[0]!.body).toMatchObject({
      kind: "tally",
      config: {},
      secrets: { apiKey: "tly-example-1234" },
    });
  });

  it("keeps a stored Tally key when editing", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.tally}`]: { body: tallySource() },
      [`PUT /sources/${IDS.tally}`]: { body: tallySource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.tally} />);
    expect(await screen.findByText("Stored (…1234)")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.tally}`)).toHaveLength(1));
    expect(requests(fetch, `PUT /sources/${IDS.tally}`)[0]!.body).toMatchObject({
      kind: "tally",
      secrets: {},
    });
  });

  it("adds a MailerLite source with a hidden API token", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: mailerliteSource(), token: null } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="mailerlite" />);
    await user.type(await screen.findByLabelText("Name"), "Newsletter");
    const token = screen.getByLabelText("API token");
    expect(token).toHaveAttribute("type", "password");
    await user.type(token, "example-token-1234");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.mailerlite}`));
    expect(requests(fetch, "POST /sources")[0]!.body).toMatchObject({
      kind: "mailerlite",
      config: {},
      secrets: { accessToken: "example-token-1234" },
    });
  });

  it("asks for a HubSpot service key, with the scopes it needs", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: hubspotSource(), token: null } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="hubspot" />);
    await user.type(await screen.findByLabelText("Name"), "CRM");
    expect(screen.getByText(/Development → Keys → Service keys/)).toBeVisible();
    const scopes = screen.getByRole("region", { name: "Read scopes" });
    expect(within(scopes).getByText("crm.objects.contacts.read")).toBeVisible();
    expect(within(scopes).queryByText("crm.segments.read")).toBeNull();
    expect(within(scopes).queryByText("crm.objects.marketing_events.read")).toBeNull();
    const segments = screen.getByRole("switch", { name: "Segments and memberships" });
    const events = screen.getByRole("switch", { name: "Marketing events and participants" });
    expect(segments).not.toBeChecked();
    expect(events).not.toBeChecked();
    expect(segments).toHaveAccessibleDescription(/crm\.segments\.read.*crm\.lists\.read/);
    expect(events).toHaveAccessibleDescription(/crm\.objects\.marketing_events\.read/);
    await user.click(segments);
    expect(within(scopes).getByText("sales-email-read")).toBeVisible();
    // Write-only: hidden while typed.
    const token = screen.getByLabelText("Access token");
    expect(token).toHaveAttribute("type", "password");
    await user.type(token, "pat-eu1-0000");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    expect(requests(fetch, "POST /sources")[0]!.body).toMatchObject({
      kind: "hubspot",
      name: "CRM",
      config: { segments: true, marketingEvents: false },
      secrets: { accessToken: "pat-eu1-0000" },
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.hubspot}`));
  });

  it("keeps both HubSpot choices through pause, resume and edits without resending the key", async () => {
    const config = { segments: false, marketingEvents: true };
    const source = hubspotSource({ config: { ...config, accessTokenHint: "…c0de" } });
    for (const enabled of [false, true]) {
      expect(sourceToInput(source, { enabled }).config).toEqual(config);
    }
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.hubspot}`]: { body: source },
      [`PUT /sources/${IDS.hubspot}`]: {
        status: 422,
        body: {
          error: {
            code: "validation_error",
            message: "Check the highlighted fields",
            fields: { "secrets.accessToken": "Enter the access token" },
          },
        },
      },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.hubspot} />);
    expect(await screen.findByText("Stored (…c0de)")).toBeVisible();
    expect(screen.getByRole("switch", { name: "Marketing events and participants" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.hubspot}`)).toHaveLength(1));
    expect(requests(fetch, `PUT /sources/${IDS.hubspot}`)[0]!.body).toMatchObject({
      kind: "hubspot",
      config,
      secrets: {},
    });
    expect(await screen.findByText("Enter the access token")).toBeVisible();
  });

  it("lets a pre-upgrade HubSpot source inherit one choice and change the other", async () => {
    const path = `/sources/${IDS.hubspot}`;
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET ${path}`]: { body: hubspotSource() },
      [`PUT ${path}`]: { body: hubspotSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.hubspot} />);
    const segments = await screen.findByRole("combobox", { name: "Segments and memberships" });
    expect(segments).toHaveDisplayValue("Keep previous coverage");
    await user.selectOptions(segments, "Exclude");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT ${path}`)).toHaveLength(1));
    expect(requests(fetch, `PUT ${path}`)[0]!.body).toHaveProperty("config", { segments: false });
  });

  it("asks for the Gmail mailboxes, each once, and a service account key with Gmail's scope", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      "POST /sources": { status: 201, body: { source: gmailSource(), token: null } },
    });
    const user = userEvent.setup();
    const { router } = renderPage(<NewSourcePage kind="gmail" />);
    await user.type(await screen.findByLabelText("Name"), "Mail");
    expect(screen.getByText("https://www.googleapis.com/auth/gmail.readonly")).toBeVisible();
    expect(screen.queryByText("https://www.googleapis.com/auth/drive.readonly")).not.toBeInTheDocument();
    expect(screen.getByText(/Spam and trash are left out/)).toBeVisible();

    // An address listed twice (in any case) is caught before sending, and named.
    const mailboxes = screen.getByLabelText("Mailboxes");
    await user.type(mailboxes, "ada@example.org{Enter}Ada@example.org");
    await user.click(screen.getByRole("button", { name: "Add source" }));
    expect(await screen.findByText("Ada@example.org: Listed twice")).toBeVisible();
    expect(mailboxes).toHaveAttribute("aria-invalid", "true");
    expect(requests(fetch, "POST /sources")).toHaveLength(0);

    await user.clear(mailboxes);
    await user.type(mailboxes, "ada@example.org{Enter}grace@example.org, alan@example.org");
    await user.click(screen.getByLabelText("Service account key (JSON)"));
    await user.paste(
      JSON.stringify({
        type: "service_account",
        client_id: "998877665544",
        client_email: "sa@project.iam.gserviceaccount.com",
        private_key: PRIVATE_KEY,
      }),
    );
    expect(screen.getByText("998877665544")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Add source" }));
    await waitFor(() => expect(requests(fetch, "POST /sources")).toHaveLength(1));
    const body = requests(fetch, "POST /sources")[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: "gmail",
      name: "Mail",
      config: { users: ["ada@example.org", "grace@example.org", "alan@example.org"] },
    });
    expect(JSON.parse((body.secrets as { serviceAccountKey: string }).serviceAccountKey)).toMatchObject({
      client_id: "998877665544",
    });
    await waitFor(() => expect(router.state.location.pathname).toBe(`/sources/${IDS.gmail}`));
  });

  it("shows a Gmail source's mailboxes and keeps its stored key unless a new one is pasted", async () => {
    const fetch = stubApi({
      "GET /target": { body: target() },
      [`GET /sources/${IDS.gmail}`]: { body: gmailSource() },
      [`PUT /sources/${IDS.gmail}`]: { body: gmailSource() },
    });
    const user = userEvent.setup();
    renderPage(<EditSourcePage id={IDS.gmail} />);
    expect(await screen.findByLabelText("Mailboxes")).toHaveValue("ada@example.org\ngrace@example.org");
    expect(
      screen.getByText(
        "A key is stored (backup@project.iam.gserviceaccount.com). Paste a new key to replace it.",
      ),
    ).toBeVisible();
    expect(screen.getByText("112233445566778899")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(requests(fetch, `PUT /sources/${IDS.gmail}`)).toHaveLength(1));
    expect(requests(fetch, `PUT /sources/${IDS.gmail}`)[0]!.body).toMatchObject({
      kind: "gmail",
      config: { users: ["ada@example.org", "grace@example.org"] },
      secrets: {},
    });
  });
});
