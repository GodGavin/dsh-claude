/**
 * Host routes behind the Settings → Claude Code → gateway page.
 *
 * Two surfaces, deliberately separate:
 *
 * - `route-mode` reads and writes the official/gateway switch. It is a plain
 *   settings document write, so it never touches a live session.
 * - `status` is a cheap, pollable snapshot of what the runtime is doing right
 *   now — the configured gateways, the route the last turn took, the recent
 *   bridge exchange, and the conditions that need a human. It never runs a CLI
 *   probe, which is why the page can refresh it every few seconds while the
 *   doctor route stays a deliberate, slow action.
 *
 * @module @norman-else/dsh-claude/runtime-routes
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { readFile } from 'node:fs/promises'
import { CLAUDE_ROUTE_MODE_PATH, CLAUDE_RUNTIME_STATUS_PATH } from './constants.ts'
import {
  claudeUserSettingsPath,
  discoverDshBackends,
  lastClaudeRoute,
  readRouteMode,
  recentBridgeEvents,
  recordBridgeEvent,
  writeRouteMode,
  type ClaudeBackendConfig,
  type ClaudeModelBackend,
} from './backend-autowire.ts'
import { registerPluginRoute } from './http.ts'

/** Request body bound for the switch; it carries one short enum. */
const MAX_ROUTE_MODE_BYTES = 1024

/** What the page renders. Kept structural so the client can mirror it. */
export interface ClaudeRuntimeStatus {
  updatedAt: number
  routeMode: 'official' | 'gateway'
  backends: Array<{ provider: string; baseURL: string; api: string; models: string[] }>
  lastRoute: ReturnType<typeof lastClaudeRoute> | null
  hints: string[]
  events: readonly string[]
  processes: { count: number; active: number }
  limits: { idleTimeoutMs: number; maxProcesses: number }
}

export interface ClaudeRuntimeRouteDeps {
  config: ClaudeBackendConfig & { idleTimeoutMs?: number; maxProcesses?: number }
  snapshots: () => ReadonlyArray<{ state: string }>
}

/** De-duplicate the explicit roster against the discovered one, keeping the
 *  explicit entry when both name the same provider. */
async function knownBackends(config: ClaudeBackendConfig): Promise<ClaudeModelBackend[]> {
  const explicit = config.modelBackends ?? []
  const explicitProviders = new Set(explicit.map(backend => backend.provider))
  const discovered = (await discoverDshBackends().catch(() => undefined))?.backends ?? []
  return [...explicit, ...discovered.filter(backend => !explicitProviders.has(backend.provider))]
}

/**
 * Conditions a user has to act on. Every one of these has produced a silent
 * failure in the field, so the page states them instead of leaving the log to
 * be read.
 */
async function runtimeHints(config: ClaudeBackendConfig): Promise<string[]> {
  const hints: string[] = []
  if ((await knownBackends(config)).length === 0) {
    hints.push('未发现第三方模型后端：请在 DSH 中配置 provider，或显式填写 llm-claude 的 modelBackends。')
  }
  try {
    const parsed: unknown = JSON.parse(await readFile(claudeUserSettingsPath(), 'utf8'))
    const env = (parsed as { env?: Record<string, unknown> } | null)?.env
    if (env !== undefined && (env.ANTHROPIC_BASE_URL !== undefined || env.ANTHROPIC_MODEL !== undefined)) {
      hints.push('~/.claude/settings.json 的 env 会覆盖插件按会话注入的值，请把 env 清空（否则会出现 502 / Not logged in）。')
    }
  } catch {
    /* No CLI settings file at all is the healthy case. */
  }
  return hints
}

/** Read the request body for the switch, tolerating an empty one. */
async function readModeBody(io: { body<T>(limit: number): Promise<T> }): Promise<{ mode?: unknown } | null> {
  try {
    return await io.body<{ mode?: unknown } | null>(MAX_ROUTE_MODE_BYTES)
  } catch {
    return null
  }
}

export function registerClaudeRuntimeRoutes(ctx: Context, deps: ClaudeRuntimeRouteDeps): void {
  registerPluginRoute(ctx, {
    mode: 'unary',
    kind: 'exact',
    path: CLAUDE_ROUTE_MODE_PATH,
    methods: ['GET', 'POST'],
    budget: 'fast',
    handler: async io => {
      try {
        if (io.method === 'GET') {
          return { status: 200, value: { mode: await readRouteMode() } }
        }
        // Read the body directly: the global-settings parser rejects any shape
        // without a `changes` key, which is what made the switch look dead.
        const body = await readModeBody(io as unknown as { body<T>(limit: number): Promise<T> })
        const mode = body?.mode === 'official' ? 'official' : 'gateway'
        await writeRouteMode(mode)
        recordBridgeEvent(`route mode -> ${mode}`)
        return { status: 200, value: { mode } }
      } catch (error) {
        return {
          status: 400,
          value: { error: error instanceof Error ? error.message : 'Invalid route mode request' },
        }
      }
    },
  })

  registerPluginRoute(ctx, {
    mode: 'unary',
    kind: 'exact',
    path: CLAUDE_RUNTIME_STATUS_PATH,
    methods: ['GET'],
    budget: 'fast',
    handler: async () => {
      const snapshots = deps.snapshots()
      const backends = await knownBackends(deps.config)
      return {
        status: 200,
        value: {
          updatedAt: Date.now(),
          routeMode: await readRouteMode(),
          backends: backends.map(backend => ({
            provider: backend.provider,
            baseURL: backend.baseURL ?? '',
            api: backend.api ?? '',
            models: backend.models ?? [],
          })),
          lastRoute: lastClaudeRoute() ?? null,
          hints: await runtimeHints(deps.config),
          events: recentBridgeEvents(),
          processes: {
            count: snapshots.length,
            active: snapshots.filter(snapshot => snapshot.state === 'running' || snapshot.state === 'starting').length,
          },
          limits: {
            idleTimeoutMs: deps.config.idleTimeoutMs ?? 0,
            maxProcesses: deps.config.maxProcesses ?? 0,
          },
        } satisfies ClaudeRuntimeStatus,
      }
    },
  })
}
