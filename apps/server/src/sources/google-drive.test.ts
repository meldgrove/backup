import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetConfigForTests } from "../config";
import { encryptSecret } from "../core/crypto";
import {
  apartByName,
  driveItem,
  driveOutline,
  listSharedDrives,
  remotesOf,
  resolveRemotes,
  sharedDriveRemotes,
} from "./google-drive";
import type { SourceRow } from "./service";

const key = JSON.stringify(
  { type: "service_account", client_email: "a@b.iam.gserviceaccount.com", private_key: "x" },
  null,
  2,
);

describe("Google Drive", () => {
  it("builds one rclone remote for a shared drive, read-only, as the Workspace user", () => {
    const [remote] = remotesOf(
      { config: { subject: "backup@example.org", scope: { type: "shared_drive", driveId: "0ABCdefGHIjk" } } },
      key,
    );
    expect(remote!.target).toBe("");
    expect(remote!.env).toMatchObject({
      RCLONE_CONFIG_GDRIVE_TYPE: "drive",
      RCLONE_CONFIG_GDRIVE_SCOPE: "drive.readonly",
      RCLONE_CONFIG_GDRIVE_IMPERSONATE: "backup@example.org",
      RCLONE_CONFIG_GDRIVE_TEAM_DRIVE: "0ABCdefGHIjk",
      RCLONE_CONFIG_GDRIVE_EXPORT_FORMATS: "docx,xlsx,pptx,svg",
      // Files Google flags as malware or spam are backed up too.
      RCLONE_CONFIG_GDRIVE_ACKNOWLEDGE_ABUSE: "true",
    });
    // The key on one line.
    expect(remote!.env.RCLONE_CONFIG_GDRIVE_SERVICE_ACCOUNT_CREDENTIALS).not.toContain("\n");
  });

  it("gives each folder its own, unique folder in the copy", () => {
    const remotes = remotesOf(
      {
        config: {
          subject: "backup@example.org",
          scope: {
            type: "folders",
            folders: [
              { id: "1aaaaaaaaaaa", label: "Finance/2026" },
              { id: "1bbbbbbbbbbb", label: "finance 2026" },
              { id: "1ccccccccccc", label: "Board" },
            ],
          },
        },
      },
      key,
    );
    expect(remotes.map((remote) => remote.target)).toEqual(["Finance 2026", "finance 2026 2", "Board"]);
    expect(remotes[2]!.env.RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID).toBe("1ccccccccccc");
  });

  it("gives each shared drive its own folder, in the order of their IDs", () => {
    const remotes = sharedDriveRemotes({ RCLONE_CONFIG_GDRIVE_TYPE: "drive" }, [
      { id: "0Bbbbbbbbbbb", name: "Team" },
      { id: "0Cccccccccccc", name: "Finance/2026" },
      { id: "0Aaaaaaaaaaa", name: "team" },
    ]);
    expect(remotes.map((remote) => [remote.target, remote.env.RCLONE_CONFIG_GDRIVE_TEAM_DRIVE])).toEqual([
      ["team", "0Aaaaaaaaaaa"],
      ["Team 2", "0Bbbbbbbbbbb"],
      ["Finance 2026", "0Cccccccccccc"],
    ]);
    expect(remotes[0]!.env).toMatchObject({ RCLONE_CONFIG_GDRIVE_TYPE: "drive" });
    // When "team" goes, "Team" takes its folder: the drive's ID keeps their files apart.
    const file = { path: "plan.pdf", size: 3, modTime: "2026-11-02T10:00:00Z" };
    expect(driveItem("Team", file, "0Aaaaaaaaaaa").version).not.toBe(
      driveItem("Team", file, "0Bbbbbbbbbbb").version,
    );
    expect(driveItem("Team", file, "0Aaaaaaaaaaa").version).toBe("0Aaaaaaaaaaa|3|2026-11-02T10:00:00Z");
    // Folder names fit in a name of the copy (255 bytes) with room for " 2".
    const long = sharedDriveRemotes({}, [{ id: "0D", name: "€".repeat(120) }])[0]!.target;
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200);
    expect(long).toBe("€".repeat(66));
  });

  it("lists each file under its folder in the copy, with a version from its size and time", () => {
    const item = driveItem("Board", {
      path: "2026/minutes.docx",
      size: -1,
      modTime: "2026-11-02T10:00:00.123Z",
    });
    expect(item).toEqual({
      path: "Board/2026/minutes.docx",
      version: "-1|2026-11-02T10:00:00.123Z",
      size: null,
      modTime: new Date("2026-11-02T10:00:00.123Z"),
    });
    expect(driveItem("", { path: "a.pdf", size: 3, modTime: "2026-11-02T10:00:00Z" })).toMatchObject({
      path: "a.pdf",
      size: 3,
    });
  });
});

describe("items of one name", () => {
  const at = "2026-11-02T10:00:00Z";
  const entries = [
    { path: "Board", size: -1, modTime: at, isDir: true, id: "f1" },
    { path: "Board", size: -1, modTime: at, isDir: true, id: "f2" },
    { path: "Board/minutes.pdf", size: 3, modTime: at, isDir: false, id: "a1" },
    { path: "Board/minutes.pdf", size: 4, modTime: at, isDir: false, id: "a2" },
    { path: "Board/2026/plan.docx", size: -1, modTime: at, isDir: false, id: "b1" },
    { path: "Budget", size: -1, modTime: at, isDir: true, id: "f3" },
    { path: "Budget/.DS_Store", size: 1, modTime: at, isDir: false, id: "c1" },
    { path: "Budget/.DS_Store", size: 1, modTime: at, isDir: false, id: "c2" },
    { path: "Budget/report.xlsx", size: 5, modTime: at, isDir: false, id: "d1" },
    { path: "Icon\r", size: 0, modTime: at, isDir: false, id: "e1" },
    { path: "Icon\r", size: 0, modTime: at, isDir: false, id: "e2" },
  ];

  it("gives files of one name their ID, and takes them and the files below folders of one name by ID", () => {
    expect(apartByName(entries)).toEqual([
      { path: "Board/minutes (a1).pdf", size: 3, modTime: at, id: "a1" },
      { path: "Board/minutes (a2).pdf", size: 4, modTime: at, id: "a2" },
      // Below two folders "Board": rclone's path could lead into the other one.
      { path: "Board/2026/plan.docx", size: -1, modTime: at, id: "b1" },
      { path: "Budget/(c1).DS_Store", size: 1, modTime: at, id: "c1" },
      { path: "Budget/(c2).DS_Store", size: 1, modTime: at, id: "c2" },
      { path: "Budget/report.xlsx", size: 5, modTime: at },
      { path: "Icon\r (e1)", size: 0, modTime: at, id: "e1" },
      { path: "Icon\r (e2)", size: 0, modTime: at, id: "e2" },
    ]);
    // Before the first dot: the name keeps its file types ("tar.gz") for the skip rules.
    const archive = { path: "a.tar.gz", size: 1, modTime: at, isDir: false };
    expect(
      apartByName([
        { ...archive, id: "x1" },
        { ...archive, id: "x2" },
      ]).map((file) => file.path),
    ).toEqual(["a (x1).tar.gz", "a (x2).tar.gz"]);
  });

  describe("download", () => {
    let directory: string;
    let root: string;
    const previous = process.env.RCLONE_BINARY;

    beforeAll(async () => {
      // A stand-in for rclone: it notes each call, lists listing.json, and writes the files it
      // is asked for (copyid: the ID as content). ID "bad": refused as rclone 1.76 refuses a file;
      // ID "down": failed without an error about the file (a refused sign-in).
      directory = await mkdtemp(path.join(os.tmpdir(), "backup-drive-ids-"));
      root = path.join(directory, "copy");
      const script = path.join(directory, "rclone");
      await writeFile(
        script,
        [
          "#!/bin/sh",
          'dir=$(dirname "$0")',
          'echo "$*" >> "$dir/calls.txt"',
          'if [ "$1" = lsjson ]; then cat "$dir/listing.json"; exit 0; fi',
          'if [ "$1" = backend ] && [ "$4" = bad ]; then',
          `  echo '{"level":"error","msg":"Failed to copy: failed to open source object: googleapi: Error 403: cannotDownloadAbusiveFile","object":"minutes.pdf"}' >&2`,
          `  echo '{"level":"notice","msg":"Failed to backend: command \\"copyid\\" failed"}' >&2; exit 1`,
          "fi",
          'if [ "$1" = backend ] && [ "$4" = down ]; then exit 1; fi',
          'if [ "$1" = backend ]; then mkdir -p "$(dirname "$5")"; printf "%s" "$4" > "$5"; exit 0; fi',
          'if [ "$1" = copy ]; then',
          '  tr "\\0" "\\n" < "$5" | while IFS= read -r file; do mkdir -p "$(dirname "$3/$file")"; printf path > "$3/$file"; done',
          "  exit 0",
          "fi",
          "exit 1",
          "",
        ].join("\n"),
      );
      await chmod(script, 0o755);
      process.env.RCLONE_BINARY = script;
      resetConfigForTests();
    });
    afterAll(async () => {
      if (previous === undefined) delete process.env.RCLONE_BINARY;
      else process.env.RCLONE_BINARY = previous;
      resetConfigForTests();
      await rm(directory, { recursive: true, force: true });
    });

    it("downloads files of one name by their ID, the others by their path", async () => {
      const listed = [
        ...entries.filter((entry) => !entry.path.startsWith("Icon")),
        { ...entries[2]!, id: "bad", size: 9 },
      ];
      await writeFile(
        path.join(directory, "listing.json"),
        `[\n${listed.map((entry) => JSON.stringify({ Path: entry.path, Name: "", Size: entry.size, ModTime: entry.modTime, IsDir: entry.isDir, ID: entry.id })).join(",\n")}\n]\n`,
      );
      const source = {
        id: "s1",
        kind: "google_drive",
        config: { subject: "backup@example.org", scope: { type: "shared_drive", driveId: "0Adrive" } },
        secrets: { serviceAccountKey: encryptSecret(key) },
      } as unknown as SourceRow;
      const outline = driveOutline(source, { signal: new AbortController().signal, log: async () => {} });
      const listing = await outline.list(new Map());
      expect(listing.items.map((item) => item.path)).toEqual([
        "Board/minutes (a1).pdf",
        "Board/minutes (a2).pdf",
        "Board/2026/plan.docx",
        "Budget/(c1).DS_Store",
        "Budget/(c2).DS_Store",
        "Budget/report.xlsx",
        "Board/minutes (bad).pdf",
      ]);
      expect(listing.warnings).toEqual([]);

      const failures = await outline.fetch(listing.items, root);
      expect(failures).toEqual([
        {
          path: "Board/minutes (bad).pdf",
          message:
            "Failed to copy: failed to open source object: googleapi: Error 403: cannotDownloadAbusiveFile",
        },
      ]);
      expect(await readFile(path.join(root, "Board/minutes (a2).pdf"), "utf8")).toBe("a2");
      expect(await readFile(path.join(root, "Board/2026/plan.docx"), "utf8")).toBe("b1");
      expect(await readFile(path.join(root, "Budget/(c1).DS_Store"), "utf8")).toBe("c1");
      // Only the file whose path leads to it alone goes by path.
      expect(await readFile(path.join(root, "Budget/report.xlsx"), "utf8")).toBe("path");
      const calls = (await readFile(path.join(directory, "calls.txt"), "utf8")).split("\n");
      expect(calls.filter((call) => call.startsWith("copy ")).length).toBe(1);
      expect(calls.filter((call) => call.startsWith("backend copyid gdrive: a1 ")).length).toBe(1);

      // Without an error about the file, the download fails as a whole.
      await writeFile(
        path.join(directory, "listing.json"),
        `[\n${["ok", "down"].map((id) => JSON.stringify({ Path: "x.pdf", Size: 1, ModTime: at, IsDir: false, ID: id })).join(",\n")}\n]\n`,
      );
      const again = await outline.list(new Map());
      await expect(outline.fetch(again.items, root)).rejects.toThrow(
        "The Google Drive download failed: rclone exited with 1",
      );
    });
  });
});

describe("all shared drives", () => {
  const source = { config: { subject: "backup@example.org", scope: { type: "all_shared_drives" as const } } };
  let directory: string;
  const previous = process.env.RCLONE_BINARY;

  beforeAll(async () => {
    // A stand-in for rclone: it notes its arguments and environment and prints drives.json.
    directory = await mkdtemp(path.join(os.tmpdir(), "backup-drives-"));
    const script = path.join(directory, "rclone");
    await writeFile(
      script,
      [
        "#!/bin/sh",
        'dir=$(dirname "$0")',
        'printf "%s\\n" "$@" > "$dir/args.txt"',
        'env > "$dir/env.txt"',
        'if [ -f "$dir/drives.json" ]; then cat "$dir/drives.json"; exit 0; fi',
        `echo '{"level":"critical","msg":"Failed to create file system: unauthorized_client"}' >&2`,
        "exit 1",
        "",
      ].join("\n"),
    );
    await chmod(script, 0o755);
    process.env.RCLONE_BINARY = script;
    resetConfigForTests();
  });
  afterAll(async () => {
    if (previous === undefined) delete process.env.RCLONE_BINARY;
    else process.env.RCLONE_BINARY = previous;
    resetConfigForTests();
    await rm(directory, { recursive: true, force: true });
  });

  it("lists the shared drives the user is a member of, as that user", async () => {
    await writeFile(
      path.join(directory, "drives.json"),
      JSON.stringify([
        { id: "0Bbbbbbbbbbb", kind: "drive#drive", name: "Board" },
        { id: "0Aaaaaaaaaaa", kind: "drive#drive", name: "Finance" },
      ]),
    );
    const remotes = await resolveRemotes(source, key, AbortSignal.timeout(10_000));
    expect(remotes.map((remote) => remote.target)).toEqual(["Finance", "Board"]);
    expect(await readFile(path.join(directory, "args.txt"), "utf8")).toMatch(/^backend\ndrives\ngdrive:\n/);
    const env = await readFile(path.join(directory, "env.txt"), "utf8");
    expect(env).toContain("RCLONE_CONFIG_GDRIVE_IMPERSONATE=backup@example.org");
    expect(env).not.toContain("RCLONE_CONFIG_GDRIVE_TEAM_DRIVE");
  });

  it("fails when the user is a member of no shared drive, and when Google refuses", async () => {
    await writeFile(path.join(directory, "drives.json"), "[]");
    expect(await listSharedDrives(source, key, AbortSignal.timeout(10_000))).toEqual([]);
    await expect(resolveRemotes(source, key, AbortSignal.timeout(10_000))).rejects.toThrow(
      "The user is a member of no shared drive",
    );
    // A drive without an ID: the list is refused, never backed up in part.
    await writeFile(
      path.join(directory, "drives.json"),
      JSON.stringify([{ id: "0A", name: "A" }, { name: "B" }]),
    );
    await expect(resolveRemotes(source, key, AbortSignal.timeout(10_000))).rejects.toThrow(
      "Google Drive sent an unexpected list of shared drives",
    );
    await rm(path.join(directory, "drives.json"));
    await expect(resolveRemotes(source, key, AbortSignal.timeout(10_000))).rejects.toThrow(
      "Google Drive refused: Failed to create file system: unauthorized_client",
    );
  });
});
