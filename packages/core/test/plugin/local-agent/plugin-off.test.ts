import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { Agent } from "@opencode/core/agent"
import { LocalAgentPlugin } from "@opencode/core/plugin/local-agent"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { testEffect } from "../../lib/effect"
import { PluginTestLayer } from "../fixture"

const it = testEffect(PluginTestLayer)

it.effect("does nothing unless the local_agent flag is on", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    yield* LocalAgentPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const hooks = yield* PluginHooks.Service
    const exit = yield* Effect.exit(
      hooks.trigger("tool", "execute.before", {
        tool: "shell",
        codemode: false,
        sessionID: Session.ID.make("ses_la_off"),
        agent: Agent.ID.make("build"),
        messageID: SessionMessage.ID.make("msg_la_off"),
        id: Tool.CallID.make("call_off"),
        input: { command: "rm -rf /" },
      }),
    )
    expect(Exit.isSuccess(exit)).toBe(true)
  }),
)
