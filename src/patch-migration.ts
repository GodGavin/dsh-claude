import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/**
 * The package name this build publishes under.
 *
 * A profile's `cordis.patch.yml` addresses a plugin row by `id` AND repeats its
 * `name`; the loader skips a row whose `name` does not match the installed
 * package. Renaming the package therefore silently disables every setting the
 * row carried — `modelBackends`, `executablePath` — and the Claude session then
 * runs with no gateway route at all: credential resolution fails, the CLI
 * answers "Not logged in", and the turn produces no output.
 *
 * The row is ours (we wrote it, and it targets the claude preset), so repairing
 * the name here is a migration, not a user-config rewrite: any other mismatch is
 * left untouched.
 */
export const PACKAGE_NAME = '@godgavin/dsh-claude'

/** Package names this plugin has published under, oldest first. */
export const LEGACY_PACKAGE_NAMES = ['@norman-else/dsh-claude'] as const

/** Loader row ids this plugin owns in a profile patch. */
const OWNED_ROW_IDS = ['llm-claude'] as const

export interface PatchNameMigration {
  /** Patch file that was rewritten. */
  path: string
  /** `[rowId, previousName]` pairs that were corrected. */
  repaired: readonly (readonly [string, string])[]
}

/** Locate the active profile's patch file. */
export function defaultPatchPath(dshHome?: string): string {
  const profileDir = dshHome === undefined
    ? dshHomePath('profiles', process.env.DSH_PROFILE ?? 'desktop')
    : join(dshHome, 'profiles', process.env.DSH_PROFILE ?? 'desktop')
  return join(profileDir, 'cordis.patch.yml')
}

/**
 * Rewrite legacy package names on the rows this plugin owns.
 *
 * Only a `name:` line belonging to one of `OWNED_ROW_IDS` is touched, and only
 * when it names one of this plugin's own former packages, so an unrelated row —
 * or a name the user deliberately pointed elsewhere — keeps its value.
 *
 * @param path - Patch file to inspect.
 * @returns The rows repaired, or `undefined` when the file is absent or already
 *   correct.
 */
export async function migratePatchPackageName(path: string): Promise<PatchNameMigration | undefined> {
  let current: string
  try {
    current = await readFile(path, 'utf8')
  } catch {
    return undefined
  }

  const lines = current.split('\n')
  const repaired: [string, string][] = []
  let rowId: string | undefined

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    // `- id: <row>` opens a row; any other top-level list item closes it.
    const rowMatch = /^\s*-\s+id:\s*['"]?([A-Za-z0-9._-]+)['"]?\s*$/.exec(line)
    if (rowMatch !== null) {
      rowId = rowMatch[1]
      continue
    }
    if (/^\s*-\s+/.test(line)) {
      rowId = undefined
      continue
    }
    if (rowId === undefined || !(OWNED_ROW_IDS as readonly string[]).includes(rowId)) continue
    const nameMatch = /^(\s*name:\s*)(['"])(.+?)\2\s*$/.exec(line)
    if (nameMatch === null) continue
    const previous = nameMatch[3]!
    if (!(LEGACY_PACKAGE_NAMES as readonly string[]).includes(previous)) continue
    lines[index] = `${nameMatch[1]}${nameMatch[2]}${PACKAGE_NAME}${nameMatch[2]}`
    repaired.push([rowId, previous])
  }

  if (repaired.length === 0) return undefined
  await writeFile(path, lines.join('\n'), 'utf8')
  return { path, repaired }
}
