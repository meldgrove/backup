import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { DriveConfig, SourceTest } from "@backup/shared/api/sources";
import {
  folderName,
  freeBytes,
  outlineStateDir,
  stagingDir,
  type FetchFailure,
  type OutlineItem,
  type OutlineSource,
} from "./outline";
import {
  copyListed,
  countRemote,
  listRemote,
  rclone,
  rcloneSummary,
  type ListedEntry,
  type Remote,
} from "./rclone";
import { parseServiceAccountKey, sourceSecret, type SourceRow } from "./service";
import { skipOf, skipRules } from "./skip";

/*
 * Google Drive through rclone: a service account with domain-wide
 * delegation acts as a Workspace user (`subject`) with read-only access
 * (scope drive.readonly) and lists a shared drive, folders, or every shared
 * drive the user is a member of. The backup
 * (outline.ts) downloads only what is new or changed; rclone follows
 * Google's rate limits and exports Google Docs, Sheets and Slides as docx,
 * xlsx and pptx.
 */

/** Google Docs, Sheets, Slides and Drawings as Office files and SVG. */
const EXPORT_FORMATS = "docx,xlsx,pptx,svg";

/**
 * A part of the source (a shared drive, or a folder) and its folder in the
 * copy ("": the copy itself). All shared drives: `drive` is the drive's ID.
 */
type DriveRemote = Remote & { target: string; drive?: string };

/** The remote's settings for the user, without a drive or folder: rclone's environment. */
function baseEnv(source: Pick<SourceRow, "config">, key: string): Record<string, string> {
  return {
    RCLONE_CONFIG_GDRIVE_TYPE: "drive",
    RCLONE_CONFIG_GDRIVE_SCOPE: "drive.readonly",
    RCLONE_CONFIG_GDRIVE_SERVICE_ACCOUNT_CREDENTIALS: JSON.stringify(JSON.parse(key)),
    RCLONE_CONFIG_GDRIVE_IMPERSONATE: (source.config as DriveConfig).subject,
    RCLONE_CONFIG_GDRIVE_EXPORT_FORMATS: EXPORT_FORMATS,
    RCLONE_CONFIG_GDRIVE_SKIP_SHORTCUTS: "true",
    // Files Google flags as malware or spam are in Drive too, and the backup only stores them.
    // Google allows it to a manager of the shared drive or the file's owner, else refuses as before.
    RCLONE_CONFIG_GDRIVE_ACKNOWLEDGE_ABUSE: "true",
  };
}

/** Folder names for labels, unique regardless of case: "Finance", "Finance 2". */
function uniqueNames(labels: { label: string; fallback: string }[]): string[] {
  const used = new Set<string>();
  return labels.map(({ label, fallback }) => {
    const base = folderName(label) || fallback;
    let name = base;
    for (let index = 2; used.has(name.toLowerCase()); index += 1) name = `${base} ${index}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/**
 * The rclone remote of each part of a shared drive or folders source and its
 * folder in the copy. All shared drives: `sharedDriveRemotes`, once listed.
 */
export function remotesOf(source: Pick<SourceRow, "config">, key: string): DriveRemote[] {
  const drive = source.config as DriveConfig;
  const base = baseEnv(source, key);
  if (drive.scope.type === "shared_drive") {
    return [
      { env: { ...base, RCLONE_CONFIG_GDRIVE_TEAM_DRIVE: drive.scope.driveId }, path: "gdrive:", target: "" },
    ];
  }
  if (drive.scope.type !== "folders") return [];
  const names = uniqueNames(
    drive.scope.folders.map((folder) => ({ label: folder.label, fallback: folder.id })),
  );
  return drive.scope.folders.map((folder, index) => ({
    env: { ...base, RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID: folder.id },
    path: "gdrive:",
    target: names[index]!,
  }));
}

/** A shared drive as `rclone backend drives` lists it. */
export type SharedDrive = { id: string; name: string };

/**
 * One remote per shared drive, each in a folder named after the drive. The
 * drives are taken in the order of their IDs, so that two drives of one name
 * keep their folders ("Team", "Team 2") when others come or go.
 */
export function sharedDriveRemotes(base: Record<string, string>, drives: SharedDrive[]): DriveRemote[] {
  const sorted = [...drives].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const names = uniqueNames(sorted.map((drive) => ({ label: drive.name, fallback: drive.id })));
  return sorted.map((drive, index) => ({
    env: { ...base, RCLONE_CONFIG_GDRIVE_TEAM_DRIVE: drive.id },
    path: "gdrive:",
    target: names[index]!,
    drive: drive.id,
  }));
}

/** The shared drives the user is a member of (`rclone backend drives`). */
export async function listSharedDrives(
  source: Pick<SourceRow, "config">,
  key: string,
  signal: AbortSignal,
): Promise<SharedDrive[]> {
  const result = await rclone(["backend", "drives", "gdrive:"], baseEnv(source, key), signal);
  if (result.code !== 0) {
    throw new Error(
      `Google Drive refused: ${rcloneSummary(result.errors, `rclone exited with ${result.code}`)}`,
    );
  }
  let listed: unknown;
  try {
    listed = JSON.parse(result.stdout || "null");
  } catch {
    listed = null;
  }
  // A drive without an ID would be left out of the backup: the whole list is refused instead.
  if (
    !Array.isArray(listed) ||
    !listed.every(
      (drive): drive is SharedDrive =>
        typeof drive === "object" && drive !== null && typeof drive.id === "string" && drive.id !== "",
    )
  ) {
    throw new Error("Google Drive sent an unexpected list of shared drives");
  }
  return listed.map((drive) => ({
    id: drive.id,
    name: typeof drive.name === "string" ? drive.name : drive.id,
  }));
}

/**
 * The remotes of the source. All shared drives: those the user is a member
 * of now; none is an error, never an empty backup (a wrong user sees none).
 */
export async function resolveRemotes(
  source: Pick<SourceRow, "config">,
  key: string,
  signal: AbortSignal,
): Promise<DriveRemote[]> {
  if ((source.config as DriveConfig).scope.type !== "all_shared_drives") return remotesOf(source, key);
  const drives = await listSharedDrives(source, key, signal);
  if (drives.length === 0) {
    throw new Error("The user is a member of no shared drive: add them to the shared drives to back up");
  }
  return sharedDriveRemotes(baseEnv(source, key), drives);
}

/** Can the service account reach the drive or folders, and how much is there? */
export async function testDrive(source: SourceRow): Promise<SourceTest> {
  const key = sourceSecret(source, "serviceAccountKey");
  if (!parseServiceAccountKey(key)) {
    return {
      ok: false,
      message: "The stored key is not a service account key",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
  const skip = skipRules(skipOf(source.config));
  let items = 0;
  let bytes = 0;
  const skipped = { items: 0, bytes: 0 };
  let remotes: DriveRemote[];
  try {
    remotes = await resolveRemotes(source, key, AbortSignal.timeout(60_000));
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Google Drive could not be reached",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
  // Counting stops after three minutes in all, however many drives there are.
  const counting = AbortSignal.timeout(180_000);
  for (const remote of remotes) {
    const access = await rclone(
      ["lsf", "gdrive:", "--max-depth", "1"],
      remote.env,
      AbortSignal.timeout(60_000),
    );
    if (access.code !== 0) {
      return {
        ok: false,
        message: `Google Drive refused: ${rcloneSummary(access.errors, `rclone exited with ${access.code}`)}`,
        items: null,
        bytes: null,
        freeBytes: null,
      };
    }
    const counted = await countRemote(remote, {
      what: "Google Drive",
      signal: counting,
      skip,
      target: remote.target,
    }).catch(() => null);
    if (counted) {
      items += counted.items;
      bytes += counted.bytes;
      skipped.items += counted.skipped.items;
      skipped.bytes += counted.skipped.bytes;
    } else {
      return {
        ok: true,
        message: "Google Drive answers. Counting the files took too long; the first backup shows the size.",
        items: null,
        bytes: null,
        freeBytes: await freeBytes(stagingDir(source.id)),
      };
    }
  }
  const drives =
    (source.config as DriveConfig).scope.type === "all_shared_drives"
      ? ` ${remotes.length} shared drive(s).`
      : "";
  return {
    ok: true,
    message: `Google Drive answers.${drives} Google Docs, Sheets and Slides count once exported, so the backup can be larger.`,
    items,
    bytes,
    freeBytes: await freeBytes(stagingDir(source.id)),
    ...(skip ? { skipped } : {}),
  };
}

/**
 * The items of a listing of one part of the drive, under its folder in the
 * copy. `drive` (all shared drives) goes into the version: when a drive
 * takes over the folder of another of its name, none of its files passes
 * for the other drive's.
 */
export function driveItem(
  target: string,
  entry: { path: string; size: number; modTime: string },
  drive?: string,
): OutlineItem {
  return {
    path: target ? `${target}/${entry.path}` : entry.path,
    // Google Docs, Sheets and Slides have no size before their export: their time tells their changes.
    version: `${drive ? `${drive}|` : ""}${entry.size}|${entry.modTime}`,
    size: entry.size >= 0 ? entry.size : null,
    modTime: new Date(entry.modTime),
  };
}

/** A file of a listing; with `id`, it is downloaded by its ID, as its path does not lead to it alone. */
export type DriveFile = { path: string; size: number; modTime: string; id?: string };

/**
 * `minutes.docx` with the ID: `minutes (<id>).docx`; before the first dot, so that the name
 * keeps its file types for the skip rules (`a (<id>).tar.gz`, `(<id>).DS_Store`).
 */
function withId(file: string, id: string): string {
  const slash = file.lastIndexOf("/");
  const name = file.slice(slash + 1);
  const dot = name.indexOf(".");
  const stem = dot === -1 ? name : name.slice(0, dot);
  const tag = stem ? ` (${id})` : `(${id})`;
  return `${file.slice(0, slash + 1)}${stem}${tag}${dot === -1 ? "" : name.slice(dot)}`;
}

/**
 * Drive lets items of one folder share a name, and rclone, which reaches
 * files by their path, would download only one of them. Each file of such a
 * name gets its ID in its name (`minutes (<id>).docx`, stable from run to
 * run) and is downloaded by its ID; so is each file below folders of one
 * name, which rclone lists as one folder.
 */
export function apartByName(entries: ListedEntry[]): DriveFile[] {
  const folders = new Map<string, number>();
  const files = new Map<string, number>();
  for (const entry of entries) {
    const counts = entry.isDir ? folders : files;
    counts.set(entry.path, (counts.get(entry.path) ?? 0) + 1);
  }
  const inSharedFolder = (file: string) => {
    for (let slash = file.indexOf("/"); slash !== -1; slash = file.indexOf("/", slash + 1)) {
      if ((folders.get(file.slice(0, slash)) ?? 0) > 1) return true;
    }
    return false;
  };
  return entries
    .filter((entry) => !entry.isDir)
    .map(({ path: file, size, modTime, id }) => {
      const shared = (files.get(file) ?? 0) > 1;
      if (!id || !(shared || inSharedFolder(file))) return { path: file, size, modTime };
      return { path: shared ? withId(file, id) : file, size, modTime, id };
    });
}

/** The source for the backup: lists the shared drives or folders, downloads the files it is given. */
export function driveOutline(
  source: SourceRow,
  options: { signal: AbortSignal; log: (line: string) => Promise<void> },
): OutlineSource {
  const key = sourceSecret(source, "serviceAccountKey");
  const allDrives = (source.config as DriveConfig).scope.type === "all_shared_drives";
  // All shared drives: those of the listing, which the download then uses too.
  let remotes: DriveRemote[] = [];
  // The listing's files to download by their ID (their path in the copy → ID).
  const byId = new Map<string, string>();
  return {
    // Google's limit for exports; files of unknown size are mostly exports.
    unknownSize: 10_000_000,
    skip: skipRules(skipOf(source.config)),
    async list() {
      const items: OutlineItem[] = [];
      const directories: string[] = [];
      const errors: string[] = [];
      let duplicates = 0;
      byId.clear();
      remotes = await resolveRemotes(source, key, options.signal);
      if (allDrives) await options.log(`The user is a member of ${remotes.length} shared drive(s)`);
      for (const remote of remotes) {
        await options.log(
          allDrives
            ? `Listing the shared drive ${remote.target}`
            : remote.target
              ? `Listing the folder ${remote.target}`
              : "Listing the shared drive",
        );
        if (remote.target) directories.push(remote.target);
        const entries: ListedEntry[] = [];
        const listed = await listRemote(remote, {
          what: "Google Drive",
          signal: options.signal,
          onEntry: (entry) => {
            if (entry.isDir) directories.push(remote.target ? `${remote.target}/${entry.path}` : entry.path);
            entries.push(entry);
          },
        });
        for (const file of apartByName(entries)) {
          const item = driveItem(remote.target, file, remote.drive);
          if (file.id) byId.set(item.path, file.id);
          items.push(item);
        }
        duplicates += listed.duplicates.length;
        for (const name of listed.duplicates) {
          errors.push(`${name}: skipped, another item has the same name`.slice(0, 500));
        }
      }
      return {
        items,
        directories,
        errors,
        warnings:
          duplicates > 0
            ? [
                `${duplicates} item(s) skipped: another item in the same folder has the same name; rename them in Drive`,
              ]
            : [],
      };
    },
    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      await mkdir(outlineStateDir(source.id), { recursive: true });
      for (const remote of remotes) {
        const prefix = remote.target ? `${remote.target}/` : "";
        const mine = batch.filter((item) => item.path.startsWith(prefix));
        // By ID, one at a time: copyid stops at the first file it cannot copy.
        for (const item of mine.filter((each) => byId.has(each.path))) {
          const copied = await rclone(
            ["backend", "copyid", remote.path, byId.get(item.path)!, path.join(root, item.path)],
            remote.env,
            options.signal,
          );
          if (options.signal.aborted) throw new Error("Stopped");
          if (copied.code === 0) continue;
          // An error about the file leaves it out; any other (a refused sign-in) fails the download.
          const failed = copied.errors.find((error) => error.kind === "item");
          if (!failed) {
            throw new Error(
              `The Google Drive download failed: ${rcloneSummary(copied.errors, `rclone exited with ${copied.code}`)}`,
            );
          }
          failures.push({ path: item.path, message: failed.message });
        }
        const byPath = mine.filter((item) => !byId.has(item.path));
        if (byPath.length === 0) continue;
        const { errors } = await copyListed(remote, {
          paths: byPath.map((item) => item.path.slice(prefix.length)),
          destination: remote.target ? path.join(root, remote.target) : root,
          listFile: path.join(outlineStateDir(source.id), "download.txt"),
          what: "The Google Drive download",
          signal: options.signal,
        });
        for (const error of errors) {
          failures.push({ path: error.object ? `${prefix}${error.object}` : null, message: error.message });
        }
      }
      return failures;
    },
  };
}
