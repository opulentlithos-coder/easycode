import { expect } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { Agent } from "@opencode/core/agent"
import { Flag } from "@opencode/core/flag"
import { LocalAgentPlugin } from "@opencode/core/plugin/local-agent"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { Tool } from "@opencode/core/tool"
import { testEffect } from "../../lib/effect"
import { makePluginTestLayer } from "../fixture"

const permission = Layer.succeed(
  Permission.Service,
  Permission.Service.of({
    close: Effect.void,
    ask: (input) => Effect.succeed({ id: input.id ?? Permission.ID.create(), effect: "ask" }),
    assert: () => Effect.void,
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

const identity = {
  sessionID: Session.ID.make("ses_la_tools"),
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_la_tools"),
}

// The model's call goes through the real tool registry, so what is checked is what the model would get back.
const call = (name: string, id: string) => ({
  ...identity,
  call: { type: "tool-call" as const, id, name, input: { text: "hi" } },
})

it.effect("runs a call whose tool name carries leaked channel text, and tells the model how to find files instead of calling search", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const registry = yield* Tool.Service
    const ran: unknown[] = []
    yield* plugins.activate([
      {
        id: "echo-tool",
        revision: "1",
        effect: (ctx) =>
          ctx.tool.transform((draft) =>
            draft.add({
              name: "echo",
              options: { codemode: false },
              description: "Echo",
              input: Schema.Struct({ text: Schema.String }),
              execute: (input) => Effect.sync(() => ran.push(input)).pipe(Effect.as({ content: "ok" })),
            }),
          ),
      },
    ])
    // Run directly, so the flag the test sets applies; the plugin service would start it without that override.
    yield* LocalAgentPlugin.Plugin.effect(yield* PluginHost.make(plugins, "test"))
    const snapshot = yield* registry.snapshot()
    yield* snapshot.execute(call("echo", "call-plain"))
    yield* snapshot.execute(call("echo<|channel|>commentary", "call-channel"))
    yield* snapshot.execute(call("echojson", "call-json"))
    expect(ran).toEqual([{ text: "hi" }, { text: "hi" }, { text: "hi" }])

    const search = yield* snapshot.execute(call("search", "call-search")).pipe(Effect.flip)
    expect(String(search)).toContain("`shell`")
    expect(String(search)).not.toContain("`glob` with")
  }),
)
