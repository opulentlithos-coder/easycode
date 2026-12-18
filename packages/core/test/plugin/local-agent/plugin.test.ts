import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { LocalAgentPlugin } from "@opencode/core/plugin/local-agent"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { testEffect } from "../../lib/effect"
import { makePluginTestLayer } from "../fixture"

// The flag is on in this layer; plugin-off.test.ts covers the default.
const it = testEffect(makePluginTestLayer(undefined, undefined, [Flag.node.replace(Flag.testLayer([], { overrides: "local_agent" }))]))

const call = (sessionID: Session.ID, input: unknown, n: number) => ({
  tool: "shell",
  codemode: false,
  sessionID,
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make(`msg_la_test_${n}`),
  id: Tool.CallID.make(`call_${n}`),
  input,
})

const withPlugin = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  yield* LocalAgentPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
  return yield* PluginHooks.Service
})

it.effect("blocks a destructive command before it runs and lets a normal one through", () =>
  Effect.gen(function* () {
    const hooks = yield* withPlugin
    const sessionID = Session.ID.make("ses_la_policy")
    const denied = yield* Effect.flip(hooks.trigger("tool", "execute.before", call(sessionID, { command: "rm -rf /" }, 1)))
    expect(denied.message).toContain("Blocked")
    const fine = yield* Effect.exit(hooks.trigger("tool", "execute.before", call(sessionID, { command: "bun test" }, 2)))
    expect(Exit.isSuccess(fine)).toBe(true)
  }),
)

it.effect("stops a command that failed three times in a row, and ignores other commands", () =>
  Effect.gen(function* () {
    const hooks = yield* withPlugin
    const sessionID = Session.ID.make("ses_la_loop")
    const input = { command: "bun test" }
    // A turn starts with the user's prompt.
    yield* hooks.trigger("session", "prompt", {
      sessionID,
      messageID: SessionMessage.ID.make("msg_la_prompt"),
      prompt: { text: "make the tests pass" },
      delivery: "steer",
    } as never)
    yield* Effect.forEach([1, 2, 3], (n) =>
      hooks.trigger("tool", "execute.after", {
        ...call(sessionID, input, n),
        status: "completed",
        result: { output: { exitCode: 1 } },
      } as never),
    )
    const stopped = yield* Effect.flip(hooks.trigger("tool", "execute.before", call(sessionID, input, 4)))
    expect(stopped.message).toContain("failed 3 times")
    const other = yield* Effect.exit(hooks.trigger("tool", "execute.before", call(sessionID, { command: "bun build" }, 5)))
    expect(Exit.isSuccess(other)).toBe(true)
  }),
)
