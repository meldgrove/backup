import { skipSchema, VIDEO_FILE_TYPES, type Skip } from "@backup/shared/api/sources";

/**
 * The files a source's settings leave out of its backups (Google Drive, S3
 * bucket, Notion): by type, by a folder above them, or by size. Names
 * compare without regard to case.
 */
export type SkipRules = {
  /** Skip this file? A file of unknown size (`null`) is never too large. */
  file(path: string, size: number | null): boolean;
  /** Skip this folder, with everything in it? */
  folder(path: string): boolean;
};

/** A source's settings for files to skip; a source saved before they existed skips nothing. */
export function skipOf(config: unknown): Skip {
  const parsed = skipSchema.safeParse((config as { skip?: unknown } | null)?.skip ?? {});
  return parsed.success ? parsed.data : skipSchema.parse({});
}

const fold = (text: string) => text.normalize("NFC").toLowerCase();

/** `names` holds `run` as consecutive names, anywhere. */
function holds(names: string[], run: string[]): boolean {
  for (let start = 0; start + run.length <= names.length; start += 1) {
    if (run.every((name, index) => names[start + index] === name)) return true;
  }
  return false;
}

/**
 * The rules of the settings; null when they skip nothing. `only`: the paths
 * they apply to (Notion: the files it hosts, not the pages).
 */
export function skipRules(skip: Partial<Skip>, only?: (path: string) => boolean): SkipRules | null {
  const types = new Set([...(skip.videos ? VIDEO_FILE_TYPES : []), ...(skip.fileTypes ?? [])].map(fold));
  const folders = (skip.folders ?? []).map((folder) => fold(folder).split("/"));
  const largerThan = skip.largerThan ?? null;
  if (types.size === 0 && folders.length === 0 && largerThan === null) return null;
  const inFolder = (names: string[]) => folders.some((folder) => holds(names, folder));
  return {
    file(path, size) {
      if (only && !only(path)) return false;
      if (largerThan !== null && size !== null && size > largerThan) return true;
      const names = fold(path).split("/");
      const name = names.pop()!;
      // Each ending: "a.tar.gz" is of the types "tar.gz" and "gz".
      for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
        if (types.has(name.slice(dot + 1))) return true;
      }
      return inFolder(names);
    },
    folder(path) {
      if (only && !only(path)) return false;
      return inFolder(fold(path).split("/"));
    },
  };
}

/** A size for the run's log, as the web app shows sizes (1 KB = 1,024 bytes). */
export function sizeText(bytes: number): string {
  const units = ["KB", "MB", "GB", "TB"];
  if (bytes < 1024) return `${bytes} B`;
  let size = bytes / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`;
}
