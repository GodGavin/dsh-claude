# V1 — Can `configEditor.edit()` write `disabled`?

Date: 2026-12-04
Question: V1 of `docs/aegis/plans/2026-12-04-dsh-shell-settings.md`
Verdict: **NO**

## Method

The implementation was read in full from the installed DSH rather than probed
against a live profile, because a failed write would have modified the user's
own composition.

- Source: `app.asar` → `node_modules/@deepseek-ai/dsh-config-editor/lib/index.js`
  (7297 bytes, extracted verbatim for reading).

## What `edit(entry, change)` does

1. Takes the profile lock (`package.json`) and re-reads the active patches.
2. `change(current, inherited)` produces the next raw **config** object.
3. `fiber.resolveConfig(next)` validates it against the plugin's own Config
   schema.
4. It finds the patch row whose `id` matches and writes:

```js
if (isDeepStrictEqual(next, inherited))
  for (…) { row.delete("config"); if (row.items.length === id+name) document.delete(index) }
else if (index < 0)
  document.add(document.createNode({ id, name, config: next }))
else
  document.setIn([index, "config"], document.createNode(next))
```

5. `writeFileAtomic(path, String(document), { mode: 0o600 })`, then
   `reconcileProfilePatches(…, [entry.options.id])`, rolling the file back if
   reconciliation throws.

## Why the answer is no

- The document operations touch exactly one key: `config`. A row that becomes
  equal to its inherited layer has `config` removed, and a row reduced to
  `id` + `name` is deleted outright — but nothing ever reads or writes
  `disabled`.
- `grep -c disabled config-editor.js` → **0**.

A row's `disabled` flag therefore belongs to the composition layer, not to the
config surface `edit()` owns. A plugin cannot turn another plugin's row off
through this service.

## Consequence for the design

- **G3 (enable/disable an executor) is not reachable via `configEditor`.**
- **G4 (override `pwshPath`) remains reachable**, because `pwshPath` is an
  ordinary field of `dsh-pwsh-local`'s `Config` schema and `edit()` writes
  config.
- G1/G2/G5 (display) are unaffected: they only read.

## Viable routes for G3

### A. Own the shell instead of reconfiguring DSH's (recommended)

Register a private executor inside an isolated scope and expose it through the
plugin's own tool, the way `KannaKuron/dsh-gitbash-shell` describes ("私有 Git
Bash 执行器实例，不注册为服务"). The plugin's own row config then carries
`enabled`, `shellPath`, and family — all ordinary config fields, all writable by
`configEditor`. Enable/disable becomes a field of *our* plugin, not surgery on
someone else's row, and `ctx.shell` is never contested.

Cost: the plugin must implement and maintain an executor, and the tool surface is
the plugin's own rather than DSH's built-in `bash`/`pwsh`.

### B. Write the profile patch directly

Import `writeFileAtomic` (`@deepseek-ai/dsh-atomic-write`) and
`reconcileProfilePatches` (`@deepseek-ai/dsh-app-boot`) and edit the `disabled`
flag ourselves. Technically feasible from Host-side plugin code.

Cost: duplicates `ConfigEditor`'s locking and rollback logic, races with HMR,
and writes a file the product considers composition — a bug here silently voids
every other row in the profile (the `bad indentation` incident in this
repository's own history is exactly that failure).

### C. Ship a profile snippet, let the user paste it

No write path at all. The card shows current state and offers a copyable YAML
block. Zero risk, poor ergonomics.

## Decision needed

Route A or B for G3. `docs/aegis/plans/2026-12-04-dsh-shell-settings.md` is
updated to record this verdict and to move G3 out of P1 until one is chosen.
