import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-jobs'
import { CLAUDE_COMMANDS_SERVICE } from './command-bridge.ts'
import { claudePresenterDefinitions } from './presenters.ts'

export const name = 'claude-code-preset-route'
export const inject = ['tools', 'commands']

export interface Config {
  model?: string
}

export function apply(ctx: Context, config: Config = {}): void {
  // No request rewriting here.
  //
  // This listener used to force every request onto `claude/<model>`. The agent
  // loop freezes `model.current()` in preStep and asserts that the
  // `agent/request` proposal equals that frozen selection, so the rewrite threw
  // "proposed claude/… after step preparation fixed nuctechai/…" on every turn
  // whose session legitimately held another provider — and it silently replaced
  // a model the user had chosen.
  //
  // The route is decided where the selection lives: a Claude session is
  // bootstrapped onto a Claude model once, the picker is honoured afterwards,
  // and the Claude adapter serves exactly the `claude` provider it owns. A
  // gateway route is applied to the spawned CLI's environment instead
  // (see backend-autowire.ts), which never contradicts the frozen selection.
  void config
  // Expose the effective Host command names for collision-safe projection.
  // Claude Skills are not registered as Host commands: the Client slash source
  // submits them as ordinary messages, so no command lifecycle row is created.
  ctx.provide(CLAUDE_COMMANDS_SERVICE, {
    list: agent => ctx.commands.list(agent as never),
  })
  // Presentation-only tool mirrors, scoped to this preset's agents: they let
  // the host compute native render intents for the mirrored Claude tool
  // events. Claude Code owns execution; the stub `execute` never runs.
  for (const definition of claudePresenterDefinitions()) {
    ctx.effect(() => ctx.tools.register(definition), `dsh-claude: ${definition.name} presentation`)
  }
  // `ctx.jobs.start` refuses an owner no attached controller serves. The
  // shipped presets get theirs from dsh-tool-jobs, which this preset does not
  // load (Claude Code owns job collection); attach one for this preset's
  // agents so mirrored tasks (host-jobs.ts) can register. Optional: a Host
  // without a job registry runs as before.
  ctx.inject(['jobs'], jobsCtx => {
    jobsCtx.effect(() => jobsCtx.jobs.attachController('dsh-claude'), 'dsh-claude: job controller')
  })
}
