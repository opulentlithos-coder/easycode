import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { LocalAgentPlugin } from "@opencode/core/plugin/local-agent"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { testEffect } from "../../lib/effect"
import { makePluginTestLayer } from "../fixture"

// What the plugin asked the user about. The permission service here records instead of answering.
const asked: string[] = []

const permission = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: (input) => Effect.sync(() => void asked.push(`${input.action}: ${input.resources.join(",")}`)),
    assertNotDenied: () => Effect.void,
    allows: () => Effect.succeed(false),
    reply: () => Effect.void,
    get: () => Effect.succeed(undefined),
    forSession: () => Effect.succeed([]),
    list: () => Effect.succeed([]),
    nested: () => Effect.void,
  }),
)

const it = testEffect(makePluginTestLayer(permission, undefined, [Flag.node.replace(Flag.testLayer([], { overrides: "local_agent" }))]))

const before = (tool: string, input: unknown, n: number) => ({
  tool,
  codemode: false,
  sessionID: Session.ID.make("ses_la_files"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make(`msg_la_files_${n}`),
  id: Tool.CallID.make(`call_files_${n}`),
  input,
})

// File tools go through the same gate as the shell: an ordinary file is used at once, a secret file waits for a yes.
it.effect("asks before the file tools touch a secret file, and not for an ordinary file", () =>
  Effect.gen(function* () {
    asked.length = 0
    const plugins = yield* Plugin.Service
    yield* LocalAgentPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const hooks = yield* PluginHooks.Service
    yield* hooks.trigger("tool", "execute.before", before("read", { path: "src/index.ts" }, 1))
    yield* hooks.trigger("tool", "execute.before", before("read", { path: "config/.env.production" }, 2))
    yield* hooks.trigger("tool", "execute.before", before("write", { path: "/home/a/.ssh/id_rsa", content: "x" }, 3))
    yield* hooks.trigger("tool", "execute.before", before("edit", { path: "README.md" }, 4))
    yield* hooks.trigger("tool", "execute.before", before("shell", { command: "cat .env" }, 5))
    expect(asked).toEqual([
      "local_agent.file: config/.env.production",
      "local_agent.file: /home/a/.ssh/id_rsa",
      "local_agent.command: cat .env",
    ])
  }),
)
