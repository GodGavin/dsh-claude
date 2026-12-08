# `dsh-shell-settings` — Design and Implementation Plan

Date: 2026-12-04
Status: design approved; V1 answered (NO) — G3 route undecided (see section 7)

## 1. Why this exists

This repository's plugin work repeatedly lost time to one class of problem: the
local shell executor could not start, and nothing in DSH said so. The concrete
failures, all observed on this machine:

| Symptom | Root cause |
| --- | --- |
| `spawn pwsh ENOENT` | No PowerShell 7; detection then falls back to the literal `"pwsh"` |
| `CreateProcessAsUserW failed (Win32 1260)` | Restricted token may not use that logon type (PowerShell 5.1 under the sandbox) |
| `couldn't create signal pipe, Win32 error 5` | Restricted token lacks the pipe rights MSYS/Git Bash needs |
| `service "shell" has been registered at <...>` | Two executors enabled at once; `ctx.shell` is a singleton |

DSH's own detection has a further gap: `candidatePwshPaths()` probes only
`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. On this machine
Windows PowerShell lives in **`v1.01`** while `v1.0` contains no executable, so
detection misses it, falls back to `"pwsh"`, and the failure surfaces as a bare
`ENOENT` with no hint about what to configure.

Nothing in the product lets a user see which executor is active, which
executable it resolved, or how to change either. `dsh-client-ui-settings-shell`
exposes only `timeoutMs` and `maxOutputBytes`.

## 2. Goals and non-goals

### Goals

- **G1** Show the active shell executor, the executable it resolves, and how that
  executable was found (configured / PATH / known directory).
- **G2** Show every detected candidate with a per-candidate usability verdict.
- **G3** Let the user enable exactly one executor (bash or pwsh).
- **G4** Let the user override the pwsh executable path, with validation.
- **G5** State plainly that only `danger-full-access` is supported.

### Non-goals

- Fixing `workspace-write` for Git Bash (`Win32 error 5`) — an upstream runner
  limitation.
- Fixing the PowerShell 5.1 restricted-token failure (`Win32 1260`).
- Replacing `ctx.shell` at runtime — it is a singleton; the executor is chosen by
  configuration.
- Adding a `bashPath` option to `dsh-bash-local`: this DSH release has no such
  field, so a bash path cannot be configured (see section 8, P2).

## 3. Verified platform facts

Everything below was read from the installed DSH, not assumed.

### 3.1 Settings cards register through a slot

`dsh-client-ui-settings-shell/lib/client.js`:

```js
const bash = new ShellCardController(ctx.configForms.get(BASH_NS))
const pwsh = new ShellCardController(ctx.configForms.get(PWSH_NS))

ctx.configForms.whileServed([BASH_NS, PWSH_NS], served =>
  ctx.slots.inject('plugins.item', () =>
    ctx.slots.register({
      name: 'plugins.item',
      id: 'shell',
      order: 40,
      label: () => t('title'),
      locale: NS,
      inject: () => (served.has('pwsh-sandbox') ? pwsh : bash).inject(),
    }, ShellCard)))
```

- The `configForms` namespace **is a plugin entry id** (`bash-sandbox`,
  `pwsh-sandbox`).
- `whileServed([...])` registers the card only while those rows are present.
- The existing card owns `plugins.item` / `id: 'shell'` / `order: 40`.

### 3.2 Configuration writes go through `configEditor`

`dsh-config-editor/lib/index.js`:

```js
var ConfigEditor = class extends Service {
  static inject = ['loader', 'profileContext']
  get documentPath() { return this.ownerContext.profileContext.patchPath }
  entries() { /* addressable profile rows with unique patch ids */ }
  async edit(entry, change) { /* lock package.json, reconcile through the Loader */ }
}
```

The composed profile mounts it as `config-editor`
(`@deepseek-ai/dsh-config-editor`), so the service is available.

`dsh-agent-default-model` uses it for a plugin's own row:

```js
const entry = this.ownerContext.fiber.entry
const saved = this.saves.then(() => editor.edit(entry, () => config))
```

### 3.3 The shell seam

- `ctx.shell` is a singleton `ShellExecutor`; concurrent providers throw
  `service "shell" has been registered at <...>`.
- `SandboxBashExecutor` and `SandboxPwshExecutor` are the two shipped providers.
- `dsh-pwsh-local` config: `pwshPath` (volatile), trusted as given.
- `dsh-bash-local` config: no path field; `execute()` is
  `this.executeArgv(spec, ['bash', '-c', spec.command])`.
- `dsh-bash-sandbox` is disabled on win32 by `dsh-base`; enabling it conflicts
  with the default pwsh provider.

## 4. Architecture

```
Client (dsh.client, platform: web)
  ctx.slots.inject('plugins.item') -> id 'shell-config', order 41
    ShellConfigCard
      useShellStatus()            <- status store
      actions -> ctx.remote.shellConfig.apply(...)

Host (lib/index.mjs)
  inject: ['shell', 'subprocess', 'configEditor', 'profileContext']
    shellConfig/inspect -> ShellStatus
    shellConfig/apply   -> { ok } | { error }
      state probe   (ctx.shell)
      path resolve  (candidates + PATH + known dirs)
      config write  (configEditor)
```

The card id and order deliberately differ from the shipped `shell` card so the
two can coexist; `whileServed` and `slots.register` will be checked for
tolerating that (section 7, V3).

## 5. Host half

### 5.1 Status contract

```ts
export interface ShellCandidate {
  kind: 'pwsh7' | 'pwsh-store' | 'powershell' | 'bash' | 'custom'
  path: string
  exists: boolean
  source: 'configured' | 'path' | 'known-dir' | 'registry'
  runnable: boolean | 'unprobed'
  detail?: string
}

export interface ShellStatus {
  executor: string                 // e.g. 'SandboxBashExecutor'
  family: 'bash' | 'pwsh' | 'unknown'
  resolvedPath: string | null
  resolvedFrom: 'config' | 'detected' | 'literal-fallback' | 'path-lookup'
  permissionMode: string
  expectedUsable: boolean
  candidates: ShellCandidate[]
  rows: {
    'bash-sandbox': { present: boolean; disabled: boolean }
    'pwsh-sandbox': { present: boolean; disabled: boolean; pwshPath?: string }
  }
}
```

### 5.2 Identifying the active executor

```ts
function currentExecutor(ctx): string {
  const shell = ctx.get('shell')
  return shell === undefined ? 'none' : (shell.constructor?.name ?? 'unknown')
}
```

Class names are preserved in the shipped bundle (`SandboxBashExecutor`,
`SandboxPwshExecutor` are literal in `lib/index.mjs`). If the name is
`Object`/`unknown` — a minifying or third-party provider — fall back to scanning
`ctx.reflect.store` symbols for the implementation whose `name` is `shell`, the
approach `dsh-agent-preset-registry`'s `serviceFor()` uses.

### 5.3 Path resolution — the part that adds value

pwsh candidates, in order:

| Source | DSH has it | This plugin |
| --- | --- | --- |
| configured `pwshPath` | yes, highest priority | yes |
| `%ProgramFiles%\PowerShell\7\pwsh.exe` | yes | yes |
| every `PATH` entry + `pwsh.exe` | yes | yes (via `ctx.subprocess.resolveExecutable`) |
| `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` | yes | yes |
| **every `WindowsPowerShell\*` directory** | **no** | **yes — covers `v1.01`** |
| registry `HKLM\SOFTWARE\Microsoft\PowerShell\1\ShellIds\Microsoft.PowerShell\Path` | no | P3 |

bash: `ctx.subprocess.resolveExecutable('bash')` only, and the UI says so — the
path is decided by `PATH` and cannot be configured in this DSH release.

### 5.4 Usability probe

```
pwsh-like: <exe> -NoLogo -NoProfile -NonInteractive -Command "exit 0"
bash:      <exe> -c "exit 0"
```

Verdict mapping:

| Raw failure | Shown to the user |
| --- | --- |
| `spawn ... ENOENT` | not installed, or not on PATH |
| `CreateProcessAsUserW failed (Win32 1260)` | the sandbox token may not use this logon type — switch to `danger-full-access` |
| `couldn't create signal pipe, Win32 error 5` | the sandbox token lacks pipe rights (Git Bash) — switch to `danger-full-access` |
| `Win32 2` | file does not exist |

### 5.5 Configuration write

```ts
async function apply(ctx, request) {
  const editor = ctx.get('configEditor')
  if (!editor) return { error: 'configEditor is unavailable in this profile' }
  const rows = editor.entries()
  if (request.enable === 'bash') {
    await editor.edit(byId(rows, 'bash-sandbox'), () => ({ disabled: false }))
    await editor.edit(byId(rows, 'pwsh-sandbox'), () => ({ disabled: true }))
  }
  // symmetric for 'pwsh'; pwshPath writes onto the pwsh row
}
```

`ConfigEditor.edit()` writes the **complete raw config** for a row, under a
`package.json` file lock, then reconciles through the Loader (hot reload).

**V1 answered: NO.** `ConfigEditor.edit()` writes only the `config` key — it
replaces `config`, deletes it when equal to the inherited layer, and removes a
row reduced to `id`+`name`. `disabled` never appears in that file at all
(`grep -c disabled` → 0). A plugin therefore cannot switch another plugin row off
through this service, so **G3 is not reachable via `configEditor`**. Evidence:
`docs/aegis/evidence/2026-12-04-shell-settings-v1-config-editor.md`.

G4 (`pwshPath`) stays reachable, because it is an ordinary schema field. Three
routes for G3 are analysed in the evidence note: A own the shell through an
isolated private executor (plugin-owned config, recommended), B write the
profile patch directly (duplicates locking, races HMR, voids the profile on a bug),
C ship a copyable snippet (no write path).

## 6. Client half

### 6.1 Registration

```ts
const NS = 'settings.shellConfig'
const inject = ['slots', 'locale', 'configForms']

ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-shell-settings: dictionaries')
ctx.effect(() => ctx.slots.inject('plugins.item', () =>
  ctx.slots.register({
    name: 'plugins.item',
    id: 'shell-config',
    order: 41,
    label: () => t('title'),
    locale: NS,
    inject: () => ({ hooks: { status: statusStore } }),
  }, ShellConfigCard)), 'dsh-shell-settings: card')
```

### 6.2 Card layout

```
Shell configuration
  Current state
    Executor        SandboxBashExecutor
    Family          bash
    Executable      C:\...\Git\usr\bin\bash.exe
    Resolved from   PATH lookup
    Permission mode danger-full-access   OK

  Notice
    Supported on danger-full-access only. Under workspace-write the sandbox
    starts children with a restricted token, and both Git Bash and Windows
    PowerShell 5.1 may fail to start.

  Executor
    ( ) Enable Bash (bash-sandbox)         current
    ( ) Enable PowerShell (pwsh-sandbox)
    Both are exclusive: ctx.shell is a singleton service.

  Executable override (pwsh only)
    [ C:\Windows\System32\WindowsPowerShell\v1.01\powershell.exe ]  [ Validate ]

  Detected candidates
    OK   C:\...\Git\usr\bin\bash.exe     PATH
    --   C:\...\PowerShell\7\pwsh.exe    not installed
    WARN C:\...\v1.01\powershell.exe     sandbox refused (1260)
                                     [ Use as default ]
```

### 6.3 States

| State | Trigger | Card |
| --- | --- | --- |
| `loading` | first mount | skeleton |
| `ready` | inspect ok | full |
| `unsupported` | `configEditor` missing | read-only with explanation |
| `error` | remote failed | error strip with retry |

## 7. Verification gates before coding P1

| # | Question | How | Consequence |
| --- | --- | --- | --- |
| V1 | Can `configEditor.edit()` write `disabled`? | read `ConfigEditor.edit` and the Loader entry shape; small isolated write test | decides G3 |
| V2 | How does a client plugin call a custom Host remote? | find the typert remote registration used by a shipped plugin | decides the client API |
| V3 | Can two `plugins.item` cards share `name` but differ in `id`? | read the slots implementation | decides whether to override or add |

V1 is being resolved first; no P1 code is written before it is answered.

## 8. Phasing

| Phase | Content | Risk | Deliverable |
| --- | --- | --- | --- |
| P0 | read-only: executor, path, candidates, mode, notice | none | usable plugin |
| P1 | `pwshPath` override + probe button (G4) | low (config write only) | reachable now |
| P2 | executor switch (G3) + own `bashPath`, as a private executor in an isolated scope | high | route A or B must be chosen first (section 12) |
| P3 | registry probing | low | better detection |

## 9. Failure modes the card must name

| Situation | Detection | Presentation |
| --- | --- | --- |
| Both executors enabled | row state | red warning: causes `service "shell" has been registered` and drags down `permission` |
| Configured path missing | `statSync` | file does not exist |
| Configured path exists but sandbox refuses | probe non-zero | show the Win32 code and suggest the mode switch |
| `bash` absent from PATH | `resolveExecutable` fails | not found, and note that bash has no path option |
| Unknown executor implementation | class-name whitelist | third-party executor, display only |

## 10. Relationship to existing plugins

| Approach | Strength | Weakness |
| --- | --- | --- |
| **this plugin** | no YAML editing; the probe result is visible | does not fix the sandbox |
| editing the profile by hand | zero cost | requires YAML; silent when detection fails |
| `KannaKuron/dsh-gitbash-shell` | private executor, no service conflict, mature | no configuration UI; Git Bash only |
| `xinspark/dsh-win-pwsh7` | installs PowerShell 7 automatically | no path override; ignores bash |

They are complementary: this plugin is the diagnosis and configuration entry
point; those two are the remediation paths.

## 11. Open questions

1. If V1 shows `disabled` is not writable, is P2 (own executor) in scope?
2. Should the plugin detect `dsh-gitbash-shell` and report that a third party
   already owns bash, instead of offering a misleading switch?
3. Package name: `dsh-shell-settings` or a scoped name?

## 12. V1 verdict and its consequence

`ConfigEditor.edit()` writes only the `config` key: it replaces `config`,
deletes it when the value equals the inherited layer, and drops a row reduced to
`id` + `name`. `disabled` appears nowhere in that implementation, so a plugin
cannot switch another plugin row off through this service.

- **G3 (enable/disable an executor) is not reachable via `configEditor`.**
- **G4 (`pwshPath`) stays reachable**, because it is an ordinary schema field and
  `edit()` writes config.
- G1/G2/G5 are read-only and unaffected.

Evidence: `docs/aegis/evidence/2026-12-04-shell-settings-v1-config-editor.md`.

### Routes for G3

| Route | Approach | Cost |
| --- | --- | --- |
| **A (recommended)** | own the shell: private executor in an isolated scope, exposed through the plugin's own tool; `enabled`/`shellPath` live in our own row config, which `configEditor` can write | implement and maintain an executor; the tool is ours, not DSH's built-in `bash`/`pwsh` |
| B | write the profile patch directly (`writeFileAtomic` + `reconcileProfilePatches`) | duplicates locking and rollback, races HMR, and a bug voids the whole profile |
| C | show a copyable YAML snippet; no write path | zero risk, poor ergonomics |

P0 and P1 proceed without waiting: neither needs G3.
