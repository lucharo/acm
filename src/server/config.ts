// ── ACM config home (XDG) ──────────────────────────────────────────────────────
// Persisted preferences / review-state live in a real config dir, not the browser:
//   $XDG_CONFIG_HOME/acm/  (default ~/.config/acm/)
// Generic read/write JSON helpers, reused for global settings and recent documents.
// The browser never touches the fs — it goes through server routes; these helpers
// are the server side.

import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { mkdirSync } from "node:fs";
import { readFile, rename, unlink } from "node:fs/promises";
import { withFileUpdateLock } from "./fileLock";

export const SETTINGS_FILE = "settings.json";

export class ConfigIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigIntegrityError";
  }
}

/** $XDG_CONFIG_HOME/acm, else ~/.config/acm. */
export function configHome(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "acm");
}

/** Parse a JSON config file from the ACM config home, or `fallback` if it's missing
 *  or unparseable (a fresh install, or a hand-corrupted file — never throws). */
export async function readConfig<T>(name: string, fallback: T, home = configHome()): Promise<T> {
  try {
    const file = Bun.file(join(home, name));
    if (!(await file.exists())) return fallback;
    return (await file.json()) as T;
  } catch {
    return fallback;
  }
}

/** Read integrity-sensitive JSON. Missing files use `fallback`; malformed JSON
 * or a value rejected by `parse` remains visible to the caller. */
export async function readConfigStrict<T>(
  name: string,
  fallback: T,
  parse: (value: unknown) => T | null,
  home = configHome(),
): Promise<T> {
  try {
    const value = JSON.parse(await readFile(join(home, name), "utf8")) as unknown;
    const parsed = parse(value);
    if (parsed === null) {
      throw new ConfigIntegrityError(`ACM config ${name} has an invalid shape`);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    if (error instanceof SyntaxError) {
      throw new ConfigIntegrityError(`ACM config ${name} contains invalid JSON`, {
        cause: error,
      });
    }
    throw error;
  }
}

function configPath(name: string): string {
  return join(configHome(), name);
}

async function removeIfPresent(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Write `data` atomically as pretty JSON to a config file in the ACM config home. */
export async function writeConfig(name: string, data: unknown, home = configHome()): Promise<void> {
  const path = join(home, name);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await Bun.write(temporary, JSON.stringify(data, null, 2));
    await rename(temporary, path);
  } catch (error) {
    await removeIfPresent(temporary);
    throw error;
  }
}

export async function deleteConfig(name: string): Promise<void> {
  await removeIfPresent(configPath(name));
}

/** Hold the per-file cross-process lock for a complete config mutation. `run` gets the
 *  config home the lock is in and must read and write there: XDG_CONFIG_HOME can change
 *  while it waits (one test file's servers outliving it), and a write to the new home
 *  would hold no lock there and drop another writer's entry. */
export async function withConfigUpdateLock<T>(
  name: string,
  run: (home: string) => Promise<T>,
): Promise<T> {
  const home = configHome();
  return withFileUpdateLock(join(home, `${name}.lock`), `config ${name}`, () => run(home));
}

/** Serialize a complete read-modify-write across every ACM process. */
export async function updateConfig<T>(
  name: string,
  fallback: T,
  update: (current: T) => T | Promise<T>,
): Promise<T> {
  return withConfigUpdateLock(name, async (home) => {
    const next = await update(await readConfig(name, fallback, home));
    await writeConfig(name, next, home);
    return next;
  });
}

/** Integrity-sensitive read-modify-write under the same cross-process lock. */
export async function updateConfigStrict<T>(
  name: string,
  fallback: T,
  parse: (value: unknown) => T | null,
  update: (current: T) => T | Promise<T>,
): Promise<T> {
  return withConfigUpdateLock(name, async (home) => {
    const next = await update(await readConfigStrict(name, fallback, parse, home));
    await writeConfig(name, next, home);
    return next;
  });
}
