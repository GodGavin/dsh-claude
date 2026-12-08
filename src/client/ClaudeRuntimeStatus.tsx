import { useCallback, useEffect, useState } from 'react'
import { CLAUDE_MODEL_ROSTER_PATH, CLAUDE_ROUTE_MODE_PATH, CLAUDE_RUNTIME_STATUS_PATH } from '../constants.ts'
import * as styles from './styles.ts'
import { PluginRequestError, pluginRead, pluginWrite } from './plugin-transport.ts'

/** What the Host reports for the runtime page. Mirrors ClaudeRuntimeStatus on
 *  the server side; every field is optional-tolerant so an older Host that
 *  lacks a field still renders. */
export interface ClaudeRuntimeReport {
  updatedAt?: number
  routeMode?: 'official' | 'gateway'
  backends?: ReadonlyArray<{ provider?: string; baseURL?: string; api?: string; models?: readonly string[] }>
  lastRoute?: {
    provider?: string
    baseURL?: string
    upstreamModel?: string
    api?: string
    bridge?: string
    sessionModel?: string
  } | null
  hints?: readonly string[]
  events?: readonly string[]
  processes?: { count?: number; active?: number }
  limits?: { idleTimeoutMs?: number; maxProcesses?: number }
}

export function isClaudeRuntimeReport(value: unknown): value is ClaudeRuntimeReport {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A failed read is worth one line, never a stack. */
function failureText(cause: unknown): string {
  if (cause instanceof PluginRequestError) return `${cause.code}: ${cause.message}`
  return cause instanceof Error ? cause.message : String(cause)
}

const AUTO_REFRESH_MS = 4_000

/**
 * Settings → Claude Code → gateway.
 *
 * Kept as its own settings section rather than a card inside the doctor page:
 * the doctor runs a live CLI probe (slow, and it can fail on its own), while
 * this page polls a cheap in-memory snapshot, so it can refresh itself while a
 * turn is being diagnosed.
 */
export function ClaudeRuntimeStatus() {
  const [report, setReport] = useState<ClaudeRuntimeReport>()
  const [failure, setFailure] = useState<string>()
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    try {
      const payload = await pluginRead<unknown>(CLAUDE_RUNTIME_STATUS_PATH, 'fast')
      if (!isClaudeRuntimeReport(payload)) throw new Error('Invalid runtime status response')
      setReport(payload)
    } catch (cause) {
      setFailure(failureText(cause))
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, AUTO_REFRESH_MS)
    return () => { clearInterval(timer) }
  }, [load])

  const toggleMode = useCallback(async (): Promise<void> => {
    const next = report?.routeMode === 'official' ? 'gateway' : 'official'
    setBusy(true)
    setFailure(undefined)
    try {
      await pluginWrite<unknown>(CLAUDE_ROUTE_MODE_PATH, 'fast', undefined, { method: 'POST', json: { mode: next } })
      const payload = await pluginRead<unknown>(CLAUDE_RUNTIME_STATUS_PATH, 'fast')
      if (isClaudeRuntimeReport(payload)) setReport(payload)
    } catch (cause) {
      setFailure(failureText(cause))
    } finally {
      setBusy(false)
    }
  }, [report?.routeMode])

  const [refreshed, setRefreshed] = useState<string | undefined>(undefined)
  // Re-reads the models configured in DSH and republishes them on this gateway.
  // The gateway roster is exactly that list -- it is never the upstream's full
  // catalogue -- so this is the button to press after adding a model in Settings.
  const refreshModels = useCallback(async (): Promise<void> => {
    setBusy(true)
    setFailure(undefined)
    setRefreshed(undefined)
    try {
      const payload = await pluginWrite<unknown>(CLAUDE_MODEL_ROSTER_PATH, 'fast', undefined, { method: 'POST' })
      const models = (payload as { models?: unknown } | undefined)?.models
      const count = Array.isArray(models) ? models.length : 0
      setRefreshed(`已同步 ${String(count)} 个模型`)
      const next = await pluginRead<unknown>(CLAUDE_RUNTIME_STATUS_PATH, 'fast')
      if (isClaudeRuntimeReport(next)) setReport(next)
    } catch (cause) {
      setFailure(failureText(cause))
    } finally {
      setBusy(false)
    }
  }, [])

  const official = report?.routeMode === 'official'
  const backends = report?.backends ?? []
  const hints = report?.hints ?? []
  const events = report?.events ?? []
  const lastRoute = report?.lastRoute ?? undefined

  return (
    <div style={styles.settingsPage}>
      <header style={styles.settingsHero}>
        <div style={styles.settingsMark} aria-hidden="true">G</div>
        <div>
          <h2 style={styles.settingsHeading}>cc模型接入网关</h2>
          <p style={styles.settingsBody}>
            官方登录与第三方网关的切换、模型路由与实时日志；每 4 秒自动刷新。
          </p>
        </div>
      </header>

      <section style={styles.settingsCard}>
        <h3 style={styles.settingsSectionHeading}>运行模式</h3>
        <p style={styles.settingsBody}>
          {report === undefined
            ? '正在读取运行状态…'
            : official
              ? '当前：官方模型 —— 使用 Claude 登录账号，不启动本地网关转换，与原生行为完全一致。'
              : '当前：第三方网关 —— 自动路由到 DSH 已配置的模型，由本地桥接完成协议转换。'}
        </p>
        <p style={styles.settingsBody}>
          切换后对新建会话生效；正在运行的会话需重新发起才会换用新模式。
        </p>
        <button
          type="button"
          style={styles.button}
          disabled={busy}
          onClick={() => { void refreshModels() }}
        >
          刷新模型列表
        </button>
        {refreshed === undefined ? null : (
          <p style={styles.settingsBody}>{refreshed}</p>
        )}
        <button
          type="button"
          style={styles.button}
          onClick={() => { void toggleMode() }}
          disabled={busy || report === undefined}
        >
          {official ? '切换到网关模式' : '切换到官方模式'}
        </button>
        {report === undefined
          ? (
              <p style={styles.notice}>
                未读取到后端状态：如果刚更新过插件，请重启 DSH NEXT（新增接口需要宿主进程重启才会注册），然后重新打开本页。
              </p>
            )
          : null}
      </section>

      <section style={styles.settingsCard}>
        <h3 style={styles.settingsSectionHeading}>模型路由</h3>
        <p style={styles.settingsBody}>
          自动从 DSH 已配置的 provider 推导；modelBackends 仅作覆盖。
        </p>
        {backends.length === 0
          ? <p style={styles.notice}>尚未发现任何后端。</p>
          : (
              <div style={styles.diagnosticGrid}>
                {backends.flatMap((backend, index) => {
                  const name = backend.provider ?? `backend-${index}`
                  const detail = [backend.baseURL, backend.api, backend.models?.join(', ')]
                    .filter(part => typeof part === 'string' && part !== '')
                    .join(' · ')
                  return [
                    <span key={`${name}-label`} style={styles.diagnosticLabel}>{name}</span>,
                    <span key={`${name}-value`} style={styles.diagnosticValue}>{detail}</span>,
                  ]
                })}
              </div>
            )}
        <p style={styles.settingsBody}>
          {lastRoute === undefined
            ? '上次路由：尚未产生（发一条消息后出现）。'
            : `上次路由：${lastRoute.provider ?? '-'} → ${lastRoute.upstreamModel ?? '-'} @ ${lastRoute.bridge ?? '-'}（会话模型 ${lastRoute.sessionModel ?? '-'}）`}
        </p>
        <p style={styles.settingsBody}>
          {`进程：${report?.processes?.active ?? 0} 活动 / ${report?.processes?.count ?? 0} 总计 · 上限 ${report?.limits?.maxProcesses ?? '-'}`}
        </p>
      </section>

      {hints.length === 0
        ? null
        : (
            <section style={styles.settingsCard}>
              <h3 style={styles.settingsSectionHeading}>需要处理</h3>
              {hints.map((hint, index) => (
                <p key={`hint-${index}`} style={styles.settingsBody}>{`· ${hint}`}</p>
              ))}
            </section>
          )}

      <section style={styles.settingsCard}>
        <h3 style={styles.settingsSectionHeading}>网关实时日志</h3>
        <p style={styles.settingsBody}>
          {events.length === 0 ? '暂无日志，发一条消息后出现。' : `共 ${events.length} 条（旧 → 新）`}
        </p>
        {events.length === 0
          ? null
          : (
              <pre style={{
                ...styles.settingsBody,
                whiteSpace: 'pre-wrap',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 12,
                lineHeight: 1.5,
                maxHeight: '55vh',
                overflow: 'auto',
                background: 'rgba(127,127,127,0.08)',
                padding: 12,
                borderRadius: 8,
              }}
              >
                {events.join('\n')}
              </pre>
            )}
      </section>

      {failure === undefined
        ? null
        : (
            <section style={styles.settingsCard}>
              <h3 style={styles.settingsSectionHeading}>读取失败</h3>
              <p style={styles.notice}>{failure}</p>
              <button type="button" style={styles.button} onClick={() => { void load() }} disabled={busy}>
                重试
              </button>
            </section>
          )}
    </div>
  )
}
