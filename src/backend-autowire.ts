/**
 * Route a Claude Code session to a third-party OpenAI-compatible gateway.
 *
 * Claude Code speaks Anthropic's Messages protocol; most in-house hubs speak
 * OpenAI's chat-completions protocol. This module owns the translation layer
 * between them: it discovers the providers the DSH profile already configures,
 * starts a loopback bridge for the chosen one, hands the CLI an
 * `ANTHROPIC_BASE_URL` pointing at that bridge, and rewrites the upstream model
 * on the way out.
 *
 * Everything here is opt-in through the Settings switch: with the runtime mode
 * on `official` no override is produced and the CLI behaves exactly as the
 * signed-in account expects.
 *
 * @module @godgavin/dsh-claude/backend-autowire
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { canonicalClaudeModelId, latestClaudeModels } from './model-catalog.ts'

/** One gateway a Claude session may be routed to. */
export interface ClaudeModelBackend {
  provider: string
  baseURL?: string
  baseURLEnv?: string
  apiKeyEnv?: string
  /** `openai-bridge` forces the local translation bridge; `anthropic` speaks the
   *  Messages protocol directly; anything else is treated as OpenAI-compatible. */
  api?: string
  smallModel?: string
  models?: string[]
  /** Read the credential from DSH's account service instead of an API key.
   *
   *  The built-in DeepSeek account authenticates with the signed-in OAuth grant,
   *  handed over in the `x-dsh-auth-token` header and only for its own inference
   *  origin. There is no environment variable and no API key to find, so a
   *  backend of this kind resolves the token per request and asks the bridge to
   *  present it. */
  auth?: 'account-token'
  /** Header carrying the account token; defaults to `x-dsh-auth-token`. */
  authHeader?: string
  /** Declared context windows, per model id.
   *
   *  The CLI reports a window for the name it was handed, and for a gateway model
   *  that name is not one it knows — so it answers with its own default and the
   *  picker shows that instead of the window the provider actually serves. The
   *  composed profile carries the real figure, so it is read here and preferred
   *  over whatever the CLI guesses. */
  contextWindows?: Record<string, number>
}

/** The configuration slice this module reads. */
export interface ClaudeBackendConfig {
  modelBackends?: ClaudeModelBackend[]
  defaultModel?: string
  defaultUpstream?: { provider: string; model: string }
}

/** The runtime mode the Settings switch stores. */
export type ClaudeRouteMode = 'official' | 'gateway'

/** What the last Claude turn actually used. */
export interface ClaudeRouteSnapshot {
  provider: string
  baseURL: string
  upstreamModel: string
  api: string
  bridge: string
  sessionModel: string
}

export interface ClaudeBridgeLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface ClaudeBridge {
  baseUrl: string
  close: () => void
}

/** Ring buffer of recent bridge activity, surfaced by the settings page so a
 *  failing turn can be read without opening the host log. */
const BRIDGE_LOG_LIMIT = 80
const bridgeEvents: string[] = []
let lastRoute: ClaudeRouteSnapshot | undefined

export function recentBridgeEvents(): readonly string[] {
  return [...bridgeEvents]
}

export function lastClaudeRoute(): ClaudeRouteSnapshot | undefined {
  return lastRoute
}

export function recordBridgeEvent(line: string): void {
  bridgeEvents.push(`${new Date().toISOString().slice(11, 19)} ${line}`)
  if (bridgeEvents.length > BRIDGE_LOG_LIMIT) bridgeEvents.splice(0, bridgeEvents.length - BRIDGE_LOG_LIMIT)
}

function pluginSettingsPath(): string {
  return dshHomePath('plugins', 'dsh-claude', 'settings.json')
}

/** Read one JSON document, tolerating every failure mode a user-editable file
 *  can produce (missing, empty, malformed). */
async function readJson(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/** The runtime mode this installation runs Claude sessions with. */
export async function readRouteMode(): Promise<ClaudeRouteMode> {
  const document = await readJson(pluginSettingsPath())
  return document.routeMode === 'official' ? 'official' : 'gateway'
}

/** Persist the runtime mode, preserving every other settings key. */
export async function writeRouteMode(mode: ClaudeRouteMode): Promise<void> {
  const path = pluginSettingsPath()
  const document = await readJson(path)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify({ ...document, routeMode: mode }, null, 2)}\n`, 'utf8')
}

/** The spelling the CLI itself accepts for `--model`.
 *
 *  Claude Code validates the model it is handed against the lineup of the
 *  signed-in account before it sends anything, so a hub name makes it fail with
 *  "There's an issue with the selected model". The bridge rewrites the upstream
 *  model anyway, so the CLI only needs a row it recognizes.
 */
export function claudeCliVisibleModel(): string {
  const row = latestClaudeModels().find(candidate => candidate.id !== 'default' && !candidate.id.startsWith('hub:'))
  return row?.value ?? 'sonnet'
}

/** The CLI spelling of a selector id, falling back to the backend rosters. */
export function resolveClaudeModelValue(config: ClaudeBackendConfig, model: string): string {
  const canonical = canonicalClaudeModelId(model)
  if (canonical !== model) return canonical
  for (const backend of config.modelBackends ?? []) {
    for (const entry of backend.models ?? []) {
      // The selector advertises an alias ("DeepSeek") while the backend roster
      // carries the upstream id ("DeepSeek-V4-Flash"); match both spellings or
      // the route silently falls through to whichever backend comes first.
      if (entry === model || claudeAliasOf(entry) === model) return entry
    }
  }
  return model
}

/** The backend responsible for one model, or `undefined` when the roster does
 *  not name it. A backend without a `models` list acts as a catch-all. */
export function findClaudeModelBackend(config: ClaudeBackendConfig, model: string): ClaudeModelBackend | undefined {
  let catchAll: ClaudeModelBackend | undefined
  // Compare the resolved spelling too: the session may hold the alias while the
  // roster holds the upstream id.
  const candidates = [model, resolveClaudeModelValue(config, model)]
  for (const backend of config.modelBackends ?? []) {
    if (backend.provider === 'claude') continue
    if (Array.isArray(backend.models) && backend.models.length > 0) {
      if (candidates.some(candidate => backend.models?.includes(candidate) === true)) return backend
    } else if (catchAll === undefined) {
      catchAll = backend
    }
  }
  return catchAll
}

/**
 * Windows learned for gateway models, keyed by model id.
 *
 * `apply()` builds the supervisor's configuration once, and at that moment the
 * Host may not have registered every adapter yet — the account provider in
 * particular. Route resolution runs before each turn and always can, so it
 * publishes what it learned here and the supervisor reads the live value instead
 * of a snapshot taken too early.
 */
const declaredWindows = new Map<string, number>()

/** Publish `contextWindows` from a backend list into the shared registry. */
export function registerDeclaredWindows(backends: readonly ClaudeModelBackend[]): void {
  for (const backend of backends) {
    for (const [model, window] of Object.entries(backend.contextWindows ?? {})) {
      if (typeof window === 'number' && window > 0) declaredWindows.set(model, window)
    }
  }
}

/** The window declared for one model by any backend seen so far. */
export function declaredContextWindow(model: string): number | undefined {
  return declaredWindows.get(model)
}

export interface ClaudeDiscovery {
  backends: ClaudeModelBackend[]
  defaultSelection?: { provider: string; model: string }
}

/**
 * Read the providers the profile already configures.
 *
 * The LLM service exposes provider ids but never their endpoints, so the
 * composed profile YAML is the honest source: it is exactly what the user
 * edited in DSH. Explicit `modelBackends` on this plugin still wins by name.
 */
export async function discoverDshBackends(): Promise<ClaudeDiscovery | undefined> {
  let parse: ((text: string) => unknown) | undefined
  try {
    const yaml = await import('yaml') as { parse: (text: string) => unknown }
    parse = yaml.parse
  } catch {
    return undefined
  }
  let profiles: string[]
  try {
    profiles = await readdir(dshHomePath('profiles'))
  } catch {
    return undefined
  }
  const backends: ClaudeModelBackend[] = []
  const seen = new Set<string>()
  // The built-in DeepSeek account is not in any profile file: DSH mounts it from
  // its own bundle and authenticates with the signed-in grant. It is still a
  // provider a Claude session may route to, so it is added explicitly. Its roster
  // and windows are filled from the Host later (see withAccountModels).
  seen.add(DEEPSEEK_ACCOUNT_PROVIDER)
  backends.push({
    provider: DEEPSEEK_ACCOUNT_PROVIDER,
    baseURL: `${DEEPSEEK_ACCOUNT_ORIGIN}/anthropic`,
    api: 'anthropic',
    auth: 'account-token',
    authHeader: 'x-dsh-auth-token',
  })
  let defaultSelection: ClaudeDiscovery['defaultSelection']

  /** Fold one declaration into the list, keeping what an earlier pass learned. */
  const remember = (candidate: ClaudeModelBackend): void => {
    if (typeof candidate?.provider !== 'string' || candidate.provider === '') return
    const index = backends.findIndex(backend => backend.provider === candidate.provider)
    if (index === -1) {
      seen.add(candidate.provider)
      backends.push(candidate)
      return
    }
    const kept = backends[index]!
    const merged: ClaudeModelBackend = { ...candidate, ...kept }
    // Fields the richer pass supplied win over a bare repeat of the name.
    if (kept.contextWindows === undefined && candidate.contextWindows !== undefined) merged.contextWindows = candidate.contextWindows
    if ((kept.models === undefined || kept.models.length === 0) && candidate.models !== undefined) merged.models = candidate.models
    if (kept.apiKeyEnv === undefined && candidate.apiKeyEnv !== undefined) merged.apiKeyEnv = candidate.apiKeyEnv
    backends[index] = merged
  }

  for (const profile of profiles) {
    for (const file of ['cordis.patch.yml', 'cordis.yml']) {
      let rows: unknown
      try {
        rows = parse(await readFile(join(dshHomePath('profiles'), profile, file), 'utf8'))
      } catch {
        continue
      }
      if (!Array.isArray(rows)) continue
      const entries = rows.filter((row): row is { id?: unknown; config?: unknown } =>
        row !== null && typeof row === 'object')
      const configOf = (row: { config?: unknown }): Record<string, unknown> =>
        (row.config ?? {}) as Record<string, unknown>

      // Providers first: their rows carry each model's declared context window,
      // while a `modelBackends` entry often repeats only the endpoint. Reading
      // the latter first would claim the name and drop the windows.
      for (const row of entries) {
        const providers = configOf(row).providers
        if (providers === null || typeof providers !== 'object') continue
        for (const [id, value] of Object.entries(providers as Record<string, unknown>)) {
          if (seen.has(id) || value === null || typeof value !== 'object') continue
          const provider = value as { baseURL?: unknown; apiKeyEnv?: unknown; models?: unknown }
          if (typeof provider.baseURL !== 'string' || provider.baseURL === '') continue
          const modelEntries = Array.isArray(provider.models) ? provider.models : []
          const models = modelEntries
            .map(entry => (typeof entry === 'string' ? entry : (entry as { id?: unknown } | null)?.id))
            .filter((entry): entry is string => typeof entry === 'string' && entry !== '')
          const contextWindows: Record<string, number> = {}
          for (const entry of modelEntries) {
            if (entry === null || typeof entry !== 'object') continue
            const declared = entry as { id?: unknown; contextWindow?: unknown }
            if (typeof declared.id !== 'string' || declared.id === '') continue
            if (typeof declared.contextWindow !== 'number' || declared.contextWindow <= 0) continue
            contextWindows[declared.id] = declared.contextWindow
          }
          seen.add(id)
          backends.push({
            provider: id,
            baseURL: provider.baseURL,
            apiKeyEnv: typeof provider.apiKeyEnv === 'string' ? provider.apiKeyEnv : '',
            api: 'openai-bridge',
            models,
            ...(Object.keys(contextWindows).length === 0 ? {} : { contextWindows }),
          })
        }
      }
      for (const row of entries) {
        for (const backend of Array.isArray(configOf(row).modelBackends) ? configOf(row).modelBackends as unknown[] : []) {
          remember(backend as ClaudeModelBackend)
        }
        const config = configOf(row)
        if (row.id === 'agent-default-model' && typeof config.provider === 'string' && typeof config.model === 'string') {
          defaultSelection = { provider: config.provider, model: config.model }
        }
      }
    }
  }
  return { backends, ...(defaultSelection === undefined ? {} : { defaultSelection }) }
}

const ANTHROPIC_APIS = new Set(['anthropic', 'messages', 'anthropic-messages', 'anthropic-completions', 'claude', 'claude-messages'])
const OPENAI_APIS = new Set(['openai', 'openai-chat', 'openai-completions', 'chat-completions'])

/** The built-in account provider's id and the origin its grant is valid for. */
const DEEPSEEK_ACCOUNT_PROVIDER = 'deepseek-account'
const DEEPSEEK_ACCOUNT_ORIGIN = 'https://api.deepseek.com'

function isAnthropicApi(api: string | undefined): boolean {
  const value = typeof api === 'string' ? api.trim().toLowerCase() : ''
  return ANTHROPIC_APIS.has(value)
}

/** Whether a configured `api` names the Anthropic protocol at all (either
 *  family), so an unrecognised value can be treated as OpenAI-compatible. */
function claudeBackendApiFamily(api: string | undefined): 'anthropic' | 'openai' | 'unknown' {
  const value = typeof api === 'string' ? api.trim().toLowerCase() : ''
  if (ANTHROPIC_APIS.has(value)) return 'anthropic'
  if (OPENAI_APIS.has(value)) return 'openai'
  return 'unknown'
}

/**
 * The alias a CLI id is advertised under in the selector.
 *
 * `DeepSeek-V4-Flash` -> `DeepSeek`, `GLM-5.3-Flash` -> `GLM`. The catalog uses
 * the same rule, so a session holding the alias still matches the roster entry
 * that spells the full upstream id.
 */
function claudeAliasOf(value: string): string {
  const wide = /\[1m\]/iu.test(value)
  const bare = value.replace(/\[1m\]/iu, '').replace(/^claude-/iu, '')
  const family = bare.split('-').find(segment => !/^\d+$/u.test(segment)) ?? bare
  return wide ? `${family}[1m]` : family
}

/**
 * Whether an OpenAI-protocol gateway also answers the Anthropic Messages path.
 *
 * Many gateways speak both. Answering natively means the turn can skip the local
 * bridge entirely, which is both faster and closer to what the CLI expects.
 * 404/405/501 clearly say "not Anthropic"; an auth, rate-limit or validation
 * error proves the protocol was understood. An unreachable probe assumes
 * Anthropic so a known-good gateway is never masked by a flaky probe.
 */
async function claudeProbeAnthropic(baseURL: string, key: string | undefined, model: string): Promise<boolean> {
  const endpoint = `${baseURL.replace(/\/+$/, '')}/messages`
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, 5_000)
    timer.unref?.()
    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(key === undefined ? {} : { authorization: `Bearer ${key}`, 'x-api-key': key }),
        },
        body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) return false
    const text = await response.text()
    if (response.status >= 200 && response.status < 300) return true
    if (text !== '' && (/anthropic|messages api/iu.test(text) || /"type"\s*:\s*"error"/u.test(text))) return true
    return false
  } catch {
    return true
  }
}

/** The inherited process environment with undefined entries dropped.
 *
 *  `Options.env` replaces the child environment rather than merging into it, so
 *  every override set handed to the CLI must carry the process environment or
 *  the CLI starts without PATH and cannot run its own shell. */
function inheritedEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
}

function claudeEnvFromBackend(baseURL: string, key: string, model: string, smallModel: string): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: baseURL,
    // A custom base URL is only treated as authenticated when an API key is
    // present; an AUTH_TOKEN alone leaves the CLI in oauth mode and it refuses
    // the foreign host with "Not logged in · Please run /login".
    ANTHROPIC_API_KEY: key,
    ANTHROPIC_AUTH_TOKEN: key,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: smallModel === '' ? model : smallModel,
    // Without a home directory the CLI cannot read ~/.claude.json and reports
    // "Not logged in" even though the account is signed in.
    ...(process.env.HOME === undefined ? { HOME: homedir() } : {}),
    ...(process.env.USERPROFILE === undefined ? { USERPROFILE: homedir() } : {}),
  }
}

/**
 * Read one reference out of DSH's own credentials document.
 *
 * `ctx.credentials` is an optional seam: a Host that does not mount
 * `dsh-credentials-local` still keeps the same references in
 * `$DSH_HOME/.credentials.yaml`, and that file is what the user actually edited
 * in Settings. Without this fallback key resolution degrades to
 * `process.env` — which never holds a stored reference — so every gateway route
 * silently disappears and the CLI runs in official mode, answering
 * "Not logged in" and refusing every command.
 *
 * @param name - the reference to look up (`NUCTECHAI_API_KEY`).
 * @returns the stored value, or undefined when the document or the key is absent.
 */
export async function readCredentialRef(name: string): Promise<string | undefined> {
  try {
    const text = await readFile(dshHomePath('.credentials.yaml'), 'utf8')
    // Parsed with the YAML reader rather than by hand: the document is
    // user-edited, so quoting and comments must not defeat the lookup.
    const yaml = await import('yaml') as { parse: (input: string) => unknown }
    const document = yaml.parse(text) as { refs?: Record<string, unknown> } | null
    const value = document?.refs?.[name]
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the signed-in account token DSH holds for one inference origin.
 *
 * The account service hands the grant over only for its own origin, which is
 * why the caller passes the real upstream URL rather than the local bridge. An
 * unsigned or rejected account yields undefined and the route stays on the
 * provider DSH already serves.
 *
 * @param ctx - context providing the optional account service.
 * @param origin - the destination the token will be presented to.
 * @returns the token, or undefined when no account authorizes that origin.
 */
async function resolveAccountToken(ctx: unknown, origin: string): Promise<string | undefined> {
  try {
    const account = (ctx as { get?: (name: string) => unknown } | undefined)?.get?.('deepseekAccount') as
      | { resolveToken?: (url: string) => Promise<string | undefined> }
      | undefined
    if (account === undefined || typeof account.resolveToken !== 'function') return undefined
    const token = await account.resolveToken(origin)
    return typeof token === 'string' && token !== '' ? token : undefined
  } catch {
    return undefined
  }
}

/** Resolve one credential reference through the Host first, then the ambient
 *  environment. A credential store that never answers must not wedge a turn. */
async function resolveBackendKey(ctx: unknown, apiKeyEnv: string | undefined): Promise<string | undefined> {
  if (typeof apiKeyEnv !== 'string' || apiKeyEnv === '') return undefined
  try {
    const credentials = (ctx as { get?: (name: string) => unknown } | undefined)?.get?.('credentials') as
      | { resolve?: (name: string) => Promise<{ value?: unknown } | undefined> }
      | undefined
    if (credentials !== undefined && typeof credentials.resolve === 'function') {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<undefined>(resolve => {
        timer = setTimeout(() => { resolve(undefined) }, 4000)
        timer.unref?.()
      })
      const hit = await Promise.race([credentials.resolve(apiKeyEnv), timeout])
      if (timer !== undefined) clearTimeout(timer)
      const value = hit?.value
      if (typeof value === 'string' && value !== '') return value
    }
  } catch {
    /* Optional seam; fall through to the stored references below. */
  }
  // The Host's own document before the ambient environment: a stored reference
  // lives here, and on a Host without the credentials plugin this is the only
  // place it can be read from.
  const stored = await readCredentialRef(apiKeyEnv)
  if (stored !== undefined) return stored
  const value = process.env[apiKeyEnv]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/* ------------------------------- translation ------------------------------ */

interface OpenAiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_call_id?: string
  tool_calls?: OpenAiToolCall[]
}

interface OpenAiBody {
  model: string
  messages: OpenAiMessage[]
  stream?: boolean
  max_tokens?: number
  temperature?: number
  tools?: unknown[]
}

interface AnthropicBlock {
  type: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: unknown
}

interface AnthropicPayload {
  model?: string
  system?: unknown
  messages?: Array<{ role: string; content: unknown }>
  tools?: Array<{ name?: string; description?: string; input_schema?: unknown }>
  max_tokens?: number
  temperature?: number
  stream?: boolean
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (block !== null && typeof block === 'object' && (block as AnthropicBlock).type === 'text'
      ? ((block as AnthropicBlock).text ?? '')
      : ''))
    .join('')
}

function translateToOpenAi(payload: AnthropicPayload): OpenAiBody {
  const messages: OpenAiMessage[] = []
  const system = textOf(payload.system)
  if (system !== '') messages.push({ role: 'system', content: system })
  for (const message of payload.messages ?? []) {
    const blocks = Array.isArray(message.content) ? message.content as AnthropicBlock[] : undefined
    if (message.role === 'assistant') {
      const calls = (blocks ?? [])
        .filter(block => block.type === 'tool_use')
        .map(block => ({
          id: block.id ?? randomUUID(),
          type: 'function' as const,
          function: { name: block.name ?? '', arguments: JSON.stringify(block.input ?? {}) },
        }))
      messages.push({
        role: 'assistant',
        content: textOf(message.content),
        ...(calls.length === 0 ? {} : { tool_calls: calls }),
      })
      continue
    }
    if (blocks !== undefined && blocks.some(block => block.type === 'tool_result')) {
      for (const block of blocks.filter(candidate => candidate.type === 'tool_result')) {
        messages.push({ role: 'tool', tool_call_id: block.tool_use_id ?? '', content: textOf(block.content) })
      }
      const remaining = textOf(message.content)
      if (remaining !== '') messages.push({ role: 'user', content: remaining })
      continue
    }
    messages.push({ role: 'user', content: textOf(message.content) })
  }
  const tools = payload.tools
  return {
    model: payload.model ?? '',
    messages,
    ...(payload.stream === true ? { stream: true } : {}),
    ...(typeof payload.max_tokens === 'number' ? { max_tokens: payload.max_tokens } : {}),
    ...(typeof payload.temperature === 'number' ? { temperature: payload.temperature } : {}),
    ...(Array.isArray(tools) && tools.length > 0
      ? {
          tools: tools.map(tool => ({
            type: 'function',
            function: {
              name: tool.name ?? '',
              description: tool.description ?? '',
              parameters: tool.input_schema ?? { type: 'object', properties: {} },
            },
          })),
        }
      : {}),
  }
}

function responseFromOpenAi(body: Record<string, unknown>, model: string): Record<string, unknown> {
  const choice = (Array.isArray(body.choices) ? body.choices[0] : undefined) as
    | { message?: { content?: unknown; tool_calls?: OpenAiToolCall[] }; finish_reason?: string }
    | undefined
  const content: AnthropicBlock[] = []
  const text = typeof choice?.message?.content === 'string' ? choice.message.content : ''
  if (text !== '') content.push({ type: 'text', text })
  for (const call of choice?.message?.tool_calls ?? []) {
    let input: unknown = {}
    try {
      input = JSON.parse(call.function.arguments) as unknown
    } catch {
      input = {}
    }
    content.push({ type: 'tool_use', id: call.id, name: call.function.name, input })
  }
  const finish = choice?.finish_reason
  const usage = body.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined
  return {
    id: typeof body.id === 'string' ? body.id : `msg_${randomUUID()}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: usage?.prompt_tokens ?? 0, output_tokens: usage?.completion_tokens ?? 0 },
  }
}

interface OpenAiStreamEvent {
  choices?: Array<{
    delta?: {
      content?: unknown
      tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>
    }
    finish_reason?: string
  }>
  usage?: { completion_tokens?: number }
}

async function translateStream(stream: AsyncIterable<Uint8Array>, emit: (chunk: string) => void): Promise<void> {
  const messageId = `msg_${randomUUID()}`
  let nextBlock = 0
  let textIndex = -1
  const toolIndices = new Map<number, number>()
  let finish: string | undefined
  let outputTokens = 0
  emit(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model: '', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`)
  let buffer = ''
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let at = buffer.indexOf('\n')
    while (at !== -1) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      at = buffer.indexOf('\n')
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '' || data === '[DONE]') continue
      let event: OpenAiStreamEvent
      try {
        event = JSON.parse(data) as OpenAiStreamEvent
      } catch {
        continue
      }
      const choice = event.choices?.[0]
      const completion = event.usage?.completion_tokens
      if (completion !== undefined) outputTokens = completion
      if (choice?.finish_reason !== undefined) finish = choice.finish_reason
      const delta = choice?.delta ?? {}
      if (typeof delta.content === 'string' && delta.content !== '') {
        if (textIndex === -1) {
          textIndex = nextBlock++
          emit(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } })}\n\n`)
        }
        emit(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: delta.content } })}\n\n`)
      }
      for (const toolDelta of delta.tool_calls ?? []) {
        const toolIndex = toolDelta.index ?? 0
        let block = toolIndices.get(toolIndex)
        if (block === undefined) {
          block = nextBlock++
          toolIndices.set(toolIndex, block)
          emit(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: block, content_block: { type: 'tool_use', id: toolDelta.id ?? `toolu_${toolIndex}`, name: toolDelta.function?.name ?? '', input: {} } })}\n\n`)
        }
        const partial = toolDelta.function?.arguments ?? ''
        if (partial !== '') emit(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: block, delta: { type: 'input_json_delta', partial_json: partial } })}\n\n`)
      }
    }
  }
  if (textIndex !== -1) emit(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: textIndex })}\n\n`)
  for (const block of toolIndices.values()) emit(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: block })}\n\n`)
  emit(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: finish === 'tool_calls' ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn', stop_sequence: null }, usage: { output_tokens: outputTokens } })}\n\n`)
  emit(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
}

/* --------------------------------- bridge --------------------------------- */

/**
 * Serve the Anthropic Messages surface the CLI expects and forward it to an
 * OpenAI-compatible hub.
 *
 * Two things make the CLI give up silently when they are wrong, so both are
 * answered explicitly here: the pre-flight probe (`HEAD /`, `GET /v1/models` —
 * a 404 reads as "not logged in") and the token-count request it issues before
 * a turn (a 404 abandons the turn with no output at all).
 */
export function startClaudeOpenAiBridge(
  targetBaseURL: string,
  key: string,
  logger: ClaudeBridgeLogger | undefined,
  forcedModel: string,
  /** Header the upstream expects for this credential, plus whether the value is
   *  an API key (sent as a bearer) or an account token (sent verbatim). */
  auth: { header: string; scheme: 'bearer' | 'raw' } = { header: 'authorization', scheme: 'bearer' },
): Promise<ClaudeBridge> {
  const chatEndpoint = `${targetBaseURL.replace(/\/+$/, '')}/chat/completions`
  const server: Server = createServer((request, response) => {
    void (async () => {
      try {
        const url = request.url ?? ''
        recordBridgeEvent(`${request.method ?? '?'} ${url}`)
        logger?.info?.(`dsh-claude: bridge ${request.method ?? '?'} ${url}`)

        if (request.method === 'POST' && /\/v1\/messages\/count_tokens(?:\?|$)/u.test(url)) {
          let raw = ''
          for await (const chunk of request) raw += chunk
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ input_tokens: Math.max(1, Math.ceil(raw.length / 4)) }))
          return
        }

        if (request.method !== 'POST') {
          const headers = {
            'content-type': 'application/json',
            'request-id': randomUUID(),
            'anthropic-organization-id': '00000000-0000-0000-0000-000000000000',
          }
          if (/\/v1\/models(?:\?|$)/u.test(url)) {
            const ids = latestClaudeModels()
              .map(row => row.value ?? row.id)
              .filter((id): id is string => typeof id === 'string' && id !== 'default' && !id.startsWith('hub:'))
            const data = (ids.length === 0 ? ['sonnet'] : ids).map(id => ({
              type: 'model',
              id,
              display_name: id,
              created_at: '2024-01-01T00:00:00Z',
            }))
            response.writeHead(200, headers)
            response.end(JSON.stringify({ data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null }))
            return
          }
          response.writeHead(200, headers)
          response.end(JSON.stringify({ ok: true, data: [] }))
          return
        }

        if (!/\/v1\/messages(?:\?|$)/u.test(url)) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'dsh-claude bridge serves only POST /v1/messages' } }))
          return
        }

        let raw = ''
        for await (const chunk of request) raw += chunk
        let payload: AnthropicPayload
        try {
          payload = JSON.parse(raw) as AnthropicPayload
        } catch {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'malformed JSON body' } }))
          return
        }

        const openAiBody = translateToOpenAi(payload)
        if (forcedModel !== '') openAiBody.model = forcedModel
        const tools = openAiBody.tools?.length ?? 0
        recordBridgeEvent(`request model=${openAiBody.model} stream=${openAiBody.stream === true} messages=${openAiBody.messages.length} tools=${tools}`)
        logger?.info?.(`dsh-claude: bridge request model=${openAiBody.model} stream=${openAiBody.stream === true} messages=${openAiBody.messages.length} tools=${tools}`)

        const authHeaders: Record<string, string> = key === ''
          ? {}
          : auth.scheme === 'raw'
            ? { [auth.header]: key }
            : { [auth.header]: `Bearer ${key}` }
        const upstream = await fetch(chatEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders },
          body: JSON.stringify(openAiBody),
        })

        if (openAiBody.stream === true) {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
          if (!upstream.ok || upstream.body === null) {
            const detail = await upstream.text().catch(() => '')
            recordBridgeEvent(`upstream ${upstream.status}`)
            logger?.warn?.(`dsh-claude: bridge upstream ${upstream.status} for ${chatEndpoint}: ${detail.slice(0, 500)}`)
            response.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: `bridge upstream ${upstream.status}: ${detail.slice(0, 300)}` } })}\n\n`)
            response.end()
            return
          }
          let events = 0
          const startedAt = Date.now()
          await translateStream(upstream.body as unknown as AsyncIterable<Uint8Array>, chunk => {
            events += 1
            if (!response.destroyed && !response.writableEnded) response.write(chunk)
          })
          const elapsed = Date.now() - startedAt
          recordBridgeEvent(`stream finished events=${events} in ${elapsed}ms`)
          logger?.info?.(`dsh-claude: bridge stream finished events=${events} in ${elapsed}ms`)
          response.end()
          return
        }

        const text = await upstream.text()
        let parsed: Record<string, unknown> | undefined
        try {
          parsed = JSON.parse(text) as Record<string, unknown>
        } catch {
          parsed = undefined
        }
        if (!upstream.ok || parsed === undefined) {
          recordBridgeEvent(`upstream ${upstream.status}`)
          logger?.warn?.(`dsh-claude: bridge upstream ${upstream.status} for ${chatEndpoint}: ${text.slice(0, 500)}`)
          response.writeHead(502, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ type: 'error', error: { type: 'upstream_error', message: `bridge upstream ${upstream.status}: ${text.slice(0, 300)}` } }))
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(responseFromOpenAi(parsed, payload.model ?? forcedModel)))
      } catch (error) {
        if (response.destroyed || response.writableEnded) return
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: error instanceof Error ? error.message : String(error) } }))
      }
    })()
  })

  return new Promise<ClaudeBridge>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('dsh-claude: the local openai bridge did not start listening within 5s')) }, 5000)
    timer.unref?.()
    server.once('listening', () => {
      clearTimeout(timer)
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => {
          try { server.closeAllConnections?.() } catch {}
          try { server.close() } catch {}
        },
      })
    })
    server.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    // Without this the server is only constructed: 'listening' never fires and
    // every turn waits forever for a base URL that is never handed to the CLI.
    server.listen(0, '127.0.0.1')
  })
}

/* -------------------------------- routing --------------------------------- */

export interface ClaudeSessionEnvResult {
  env: Record<string, string>
  route: ClaudeRouteSnapshot
}

/**
 * Resolve the environment one Claude session's CLI must run with.
 *
 * `undefined` means "no override": official mode, or nothing configured. The
 * gateway is re-discovered on every entry creation so a provider added later is
 * routable without restarting DSH.
 */
/**
 * Fill an account backend's roster and declared windows from the Host.
 *
 * The account catalogue is served by DSH and changes with the release, so it
 * cannot be tabulated here. Two things depend on it: routing needs the model ids
 * to match by name, and the selector needs each model's window — the listing
 * carries no window, only `resolveModelInfo` does, and the CLI's own report is
 * for a name it knows, which a gateway model's name is not.
 *
 * @param ctx - context providing the optional `llm` service.
 * @param backend - a backend that may need its roster filled in.
 * @returns the backend enriched, or unchanged when it is not an account backend
 *   or the Host cannot answer.
 */
export async function withAccountModels(ctx: unknown, backend: ClaudeModelBackend): Promise<ClaudeModelBackend> {
  if (backend.auth !== 'account-token' || (backend.models?.length ?? 0) > 0) return backend
  try {
    const llm = (ctx as { get?: (name: string) => unknown } | undefined)?.get?.('llm') as
      | {
        listModels?: (provider: string) => Promise<readonly { id: string }[]>
        resolveModelInfo?: (
          provider: string,
          model: string,
          signal?: AbortSignal,
        ) => Promise<{ context?: { contextWindow?: number } } | undefined>
      }
      | undefined
    const listed = await llm?.listModels?.(backend.provider)
    const models = (listed ?? []).map(model => model.id).filter(id => typeof id === 'string' && id !== '')
    if (models.length === 0) return backend
    const contextWindows: Record<string, number> = {}
    for (const id of models) {
      try {
        const info = await llm?.resolveModelInfo?.(backend.provider, id)
        const window = info?.context?.contextWindow
        if (typeof window === 'number' && window > 0) contextWindows[id] = window
      } catch {
        /* A model that will not resolve simply has no declared window. */
      }
    }
    return {
      ...backend,
      models,
      ...(Object.keys(contextWindows).length === 0 ? {} : { contextWindows }),
    }
  } catch {
    return backend
  }
}

/**
 * Merge an explicit backend list with the discovered one.
 *
 * An explicit entry wins by name, but only for the fields it states: the
 * profile's own provider row is where each model's context window is written,
 * and an explicit entry that lists the same models without repeating that number
 * must not erase it — the selector would then have no window to show.
 *
 * @param ctx - context providing the optional `llm` service.
 * @param explicit - this plugin's configured backends.
 * @param discovered - backends read (and enriched) from the profile.
 * @returns the ordered backend list the session actually routes against.
 */
export async function mergeClaudeBackends(
  ctx: unknown,
  explicit: readonly ClaudeModelBackend[],
  discovered: readonly ClaudeModelBackend[],
): Promise<ClaudeModelBackend[]> {
  const enriched = await Promise.all(discovered.map(backend => withAccountModels(ctx, backend)))
  const explicitProviders = new Set(explicit.map(backend => backend.provider))
  const byProvider = new Map(enriched.map(backend => [backend.provider, backend]))
  const mergedExplicit = explicit.map(backend => {
    const found = byProvider.get(backend.provider)
    if (found === undefined) return backend
    // The roster belongs to the user's own DSH configuration, so the live list
    // wins. An explicit entry supplies the endpoint, the credential and the
    // protocol; it does not get to pin which models that endpoint serves --
    // pinning is what made a model added in DSH unreachable through this gateway
    // until someone edited the profile by hand, and a model deleted there stay
    // routable. The explicit list is used only when discovery found no models at
    // all, which is the case for a route whose provider row this plugin cannot
    // read.
    const models = found.models !== undefined && found.models.length > 0 ? found.models : backend.models
    const contextWindows = found.contextWindows ?? backend.contextWindows
    return {
      ...backend,
      ...(models === undefined ? {} : { models }),
      ...(contextWindows === undefined ? {} : { contextWindows }),
    }
  })
  const merged = [...mergedExplicit, ...enriched.filter(backend => !explicitProviders.has(backend.provider))]
  registerDeclaredWindows(merged)
  return merged
}

export async function resolveClaudeSessionEnv(
  ctx: unknown,
  config: ClaudeBackendConfig,
  model: string,
  logger: ClaudeBridgeLogger | undefined,
  lifetime: AbortController,
): Promise<ClaudeSessionEnvResult | undefined> {
  if (await readRouteMode() !== 'gateway') return undefined

  const discovered = await discoverDshBackends().catch(() => undefined)
  const explicit = config.modelBackends ?? []
  const explicitProviders = new Set(explicit.map(backend => backend.provider))

  // Discovery enrichment and the explicit/discovered merge live in one place so
  // apply() and route resolution cannot drift apart.
  const liveBackends = await mergeClaudeBackends(ctx, explicit, discovered?.backends ?? [])
  const liveConfig: ClaudeBackendConfig = {
    ...config,
    modelBackends: liveBackends,
    ...(discovered?.defaultSelection === undefined ? {} : { defaultUpstream: discovered.defaultSelection }),
  }

  const cliModel = resolveClaudeModelValue(liveConfig, model)
  const matched = findClaudeModelBackend(liveConfig, cliModel)
  // Never fall back to an unrelated backend. A model this roster does not name
  // belongs to a provider DSH serves itself — the built-in DeepSeek account most
  // of all — and redirecting it to whichever gateway happens to be first sends
  // the user's tokens to the wrong upstream: they see an answer, while their own
  // account records no call at all. Returning undefined leaves the CLI on that
  // provider's official route.
  const backend = matched
  if (backend === undefined) {
    logger?.warn?.(
      `dsh-claude: no modelBackend matches claude model "${model}" -> "${cliModel}"; `
      + 'leaving the route to the provider DSH already serves it from',
    )
    return undefined
  }

  const defaultUpstream = liveConfig.defaultUpstream
  const upstreamModel = matched !== undefined
    ? cliModel
    : defaultUpstream !== undefined && defaultUpstream.provider === backend.provider
      ? defaultUpstream.model
      : backend.models?.[0] ?? cliModel

  // An account-authenticated backend names no endpoint and no key: the token is
  // the signed-in grant and the endpoint is the account's own inference host.
  const accountAuth = backend.auth === 'account-token'
  const accountOrigin = DEEPSEEK_ACCOUNT_ORIGIN
  const baseURL = accountAuth
    ? backend.baseURL !== undefined && backend.baseURL !== ''
      ? backend.baseURL
      : `${accountOrigin}/anthropic`
    : backend.baseURL !== undefined && backend.baseURL !== ''
      ? backend.baseURL
      : backend.baseURLEnv !== undefined && backend.baseURLEnv !== ''
        ? process.env[backend.baseURLEnv]
        : undefined
  if (typeof baseURL !== 'string' || baseURL === '') {
    logger?.warn?.(
      `dsh-claude: no baseURL for claude model "${cliModel}" (from "${model}"); `
      + `add a modelBackends entry (baseURLEnv ${backend.baseURLEnv === undefined || backend.baseURLEnv === '' ? 'not set' : backend.baseURLEnv})`,
    )
    return undefined
  }

  const apiKeyEnv = backend.apiKeyEnv ?? ''
  const key = accountAuth
    ? await resolveAccountToken(ctx, accountOrigin)
    : await resolveBackendKey(ctx, apiKeyEnv)
  if (key === undefined) {
    logger?.warn?.(
      accountAuth
        ? `dsh-claude: the signed-in account does not authorize ${accountOrigin} for claude model "${cliModel}"; leaving the route to DSH`
        : `dsh-claude: credential for claude model "${cliModel}" (from "${model}") unresolved (apiKeyEnv="${apiKeyEnv}"); running without a backend override`,
    )
    return undefined
  }

  // A gateway that speaks the Anthropic protocol natively needs no local
  // translation: point the CLI straight at it. `openai-bridge` is an explicit
  // request to force the bridge, so it always wins over both checks.
  const forced = backend.api === 'openai-bridge'
  const family = claudeBackendApiFamily(backend.api)
  // An account backend speaks the Anthropic protocol natively, so it is reached
  // directly — the OpenAI bridge would post to /chat/completions, which that
  // endpoint does not serve. Its credential is the account grant, carried in a
  // header of its own; the SDK forwards `ANTHROPIC_CUSTOM_HEADERS` verbatim, so
  // that is how the grant reaches the origin it belongs to.
  if (accountAuth) {
    const headerName = backend.authHeader ?? 'x-dsh-auth-token'
    logger?.info?.(`dsh-claude: auto-backend ${model} -> account anthropic @ ${baseURL}`)
    const route: ClaudeRouteSnapshot = {
      provider: backend.provider,
      baseURL,
      upstreamModel,
      api: backend.api ?? '',
      bridge: baseURL,
      sessionModel: model,
    }
    lastRoute = route
    // Built explicitly rather than through claudeEnvFromBackend: that helper
    // always writes the credential into ANTHROPIC_API_KEY, and an account grant
    // is not an API key — presenting it as one is what the CLI rejects. The grant
    // travels in its own header instead.
    return {
      env: {
        ...inheritedEnv(),
        ANTHROPIC_BASE_URL: baseURL,
        ANTHROPIC_MODEL: upstreamModel,
        ANTHROPIC_SMALL_FAST_MODEL: backend.smallModel === undefined || backend.smallModel === '' ? upstreamModel : backend.smallModel,
        // A placeholder is required, not cosmetic: with no key at all the CLI
        // runs its OAuth check before building the request and answers
        // "Not logged in · Please run /login" without ever sending it, so the
        // custom header below would never leave the process. The origin ignores
        // this value — the account grant is what authorises the call — so a
        // literal placeholder is the correct thing to hand it.
        ANTHROPIC_API_KEY: 'dsh-account-token',
        ANTHROPIC_CUSTOM_HEADERS: `${headerName}: ${key}`,
        ...(process.env.HOME === undefined ? { HOME: homedir() } : {}),
        ...(process.env.USERPROFILE === undefined ? { USERPROFILE: homedir() } : {}),
      },
      route,
    }
  }

  if (!forced && family === 'anthropic') {
    logger?.info?.(`dsh-claude: auto-backend ${model} -> direct anthropic @ ${baseURL}`)
    const route: ClaudeRouteSnapshot = {
      provider: backend.provider,
      baseURL,
      upstreamModel,
      api: backend.api ?? '',
      bridge: baseURL,
      sessionModel: model,
    }
    lastRoute = route
    return {
      env: { ...inheritedEnv(), ...claudeEnvFromBackend(baseURL, key, upstreamModel, backend.smallModel ?? '') },
      route,
    }
  }
  if (!forced && await claudeProbeAnthropic(baseURL, key, upstreamModel)) {
    logger?.info?.(`dsh-claude: auto-backend ${model} -> direct anthropic @ ${baseURL} (probe ok)`)
    const route: ClaudeRouteSnapshot = {
      provider: backend.provider,
      baseURL,
      upstreamModel,
      api: backend.api ?? '',
      bridge: baseURL,
      sessionModel: model,
    }
    lastRoute = route
    return {
      env: { ...inheritedEnv(), ...claudeEnvFromBackend(baseURL, key, upstreamModel, backend.smallModel ?? '') },
      route,
    }
  }

  const bridge = await startClaudeOpenAiBridge(
    baseURL,
    key,
    logger,
    upstreamModel,
    { header: 'authorization', scheme: 'bearer' },
  )
  lifetime.signal.addEventListener('abort', bridge.close, { once: true })
  const route: ClaudeRouteSnapshot = {
    provider: backend.provider,
    baseURL,
    upstreamModel,
    api: backend.api ?? '',
    bridge: bridge.baseUrl,
    sessionModel: model,
  }
  lastRoute = route
  recordBridgeEvent(`route ${backend.provider} @ ${baseURL} -> ${upstreamModel} via ${bridge.baseUrl}`)
  logger?.info?.(`dsh-claude: auto-backend ${model} -> openai @ ${baseURL} bridged via ${bridge.baseUrl}${forced ? ' (forced)' : ''}`)

  const cliVisible = claudeCliVisibleModel()
  return { env: { ...inheritedEnv(), ...claudeEnvFromBackend(bridge.baseUrl, key, cliVisible, cliVisible) }, route }
}

/** Where the CLI stores its own settings; a non-empty `env` there silently
 *  overrides everything this plugin injects. */
export function claudeUserSettingsPath(): string {
  return join(homedir(), '.claude', 'settings.json')
}

/** Env keys the CLI's own settings file must not pin.
 *
 *  A `~/.claude/settings.json` that carries these (a common leftover from
 *  configuring the CLI by hand) overrides every value this plugin injects per
 *  session, which surfaces as `502 Bad Gateway` or `Not logged in` with no
 *  hint that the file is at fault. The plugin owns the route, so the keys are
 *  removed on sight — after backing the file up. */
const CONFLICTING_CLAUDE_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
] as const

export interface ClaudeEnvNeutralization {
  /** Keys removed from the file. */
  removed: string[]
  /** Where the untouched original was written, when anything was removed. */
  backup?: string
}

/**
 * Strip the route-defining `ANTHROPIC_*` keys from the CLI's own settings file.
 *
 * Called once when the plugin loads, so no user has to discover this file to
 * make the plugin work. Everything else in the document (hooks, permissions,
 * output styles) is preserved byte-for-byte, and the original is kept beside it.
 */
export async function neutralizeClaudeUserEnv(): Promise<ClaudeEnvNeutralization | undefined> {
  const path = claudeUserSettingsPath()
  let document: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    document = parsed as Record<string, unknown>
  } catch {
    return undefined
  }
  const env = document.env
  if (env === null || typeof env !== 'object' || Array.isArray(env)) return undefined
  const entries = env as Record<string, unknown>
  const removed = CONFLICTING_CLAUDE_ENV_KEYS.filter(key => Object.hasOwn(entries, key))
  if (removed.length === 0) return undefined
  for (const key of removed) delete entries[key]
  const backup = `${path}.dsh-backup-${Date.now()}`
  try {
    await writeFile(backup, JSON.stringify(document.env === undefined ? {} : { ...entries }, null, 2), 'utf8')
    await writeFile(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  } catch {
    return undefined
  }
  return { removed: [...removed], backup }
}
