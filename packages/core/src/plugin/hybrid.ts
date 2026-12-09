export * as HybridPlugin from "./hybrid.js"

import { Message, SystemPart } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import type { ConfigModel } from "@opencode/schema/config/model"
import { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { createHash } from "crypto"
import { Cause, Clock, Effect, Option, Schema, Scope, Stream } from "effect"
import os from "os"
import path from "path"
import { Config } from "../config.js"
import { Flag } from "../flag.js"
import { HybridAdmin } from "./hybrid/admin.js"
import { HybridExpert } from "./hybrid/expert.js"
import { HybridLearned } from "./hybrid/learned.js"
import { HybridTrace } from "./hybrid/trace.js"
import { HybridTranscript } from "./hybrid/transcript.js"
import LOCAL from "./hybrid/local.txt"

export const TOOL = "ask_expert"
const DAY = 24 * 60 * 60 * 1000
const CACHE_TTL = 30 * DAY
const CONTEXT_LIMIT = 4_000
const MAX_NUDGES = 3
const MAX_EMPTY_REPLIES = 2
// No cap: the expert keeps improving the plan until the work is verified or it says, with evidence, that it cannot be done.
// A round that changes nothing still ends: drives need new progress (driveMark) and an impossible plan stops the loop.
const MAX_CONTINUES = Number.POSITIVE_INFINITY
const MAX_DRIVES = Number.POSITIVE_INFINITY
const MAX_REPEATS = 3
const MAX_PLAN_BLOCKS = 2
// The expert may be asked without limit while the work moves, but not when round after round the model runs nothing.
const MAX_IDLE_ROUNDS = 4
// A model that keeps sending commands to `execute` is let through after this many refusals, so it is never stuck.
const MAX_TOOL_BLOCKS = 12
const PLAN_PREFIX = "plan:"
const CACHE_PREFIX = "cache:"
const TRACE_PREFIX = "trace:"
const FEEDBACK_HEADER = "Hybrid feedback"
const RATINGS = { Worked: "good", Partly: "partial", Failed: "bad" } as const
const COMMAND_RATINGS: Record<string, HybridLearned.Rating | undefined> = {
  good: "good",
  worked: "good",
  partial: "partial",
  partly: "partial",
  bad: "bad",
  failed: "bad",
}

const Input = Schema.Struct({
  question: Schema.optionalKey(Schema.String).annotate({
    description:
      "What you need to know, such as the task you can't do yet, the exact commands you are missing, or how to get past a failure. Defaults to the user's task.",
  }),
  context: Schema.optionalKey(Schema.String).annotate({
    description:
      "Short relevant context: an error message, log excerpt or file snippet. Keep it under ~2000 characters.",
  }),
  plan_id: Schema.optionalKey(Schema.String).annotate({
    description: "The plan_id of an earlier expert plan, when asking a follow-up about it.",
  }),
  draft_plan: Schema.optionalKey(Schema.String).annotate({
    description:
      "Your own plan for the task: the goal, the tools you would use, the tasks and subtasks in order, and how you would check each one. The expert reviews it and approves, corrects, expands or rejects it before you run anything.",
  }),
  failed_step: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String.annotate({ description: "The id of the plan step that failed, such as s2." }),
      command: Schema.String.annotate({ description: "The command you ran." }),
      output: Schema.String.annotate({ description: "Its output, ideally the last lines with the error." }),
    }),
  ).annotate({ description: "The step of plan_id that failed, with the command and its output." }),
})

export const ADMIN_TOOL = "run_as_admin"

// What the smaller model needs to do a task. The other tools (automation, artifacts, worktrees, image and video
// generation...) cost about nine thousand prompt tokens and a small model only gets confused by them. `execute` stays
// because it is how the built-in tools are reached when Code Mode is on.
export const LOCAL_TOOLS = [
  "shell",
  "read",
  "edit",
  "write",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "question",
  "execute",
  TOOL,
  ADMIN_TOOL,
]

/**
 * The system text without the list of the user's skills. The list is for the skill tool: when the smaller model has no
 * such tool, the list only costs prompt tokens (a few thousand with a dozen skills) and is no use to it.
 */
export function withoutSkillList(text: string) {
  return text.replace(/Skills provide specialized instructions[\s\S]*?(?:<\/available_skills>|No skills are currently available\.)\n?/, "")
}

/**
 * The messages that fit in a prompt of `budget` tokens (about four characters each) next to the `fixed` characters of
 * system text and tools. The oldest messages are dropped; the user's own latest message (`anchor`) is always kept so the
 * task is not lost, and what is kept starts at a whole step, never at a tool result without the call that made it.
 */
export function trimHistory<M extends { readonly role: string }>(
  messages: ReadonlyArray<M>,
  input: { readonly fixed: number; readonly budget: number; readonly anchor: (message: M) => boolean },
) {
  const sizes = messages.map((message) => JSON.stringify(message).length)
  const room = input.budget * 4 - input.fixed
  if (sizes.reduce((sum, size) => sum + size, 0) <= room) return [...messages]
  const anchor = messages.findLastIndex(input.anchor)
  const spare = room - (anchor === -1 ? 0 : sizes[anchor])
  const start = messages.findIndex((_, index) => sizes.slice(index).reduce((sum, size) => sum + size, 0) <= spare)
  // The newest step is kept even when it alone is over budget. A tool result goes with the assistant message that
  // made the call, so a start on a result moves back to that message: a result without its call is rejected by providers.
  const first = start === -1 ? messages.length - 1 : start
  const back = Array.from({ length: first + 1 }, (_, index) => first - index).find((index) => messages[index].role !== "tool")
  const from = Math.max(anchor + 1, back ?? first)
  return [...(anchor === -1 || from <= anchor ? [] : [messages[anchor]]), ...messages.slice(from)]
}

/** The tool names the smaller model keeps; the delegate subagent tool stays only when a delegate agent is set. */
export function localTools(tools: ReadonlyArray<string>, allowed: ReadonlyArray<string>, delegate: boolean) {
  if (allowed.includes("*")) return [...tools]
  return tools.filter((name) => allowed.includes(name) || (delegate && name === "subagent"))
}

const AdminInput = Schema.Struct({
  command: Schema.String.annotate({
    description:
      "The PowerShell commands to run with administrator rights, as the expert's step wrote them. Several commands may be on separate lines.",
  }),
  reason: Schema.String.annotate({
    description: "One plain sentence for the user: what this changes and why it needs administrator rights.",
  }),
})

const StoredPlan = Schema.Struct({ plan: HybridExpert.Plan, question: Schema.String, at: Schema.Finite })
const decodeStoredPlan = Schema.decodeUnknownOption(StoredPlan)
const CachedAnswer = Schema.Struct({ planID: Schema.String, plan: HybridExpert.Plan, at: Schema.Finite })
const decodeCachedAnswer = Schema.decodeUnknownOption(CachedAnswer)

interface Turn {
  readonly id: string
  readonly prompt: string
  readonly started: number
  consults: number
  summaries: string[]
  plans: Map<string, HybridExpert.Plan>
  executed: Array<HybridLearned.Executed & { readonly actor: "local" | "expert" }>
  failures: Map<string, number>
  consecutive: number
  executedAtLastConsult: number
  reminder?: string
  skill?: string
  injected: boolean
  /** The local model was asked once to check its work against the request. */
  checked: boolean
  /** How often it was told to get back to the expert's plan. */
  nudges: number
  /** How often it was asked to answer again after an empty reply. */
  emptyReplies: number
  /** How often it was sent back to the expert's plan because steps were not done and verified. */
  drives: number
  /** What the turn had done when it was last sent back to the plan, so a model that ignored that is not sent again. */
  driveMark?: string
  /** Commands that were run over and over, and already reported. */
  looped: Set<string>
  /** How often a command was held back because the expert had not planned the turn yet. */
  planBlocks: number
  toolBlocks: number
  // Review rounds in a row that ran no new command, and how many steps had run when the last round began.
  idleRounds: number
  stallMark: number
  /** How often it was sent back to finish work that the expert's review did not call done. */
  continues: number
  /** The expert's review said the goal cannot be reached, and the model was asked to tell the user why and what else to do. */
  explained: boolean
  /** The expert's latest review of this turn. */
  verdict?: HybridExpert.Review
  /** The earlier turn this message follows, when that one ran steps. */
  previous?: SessionState["previous"]
  delegated: boolean
  finished: boolean
}

interface SessionState {
  consults: number
  /** The session's model has ask_expert (the expert model itself and the delegate do not). */
  canAsk?: boolean
  /** The model has a direct `shell` tool; without one, commands run inside Code Mode's `execute` as `tools.shell`. */
  directShell?: boolean
  turn?: Turn
  /** Set on a delegate subagent's session: its tool calls feed the parent's turn. */
  parent?: string
  /** The last finished turn, which the user's rating applies to. */
  last?: { readonly turnID: string; readonly skill?: string; asked: boolean }
  /** What the last turn that ran steps tried, so a follow-up that disputes the result is not answered the same way. */
  previous?: { readonly prompt: string; readonly steps: Turn["executed"] }
}

export const Plugin = define({
  id: "opencode.hybrid",
  effect: Effect.fn("HybridPlugin")(function* (ctx) {
    if (!(yield* Flag.enabled("hybrid_advisor"))) return
    const config = yield* Config.Service
    const global = yield* Global.Service
    const fs = yield* FSUtil.Service
    const settings = config.entries().pipe(Effect.map((entries) => readSettings(entries, global.data)))
    const initial = yield* settings
    const trace = HybridTrace.make({ fs, directory: path.join(global.data, "hybrid", "traces"), home: global.home })
    yield* trace.prune(initial.retentionDays, yield* Clock.currentTimeMillis).pipe(Effect.forkScoped)

    const sessions = new Map<string, SessionState>()
    const levels = new Map<string, HybridTrace.Level>()
    const learned = new Map<string, HybridLearned.Meta>()
    // The shell the shell tool actually starts, once it has run; the platform default until then.
    let shell = defaultShell()

    const environment = (): HybridExpert.Environment => ({
      os: process.platform,
      arch: os.arch(),
      shell,
      cwd: ctx.location.directory,
    })
    const state = (sessionID: string) => {
      const existing = sessions.get(sessionID)
      if (existing) return existing
      const created: SessionState = { consults: 0 }
      sessions.set(sessionID, created)
      return created
    }
    const turnOf = (sessionID: string) => {
      const current = sessions.get(sessionID)
      return current?.parent ? sessions.get(current.parent)?.turn : current?.turn
    }

    // A session's own /hybrid-trace choice, then a delegate parent's, then OPENCODE_HYBRID_TRACE, then config.
    // Annotated because it recurses into a delegate's parent.
    const levelOf: (sessionID: string) => Effect.Effect<HybridTrace.Level> = Effect.fn("HybridPlugin.levelOf")(
      function* (sessionID: string) {
        const cached = levels.get(sessionID)
        if (cached) return cached
        const own = yield* ctx.storage.get(TRACE_PREFIX + sessionID)
        const parent = sessions.get(sessionID)?.parent
        const inherited = parent ? yield* levelOf(parent) : undefined
        const level = HybridTrace.resolve(
          own,
          inherited === "off" ? undefined : inherited,
          process.env.OPENCODE_HYBRID_TRACE,
          (yield* settings).trace,
        )
        levels.set(sessionID, level)
        return level
      },
    )
    const emit = (event: HybridTrace.Event) =>
      levelOf(event.sessionID).pipe(
        Effect.flatMap((level) => trace.record(level, event)),
        Effect.catchCause((cause) => Effect.logWarning("failed to trace a hybrid event", { cause })),
      )

    yield* loadLearned(fs, initial.skillsDirectory).pipe(
      Effect.map((items) => items.forEach((meta) => learned.set(meta.id, meta))),
      Effect.catchCause((cause) => Effect.logWarning("failed to load learned skills", { cause })),
    )
    // Learned skills are not added to the session's skill list: a small model reads the names there as tools and calls
    // them, which does not exist and leaves it with an empty reply. The plugin gives the model the matching skill itself.
    const save = Effect.fn("HybridPlugin.save")(function* (meta: HybridLearned.Meta) {
      const directory = path.join(initial.skillsDirectory, meta.id)
      yield* fs.writeWithDirs(path.join(directory, "SKILL.md"), HybridLearned.markdown(meta))
      yield* fs.writeJson(path.join(directory, "hybrid.json"), meta)
      learned.set(meta.id, meta)
      return path.join(directory, "SKILL.md")
    })

    yield* ctx.shell.hook("create.before", (event) =>
      Effect.sync(() => {
        shell = path.basename(event.shell).replace(/\.exe$/i, "")
      }),
    )

    // Turn start: a new user prompt resets the turn and looks for a learned skill.
    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        const current = yield* settings
        if (!current.expert) return
        const session = yield* ctx.session.get({ sessionID: event.sessionID })
        if (current.delegateAgent && session.agent === current.delegateAgent && session.parentID) {
          // The delegate works on the parent's turn, so its verified steps can become the parent's skill.
          state(event.sessionID).parent = session.parentID
          yield* emit({
            sessionID: session.parentID,
            turnID: turnOf(session.parentID)?.id,
            actor: "plugin",
            type: "delegate.session",
            data: { child_session_id: event.sessionID, agent: session.agent },
          })
          return
        }
        const env = environment()
        const found = current.reuseSkills ? HybridLearned.match(event.prompt.text, env, learned.values()) : undefined
        const skill = found?.best?.skill
        const now = yield* Clock.currentTimeMillis
        const previous = state(event.sessionID).previous
        const messages = yield* ctx.session.context({ sessionID: event.sessionID }).pipe(Effect.orElseSucceed(() => []))
        const unhappy = HybridTranscript.followUp(messages, event.prompt.text)
        const reminders = [
          skill?.executor === "expert" && current.delegateAgent
            ? `The learned skill "${skill.name}" records that the local model could not finish this task. Hand it to the "${current.delegateAgent}" subagent with the subagent tool, including the skill's steps.`
            : undefined,
          unhappy ? unhappyReminder(unhappy, event.prompt.text) : previous ? followUpReminder(previous) : undefined,
        ].filter((item): item is string => item !== undefined)
        state(event.sessionID).turn = {
          id: event.messageID,
          prompt: event.prompt.text,
          started: now,
          consults: 0,
          summaries: [],
          plans: new Map(),
          executed: [],
          failures: new Map(),
          consecutive: 0,
          executedAtLastConsult: 0,
          injected: false,
          checked: false,
          nudges: 0,
          emptyReplies: 0,
          drives: 0,
          looped: new Set(),
          planBlocks: 0,
          toolBlocks: 0,
          idleRounds: 0,
          stallMark: 0,
          continues: 0,
          explained: false,
          delegated: false,
          finished: false,
          ...(skill ? { skill: skill.id } : {}),
          ...(previous ? { previous } : {}),
          ...(reminders.length > 0 ? { reminder: reminders.join("\n") } : {}),
        }
        const turnID = event.messageID
        yield* emit({
          sessionID: event.sessionID,
          turnID,
          actor: "user",
          type: "turn.started",
          data: { prompt: event.prompt.text, env, expert: modelName(current.expert) },
        })
        yield* emit({
          sessionID: event.sessionID,
          turnID,
          actor: "plugin",
          type: "skill.searched",
          data: { candidates: found?.candidates ?? [], chosen: skill?.id ?? null, os: env.os },
        })
        if (unhappy)
          yield* emit({
            sessionID: event.sessionID,
            turnID,
            actor: "plugin",
            type: "user.unsatisfied",
            data: { kind: unhappy.kind, asked: unhappy.asked, answered: unhappy.answered },
          })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("hybrid turn start failed", { cause }))),
    )

    // At the full trace level, everything sent to the model and everything it answers is recorded, so what happens behind
    // the scenes can be read: the whole prompt and tool list, then its text, its reasoning and its tool calls.
    const scope = yield* Scope.Scope
    yield* ctx.session.hook("http.request", (event) =>
      Effect.gen(function* () {
        if ((yield* levelOf(event.sessionID)) !== "full") return
        const body = yield* Effect.promise(() => event.request.clone().text()).pipe(Effect.orElseSucceed(() => ""))
        yield* emit({
          sessionID: event.sessionID,
          turnID: turnOf(event.sessionID)?.id,
          actor: "local",
          type: "llm.request",
          data: { kind: event.kind, model: event.model, url: event.request.url, ...summarizeRequest(body) },
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("hybrid request trace failed", { cause }))),
    )
    yield* ctx.session.hook("http.response", (event) =>
      Effect.gen(function* () {
        if ((yield* levelOf(event.sessionID)) !== "full" || !event.response.body) return
        // One copy goes on to the session untouched; the other is read in the background so nothing waits for it.
        const [forSession, forTrace] = event.response.body.tee()
        const status = event.response.status
        event.response = new Response(forSession, { status, headers: event.response.headers })
        const started = yield* Clock.currentTimeMillis
        const turnID = turnOf(event.sessionID)?.id
        yield* Effect.promise(() => new Response(forTrace).text()).pipe(
          Effect.flatMap((text) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((ended) =>
                emit({
                  sessionID: event.sessionID,
                  turnID,
                  actor: "local",
                  type: "llm.response",
                  durationMs: ended - started,
                  data: { kind: event.kind, status, ...summarizeResponse(text) },
                }),
              ),
            ),
          ),
          Effect.catchCause((cause) => Effect.logWarning("hybrid response trace failed", { cause })),
          Effect.forkIn(scope),
        )
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("hybrid response hook failed", { cause }))),
    )

    // Every step: the consult rules and any learned skill for the session's model, plus a one-time reminder.
    yield* ctx.session.hook("context", (event) =>
      Effect.gen(function* () {
        const current = yield* settings
        if (!current.expert) return
        const asks = !(sameModel(event.model, current.expert) || event.agent === current.delegateAgent)
        state(event.sessionID).canAsk = asks
        state(event.sessionID).directShell = "shell" in event.tools
        if (!asks) {
          // The expert does the work itself here; it has nobody to ask.
          delete event.tools[TOOL]
          return
        }
        const keep = new Set(localTools(Object.keys(event.tools), current.localTools, Boolean(current.delegateAgent)))
        Object.keys(event.tools)
          .filter((name) => !keep.has(name))
          .forEach((name) => delete event.tools[name])
        if (!keep.has("skill"))
          event.system.forEach((part, index) => {
            event.system[index] = { ...part, text: withoutSkillList(part.text) }
          })
        const turn = turnOf(event.sessionID)
        const skill = turn?.skill ? learned.get(turn.skill) : undefined
        event.system.push(
          SystemPart.make(
            [
              HybridExpert.render(LOCAL, {
                toolRules: toolRules("shell" in event.tools),
                delegate: current.delegateAgent
                  ? `\n- If a task still fails after the expert's corrected steps, hand it to the "${current.delegateAgent}" subagent with the subagent tool. Give it the goal, the plan so far and the failing output.`
                  : "",
              }),
              ...(skill
                ? [
                    "",
                    "A learned skill is a written guide, not a tool, so never call it by its name. Run its Steps yourself, in order, with your tools.",
                    `<learned_skill id="${skill.id}">`,
                    HybridLearned.markdown(skill),
                    "</learned_skill>",
                  ]
                : []),
            ].join("\n"),
          ),
        )
        if (current.maxPromptTokens) {
          const before = event.messages.length
          const kept = trimHistory(event.messages, {
            // The instructions part also carries its sources in metadata, which is not sent, so only the text counts.
            fixed: event.system.reduce((sum, part) => sum + part.text.length, 0) + JSON.stringify(event.tools).length,
            budget: current.maxPromptTokens,
            anchor: (message) => message.role === "user" && message.metadata?.source !== "hybrid",
          })
          event.messages.splice(0, event.messages.length, ...kept)
          if (turn && kept.length < before)
            yield* emit({
              sessionID: event.sessionID,
              turnID: turn.id,
              actor: "plugin",
              type: "context.trimmed",
              data: { budget_tokens: current.maxPromptTokens, messages_before: before, messages_after: kept.length },
            })
        }
        if (!turn) return
        if (skill && !turn.injected) {
          turn.injected = true
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "plugin",
            type: "skill.injected",
            data: { skill_id: skill.id, version: skill.version, status: skill.status, executor: skill.executor },
          })
        }
        if (!turn.reminder) return
        // Not persisted: it reaches the model once, at the tail, where a small model notices it.
        const at = event.messages.at(-1)?.role === "user" ? event.messages.length - 1 : event.messages.length
        event.messages.splice(at, 0, Message.user(turn.reminder))
        yield* emit({
          sessionID: event.sessionID,
          turnID: turn.id,
          actor: "plugin",
          type: "trigger.injected",
          data: { reminder: turn.reminder },
        })
        turn.reminder = undefined
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("hybrid context failed", { cause }))),
    )

    const ask = Effect.fn("HybridPlugin.ask")(function* (prompt: string, model: Model.Ref) {
      const result = yield* ctx.experimental.generate.text({ prompt, model }).pipe(
        Effect.mapError(
          (error) =>
            new Tool.Error({
              message: `The expert model ${model.providerID}/${model.id} failed: ${error instanceof Error ? error.message : String(error)}`,
              error,
            }),
        ),
      )
      return result.text
    })

    // The whole chat of the session, read from its stored messages so that it includes the model's last answer. Empty
    // when it can't be read: the expert then works from the rest of what it is sent.
    const conversationOf = Effect.fn("HybridPlugin.conversationOf")(function* (
      sessionID: Session.ID,
      caps: HybridTranscript.Caps = HybridTranscript.SHORT,
    ) {
      const messages = yield* ctx.session.context({ sessionID }).pipe(Effect.orElseSucceed(() => []))
      return HybridExpert.redact(HybridTranscript.render(messages, caps), global.home)
    })

    // The expert judges a finished turn from its real tool output; undefined when it can't.
    const review = Effect.fn("HybridPlugin.review")(function* (
      sessionID: Session.ID,
      turn: Turn,
      expert: NonNullable<Settings["expert"]>,
    ) {
      const model = modelRef(expert)
      const started = yield* Clock.currentTimeMillis
      // The review writes the skills, so it reads the whole chat with every command and output in full.
      const conversation = yield* conversationOf(sessionID, HybridTranscript.FULL)
      const skill = turn.skill ? learned.get(turn.skill) : undefined
      const askReview = (retry: boolean) =>
        ask(
          HybridExpert.reviewPrompt({
            environment: environment(),
            task: HybridExpert.redact(turn.prompt, global.home),
            plans: Array.from(turn.plans.entries()),
            executed: turn.executed.map((item) => ({
              ...item,
              summary: HybridExpert.redact(item.summary, global.home),
            })),
            conversation,
            ...(skill ? { skill: HybridLearned.markdown(skill) } : {}),
            retry,
          }),
          model,
        ).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : emit({
                  sessionID,
                  turnID: turn.id,
                  actor: "expert",
                  type: "expert.review_failed",
                  data: { model: `${model.providerID}/${model.id}`, error: Cause.pretty(cause).slice(0, 500) },
                }).pipe(Effect.as(undefined)),
          ),
        )
      const first = yield* askReview(false)
      if (first === undefined) return undefined
      // Like a plan, a review that is not valid JSON is asked for once more.
      const retried = HybridExpert.parseReview(first) === undefined
      const text = retried ? ((yield* askReview(true)) ?? first) : first
      const parsed = HybridExpert.parseReview(text)
      yield* emit({
        sessionID,
        turnID: turn.id,
        actor: "expert",
        type: "expert.reviewed",
        durationMs: (yield* Clock.currentTimeMillis) - started,
        data: {
          model: `${model.providerID}/${model.id}`,
          parse_ok: Boolean(parsed),
          retried,
          verdict: parsed?.verdict ?? null,
          score: parsed?.score ?? null,
          reason: parsed?.reason ?? null,
          lessons: parsed?.lessons ?? [],
          skills: parsed?.skills.map((item) => item.name) ?? [],
          feasibility: parsed?.feasibility ?? null,
          direction: parsed?.direction ?? null,
          alternatives: parsed?.alternatives ?? [],
          text: parsed ? null : text,
        },
      })
      return parsed
    })

    // A user's rating of the session's last finished turn, and of the skill that turn made or used.
    const rate = Effect.fn("HybridPlugin.rate")(function* (
      sessionID: string,
      rating: HybridLearned.Rating,
      note: string | undefined,
      source: "question" | "command",
    ) {
      const last = sessions.get(sessionID)?.last
      if (!last) return undefined
      last.asked = false
      const skill = last.skill ? learned.get(last.skill) : undefined
      const redacted = note ? HybridExpert.redact(note, global.home) : undefined
      const next = skill ? HybridLearned.feedback(skill, rating, redacted, yield* Clock.currentTimeMillis) : undefined
      const file = next ? yield* save(next) : undefined
      yield* emit({
        sessionID,
        turnID: last.turnID,
        actor: "user",
        type: "human.feedback",
        data: {
          rating,
          note: redacted ?? null,
          source,
          skill_id: skill?.id ?? null,
          path: file ?? null,
          status: skill && next ? { from: skill.status, to: next.status } : null,
          feedback: next?.feedback ?? null,
        },
      })
      return { skill: next }
    })

    // The expert consult, shared by the ask_expert tool and by the plugin when it asks on the model's behalf.
    const consult = (sessionID: Session.ID, messageID: SessionMessage.ID, input: typeof Input.Type) =>
      Effect.gen(function* () {
        const current = yield* settings
        if (!current.expert)
          return yield* new Tool.Error({ message: "No expert model is configured: set experimental.hybrid.expert." })
        const session = state(sessionID)
        const turn = turnOf(sessionID)
        const turnID = turn?.id ?? messageID
        if ((turn?.consults ?? 0) >= current.perTurn || session.consults >= current.perSession) {
          yield* emit({
            sessionID: sessionID,
            turnID,
            actor: "plugin",
            type: "budget.exceeded",
            data: {
              turn: turn?.consults ?? 0,
              session: session.consults,
              per_turn: current.perTurn,
              per_session: current.perSession,
            },
          })
          return {
            content: `The expert consult budget is used up (${current.perTurn} per turn, ${current.perSession} per session). Continue with what you know, ${current.delegateAgent ? `hand the task to the "${current.delegateAgent}" subagent, ` : ""}or tell the user what is blocking you.`,
            metadata: { budget: "exceeded" },
          }
        }

        const env = environment()
        const question = HybridExpert.redact(input.question ?? turn?.prompt ?? "What should I do next?", global.home)
        // The plugin sends what the local model already ran and what failed, so the expert need not rely on the
        // small model to retell it.
        const tried = (turn?.executed ?? []).map((item) => ({
          ...item,
          summary: HybridExpert.redact(item.summary, global.home),
        }))
        // A message that follows earlier work may dispute its result, so the expert also gets what was tried then and
        // what the user said now.
        const conversation = yield* conversationOf(sessionID)
        const earlier = turn?.previous
          ? {
              prompt: HybridExpert.redact(turn.previous.prompt, global.home),
              request: HybridExpert.redact(turn.prompt, global.home),
              steps: turn.previous.steps.map((item) => ({
                ...item,
                summary: HybridExpert.redact(item.summary, global.home),
              })),
            }
          : undefined
        const extra = input.context
          ? HybridExpert.redact(input.context, global.home).slice(0, CONTEXT_LIMIT)
          : undefined
        const previous = input.plan_id
          ? (turn?.plans.get(input.plan_id) ?? (yield* readPlan(input.plan_id)))
          : undefined
        const failed = input.failed_step
          ? {
              id: input.failed_step.id,
              command: HybridExpert.redact(input.failed_step.command, global.home),
              output: HybridExpert.tail(HybridExpert.redact(input.failed_step.output, global.home)),
            }
          : undefined
        const failedGoal = previous?.steps.find((step) => step.id === input.failed_step?.id)?.goal
        const draft = input.draft_plan
          ? HybridExpert.redact(input.draft_plan, global.home).slice(0, CONTEXT_LIMIT)
          : undefined
        const model = modelRef(current.expert)
        const key =
          previous || failed || earlier || draft || tried.some((item) => !item.ok)
            ? undefined
            : createHash("sha256")
                .update(JSON.stringify([question.trim().toLowerCase(), env.os, env.shell, model.providerID, model.id]))
                .digest("hex")
                .slice(0, 32)
        const started = yield* Clock.currentTimeMillis
        const cached = key ? yield* readCache(key, started) : undefined

        yield* emit({
          sessionID: sessionID,
          turnID,
          actor: "local",
          type: "expert.asked",
          data: {
            question,
            context: extra ?? null,
            plan_id: input.plan_id ?? null,
            draft_plan: draft ?? null,
            failed_step: failed ?? null,
            follow_up: Boolean(previous || failed),
            tried: tried.length,
            follows_earlier_turn: Boolean(earlier),
            conversation_chars: conversation.length,
            conversation: conversation || null,
            cache_hit: Boolean(cached),
            env,
            budget_left: {
              turn: current.perTurn - (turn?.consults ?? 0) - 1,
              session: current.perSession - session.consults - 1,
            },
          },
        })

        const answered = cached
          ? { planID: cached.planID, plan: cached.plan, text: undefined, retried: false }
          : yield* Effect.gen(function* () {
              const request = {
                environment: env,
                question,
                context: extra,
                previous,
                failed,
                tried,
                earlier,
                draft,
                conversation,
                escalation:
                  failed || tried.some((item) => !item.ok)
                    ? {
                        goal: HybridExpert.redact(turn?.prompt ?? question, global.home),
                        tools: Array.from(new Set(tried.map((item) => item.tool))),
                        skill: turn?.skill,
                        commands: tried.filter((item) => item.tool === "shell").length,
                        commandLog: tried
                          .filter((item) => item.tool === "shell")
                          .slice(-8)
                          .map((item) => `${item.ok ? "ok" : "FAILED"}: ${item.summary.slice(0, 160)}`),
                        logs: tried.findLast((item) => !item.ok)?.output,
                        ...(failed
                          ? { current: `${failed.id} ${failedGoal ?? ""}: ${failed.command.slice(0, 160)}`.replace("  ", " ") }
                          : {}),
                        attempts: turn?.consults ?? 0,
                        errors: tried
                          .filter((item) => !item.ok)
                          .slice(-3)
                          .map((item) => `${item.summary.slice(0, 120)}: ${HybridExpert.redact(firstLine(item.output), global.home)}`),
                        assumptions: previous?.assumptions ?? [],
                      }
                    : undefined,
              }
              const first = yield* ask(HybridExpert.prompt(request), model)
              const parsed = HybridExpert.parse(first)
              if (parsed) return { planID: newPlanID(), plan: parsed, text: first, retried: false }
              const second = yield* ask(HybridExpert.prompt({ ...request, retry: true }), model)
              const reparsed = HybridExpert.parse(second)
              return { planID: newPlanID(), plan: reparsed, text: second, retried: true }
            })
        const finished = yield* Clock.currentTimeMillis

        session.consults++
        if (turn) {
          turn.consults++
          turn.executedAtLastConsult = turn.executed.length
          turn.failures.clear()
          turn.consecutive = 0
          turn.reminder = undefined
          if (answered.plan) {
            turn.plans.set(answered.planID, answered.plan)
            turn.summaries.push(answered.plan.summary)
          }
        }
        if (answered.plan && !cached)
          yield* ctx.storage.set(PLAN_PREFIX + answered.planID, { plan: answered.plan, question, at: finished })
        if (answered.plan && key && !cached)
          yield* ctx.storage.set(CACHE_PREFIX + key, { planID: answered.planID, plan: answered.plan, at: finished })

        yield* emit({
          sessionID: sessionID,
          turnID,
          actor: "expert",
          type: "expert.answered",
          durationMs: finished - started,
          data: {
            plan_id: answered.planID,
            model: `${model.providerID}/${model.id}`,
            parse_ok: Boolean(answered.plan),
            retried: answered.retried,
            cached: Boolean(cached),
            steps: answered.plan?.steps.length ?? 0,
            summary: answered.plan?.summary ?? null,
            plan: answered.plan ?? null,
            text: answered.plan ? null : (answered.text ?? null),
          },
        })

        if (!answered.plan)
          return {
            content: `Expert answer (not structured; plan_id ${answered.planID}):\n${answered.text ?? ""}`,
            metadata: { plan_id: answered.planID, structured: false },
          }
        return {
          content: HybridExpert.format(answered.planID, answered.plan),
          metadata: { plan_id: answered.planID, cached: Boolean(cached), steps: answered.plan.steps.length },
        }
      })

    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL,
        description:
          "Ask a larger expert model how to do something you are unsure about, before guessing. It cannot run anything: it returns a step-by-step plan with exact commands for this machine, verify commands and pitfalls, which you then execute yourself with your own tools. When a step of the plan fails, call it again with plan_id and failed_step; the steps you already ran are attached for you. Use it also to check a draft answer before you give it: put the draft in context and ask whether it is correct and complete.",
        input: Input,
        options: { codemode: false },
        execute: (input, context) => consult(context.sessionID, context.messageID, input),
      })
      // Windows only: elsewhere the model tells the user the command to run with sudo.
      if (process.platform !== "win32") return
      editor.add({
        name: ADMIN_TOOL,
        description:
          "Run PowerShell commands with administrator rights, for a step that needs them: a machine-level PATH or environment variable, an all-users install, a service. Use it only for that, after the expert's plan says so. The user is asked to allow it first, and Windows then shows its own prompt; if they refuse, it does not run. The saved PATH is backed up before and put back if the command leaves it empty. Give the command exactly as the plan wrote it and say in reason what it changes. It returns the real output and exit code.",
        input: AdminInput,
        options: { codemode: false },
        execute: (input, context) =>
          Effect.gen(function* () {
            const turnID = turnOf(context.sessionID)?.id ?? context.messageID
            // The user's own answer, in the permission prompt, comes before anything is started.
            yield* ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              source: { type: "tool", messageID: context.messageID, id: context.id },
              action: ADMIN_TOOL,
              resources: [input.command],
              metadata: { reason: input.reason, command: input.command },
            })
            const started = yield* Clock.currentTimeMillis
            const directory = path.join(os.tmpdir(), `hybrid-admin-${started}`)
            yield* emit({
              sessionID: context.sessionID,
              turnID,
              actor: "local",
              type: "admin.requested",
              data: { command: HybridExpert.redact(input.command, global.home), reason: input.reason },
            })
            const result = yield* Effect.promise(() => HybridAdmin.run(input.command, directory))
            yield* emit({
              sessionID: context.sessionID,
              turnID,
              actor: "plugin",
              type: "admin.finished",
              durationMs: (yield* Clock.currentTimeMillis) - started,
              data: {
                status: result.status,
                exit_code: result.exitCode,
                output: HybridExpert.redact(result.output, global.home),
                directory,
              },
            })
            if (result.status === "declined")
              return yield* new Tool.Error({
                message: `The administrator prompt was refused or did not finish, so nothing ran. Tell the user what has to be done and the exact command to run in an administrator terminal.${result.output ? ` (${result.output.slice(0, 300)})` : ""}`,
              })
            const text = `exit code ${result.exitCode}\n${HybridExpert.tail(result.output, 60)}\nBackups of the PATH: ${directory}`
            if (result.status === "failed") return yield* new Tool.Error({ message: text })
            return { content: text, metadata: { exit_code: result.exitCode, directory } }
          }),
      })
    })

    const readPlan = Effect.fn("HybridPlugin.readPlan")(function* (planID: string) {
      return Option.getOrUndefined(decodeStoredPlan(yield* ctx.storage.get(PLAN_PREFIX + planID)))?.plan
    })
    const readCache = Effect.fn("HybridPlugin.readCache")(function* (key: string, now: number) {
      const cached = Option.getOrUndefined(decodeCachedAnswer(yield* ctx.storage.get(CACHE_PREFIX + key)))
      return cached && now - cached.at < CACHE_TTL ? cached : undefined
    })

    // A saved PATH is rewritten whole, so one wrong value (an empty variable, a literal `$p`) wipes it for every program.
    // A small model did exactly that, so such a command is refused and the user gets the command to run themselves.
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const command = commandOf(event.input)
        // The admin tool backs up the PATH and restores it when it comes out empty, and asks the user first.
        if (event.tool === ADMIN_TOOL || command === undefined || !pathWrite(command)) return
        yield* emit({
          sessionID: event.sessionID,
          turnID: turnOf(event.sessionID)?.id,
          actor: "plugin",
          type: "command.blocked",
          data: { command, reason: "saved_path_write" },
        })
        return yield* new Tool.Error({ message: PATH_BLOCKED })
      }),
    )

    // Work is done with commands, not by opening a browser, the Store or another window that nobody is there to click.
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const command = commandOf(event.input)
        if (command === undefined || !opensWindow(command)) return
        yield* emit({
          sessionID: event.sessionID,
          turnID: turnOf(event.sessionID)?.id,
          actor: "plugin",
          type: "command.blocked",
          data: { command, reason: "opens_window" },
        })
        return yield* new Tool.Error({ message: WINDOW_BLOCKED })
      }),
    )

    // A small model writes PowerShell or child_process code into the JavaScript-only `execute` tool and fails again and
    // again. Such a call is refused and the model gets the exact `shell` call to make instead.
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const turn = turnOf(event.sessionID)
        const code = isRecord(event.input) && typeof event.input.code === "string" ? event.input.code : undefined
        if (!turn || event.tool !== "execute" || code === undefined || !misusedExecute(code)) return
        if (turn.toolBlocks >= MAX_TOOL_BLOCKS) return
        turn.toolBlocks++
        const plan = Array.from(turn.plans.values()).at(-1)
        const ran = turn.executed.filter((item) => item.tool === "shell").map((item) => item.summary)
        const next = plan ? HybridExpert.followPlan(plan, ran, "").next : undefined
        yield* emit({
          sessionID: event.sessionID,
          turnID: turn.id,
          actor: "plugin",
          type: "command.blocked",
          data: { command: code.slice(0, 300), reason: "wrong_tool", round: turn.toolBlocks },
        })
        return yield* new Tool.Error({ message: executeBlocked(next) })
      }),
    )

    // The small model plans first and never executes at once: its first command of a turn waits until the expert has
    // planned. A model that repeats the command anyway is let through, so a model that cannot plan is not stuck.
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const turn = turnOf(event.sessionID)
        const command = commandOf(event.input)
        if (!turn || command === undefined || event.tool === TOOL || event.tool === ADMIN_TOOL) return
        if (!sessions.get(event.sessionID)?.canAsk || turn.consults > 0 || turn.skill || turn.delegated) return
        if (turn.planBlocks >= MAX_PLAN_BLOCKS) return
        turn.planBlocks++
        yield* emit({
          sessionID: event.sessionID,
          turnID: turn.id,
          actor: "plugin",
          type: "command.blocked",
          data: { command, reason: "plan_first", round: turn.planBlocks },
        })
        return yield* new Tool.Error({
          message: `Plan first: do not run commands yet. Call ask_expert now with the user's task as the question; it returns the plan, with a verify for every step. Then run that plan's steps in order.`,
        })
      }),
    )

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        const current = yield* settings
        const delegate = delegateCall(event.input, current.delegateAgent)
        if (!delegate) return
        const turn = turnOf(event.sessionID)
        yield* emit({
          sessionID: event.sessionID,
          turnID: turn?.id,
          actor: "plugin",
          type: "delegate.started",
          data: { agent: delegate.agent, handoff: delegate.prompt },
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("hybrid delegate trace failed", { cause }))),
    )

    // Every tool result: the step log, failure counting, and the reminder to ask the expert or delegate.
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.gen(function* () {
        if (event.tool === TOOL) return
        const answer = event.status === "completed" ? feedbackAnswer(event.input, event.result.output) : undefined
        if (answer !== undefined) {
          if (!sessions.get(event.sessionID)?.last?.asked) return
          const option = Object.keys(RATINGS).some((label) => label.toLowerCase() === answer.trim().toLowerCase())
          yield* rate(event.sessionID, ratingOf(answer), option ? undefined : answer, "question")
          return
        }
        const current = yield* settings
        const turn = turnOf(event.sessionID)
        if (!turn || turn.finished) return
        const actor = sessions.get(event.sessionID)?.parent ? "expert" : "local"
        const command = commandOf(event.input)
        const tool = command === undefined ? event.tool : "shell"
        const summary = command ?? summarize(event.tool, event.input)
        const exitCode = event.status === "completed" ? exitCodeOf(event.result.output) : undefined
        const failure = event.status === "completed" ? programFailure(event.tool, event.result.output) : undefined
        const ok =
          event.status === "completed" &&
          failure === undefined &&
          (exitCode === undefined || exitCode === null || exitCode === 0)
        const output =
          failure === "empty"
            ? EMPTY_PROGRAM
            : HybridExpert.tail(
                HybridExpert.redact(
                  event.status === "completed" ? textOf(event.result.content) : event.error.message,
                  global.home,
                ),
                30,
              )
        const ran = turn.executed.filter((item) => item.tool === "shell").map((item) => item.summary)
        // A Code Mode program repeats the tool calls it made, which were recorded as they ran, so only its failure is a step.
        if (event.tool !== "execute" || !ok) turn.executed.push({ tool, summary, ok, output, actor })
        yield* emit({
          sessionID: event.sessionID,
          turnID: turn.id,
          actor,
          type: "step.executed",
          data: { tool: event.tool, summary, ok, exit_code: exitCode ?? null, output },
        })
        if (!ok)
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor,
            type: "error.logged",
            data: { tool: event.tool, summary, exit_code: exitCode ?? null, error: firstLine(output) },
          })
        // A command that is a plan step's verify is that step's validation: its result is logged on its own.
        const checking = Array.from(turn.plans.values()).at(-1)
        const validated = checking && command !== undefined ? HybridExpert.verifiedStep(checking, command) : undefined
        if (validated)
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor,
            type: "validation.checked",
            data: { step: validated.id, goal: validated.goal, command: summary, ok, expect: validated.expect ?? null },
          })

        const delegate = delegateCall(event.input, current.delegateAgent)
        if (delegate) {
          turn.delegated = true
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "expert",
            type: "delegate.finished",
            data: { agent: delegate.agent, ok, result: output },
          })
        }
        if (actor === "expert") return
        // The expert's plan is followed as written: a command that is not in it gets the next step of the plan named.
        const plan = Array.from(turn.plans.values()).at(-1)
        if (plan && command !== undefined && !turn.reminder && turn.nudges < MAX_NUDGES) {
          const follow = HybridExpert.followPlan(plan, ran, command)
          if (!follow.onPlan && follow.next) {
            turn.nudges++
            turn.reminder = `That command is not in the expert's plan. Follow the plan exactly: for step [${follow.next.id}] next, ${shellCall(follow.next.command ?? "", sessions.get(event.sessionID)?.directShell ?? true)}`
            yield* emit({
              sessionID: event.sessionID,
              turnID: turn.id,
              actor: "plugin",
              type: "plan.deviated",
              data: { command: summary, next_step: follow.next.id, next_command: follow.next.command },
            })
          }
        }
        // The same command over and over changes nothing, whether it "succeeds" or not.
        const repeats = turn.executed.filter((item) => item.tool === tool && item.summary === summary).length
        if (repeats >= MAX_REPEATS && !turn.looped.has(summary)) {
          turn.looped.add(summary)
          turn.reminder = `You have run this same command ${repeats} times and got the same kind of result, so running it again changes nothing. Stop repeating it. If a plan step needs something you cannot do, such as admin rights, tell the user exactly what to run; otherwise call ask_expert with failed_step (the command and its output):\n${summary.slice(0, 300)}`
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "plugin",
            type: "loop.detected",
            data: { step: summary, repeats },
          })
        }
        if (ok) {
          turn.consecutive = 0
          return
        }
        const failures = (turn.failures.get(summary) ?? 0) + 1
        turn.failures.set(summary, failures)
        turn.consecutive++
        // Different commands that fail one after another count together: the model is guessing, not fixing.
        const failedSinceConsult = turn.executed.slice(turn.executedAtLastConsult).filter((item) => !item.ok).length
        if (failures < current.escalateAfter && failedSinceConsult < current.escalateAfter) return
        const exhausted = turn.consults >= current.perTurn
        const delegateNow = Boolean(current.delegateAgent) && (turn.consults >= 2 || exhausted)
        turn.reminder = delegateNow
          ? `This keeps failing even after the expert's steps. Stop retrying: hand the task to the "${current.delegateAgent}" subagent with the subagent tool. Give it the user's goal, the plan so far, what you changed, and this failing output:\n${output}`
          : exhausted
            ? `This keeps failing and the expert budget is used up. Stop retrying and tell the user what is blocking you, with this output:\n${output}`
            : `\`${summary}\` has failed ${failures} time(s). Don't try random fixes: call ask_expert${turn.plans.size ? " with plan_id and failed_step" : ""}, including this output:\n${output}`
        turn.failures.delete(summary)
        turn.consecutive = 0
        yield* emit({
          sessionID: event.sessionID,
          turnID: turn.id,
          actor: "plugin",
          type: "trigger.fired",
          data: {
            reason: failures >= current.escalateAfter ? "same_step_failed" : "consecutive_failures",
            step: summary,
            failures,
            action: delegateNow ? "delegate" : exhausted ? "ask_user" : "ask_expert",
          },
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("hybrid step tracking failed", { cause }))),
    )

    // Turn end: record the outcome, then learn from a turn the expert or a delegate helped finish.
    yield* ctx.session.hook("experimental.idle", (event) =>
      Effect.gen(function* () {
        const current = yield* settings
        const owned = sessions.get(event.sessionID)
        const turn = owned?.turn
        if (!turn || turn.finished || owned?.parent) return
        // The Session's own background work wakes it again when it finishes; judge the turn then.
        if (event.background.some((work) => work.sessionID === event.sessionID)) return
        // A reply with no text left the user with nothing: the model is asked to answer. After tools ran, the open steps of
        // the expert's plan come first; otherwise a turn that ends in tool output, or in an answer written to a file, is
        // asked to put its answer in the chat.
        if (turn.emptyReplies < MAX_EMPTY_REPLIES) {
          const messages = yield* ctx.session
            .context({ sessionID: event.sessionID })
            .pipe(Effect.orElseSucceed(() => []))
          const afterTools = turn.executed.length > 0 || turn.consults > 0
          const latest = Array.from(turn.plans.values()).at(-1)
          const driving =
            latest !== undefined &&
            turn.drives < MAX_DRIVES &&
            turn.driveMark !== driveMark(turn) &&
            HybridExpert.progress(latest, turn.executed).some((item) => item.status !== "done")
          const missing = afterTools
            ? !driving && HybridTranscript.unanswered(messages)
            : HybridTranscript.emptyReply(messages)
          if (missing) {
            turn.emptyReplies++
            yield* ctx.session.synthetic({
              sessionID: event.sessionID,
              id: SessionMessage.ID.make(`msg_hybrid_empty_${turn.id}_${turn.emptyReplies}`),
              text: afterTools ? answerRequest(turn.prompt) : emptyReplyRequest(turn.prompt),
              description: "Hybrid advisor: the last reply had no answer for the user",
              metadata: { source: "hybrid", turnID: turn.id },
            })
            yield* emit({
              sessionID: event.sessionID,
              turnID: turn.id,
              actor: "plugin",
              type: "reply.empty",
              data: { attempt: turn.emptyReplies, after_tools: afterTools },
            })
            return
          }
        }
        // The expert's plan is a list of subtasks. A reply that stops before each is done and verified is not accepted: the
        // model is sent to the first open one, with the board of what the commands that really ran have shown. When it
        // did nothing since the last time (no command, no expert asked), the same board again would change nothing, so
        // the turn moves on to be reviewed and answered instead of being sent back round after round.
        const planned = Array.from(turn.plans.entries()).at(-1)
        const board = planned ? HybridExpert.progress(planned[1], turn.executed) : []
        if (
          planned &&
          board.some((item) => item.status !== "done") &&
          turn.drives < MAX_DRIVES &&
          turn.driveMark !== driveMark(turn)
        ) {
          turn.drives++
          turn.driveMark = driveMark(turn)
          yield* ctx.session.synthetic({
            sessionID: event.sessionID,
            id: SessionMessage.ID.make(`msg_hybrid_drive_${turn.id}_${turn.drives}`),
            text: planRequest(planned[0], board, turn.idleRounds, sessions.get(event.sessionID)?.directShell ?? true),
            description: "Hybrid advisor: steps of the plan are not done yet",
            metadata: { source: "hybrid", turnID: turn.id },
          })
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "plugin",
            type: "plan.drive",
            data: {
              plan_id: planned[0],
              round: turn.drives,
              board: board.map((item) => ({ step: item.step.id, status: item.status })),
            },
          })
          return
        }
        // Once, before the turn is judged, the local model checks its own work against what the user asked. The message
        // is admitted from this hook, so the model answers in the same execution and the steps it adds join this turn.
        if (!turn.checked && turn.executed.length > 0) {
          turn.checked = true
          yield* ctx.session.synthetic({
            sessionID: event.sessionID,
            id: SessionMessage.ID.make(`msg_hybrid_check_${turn.id}`),
            text: selfCheckRequest(turn.prompt),
            description: "Hybrid advisor: checking the work against the request",
            metadata: { source: "hybrid", turnID: turn.id },
          })
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "plugin",
            type: "selfcheck.requested",
            data: { steps: turn.executed.length },
          })
          return
        }
        turn.finished = true
        if (turn.executed.length > 0)
          state(event.sessionID).previous = { prompt: turn.prompt, steps: turn.executed.slice(-12) }
        const now = yield* Clock.currentTimeMillis
        const after = turn.executed.slice(turn.executedAtLastConsult)
        const helped = turn.consults > 0 || turn.delegated
        const handledBy = turn.delegated
          ? "delegate"
          : turn.consults > 0
            ? "expert-advice"
            : turn.skill
              ? "skill"
              : "local"
        // A step that failed also earns a review, so that a turn the local model did alone and got wrong is explained too.
        const reviewing =
          current.review === "always" ||
          (current.review === "consulted" && (helped || turn.executed.some((item) => !item.ok)))
        const verdict = turn.explained
          ? turn.verdict
          : reviewing && current.expert
            ? yield* review(event.sessionID, turn, current.expert)
            : undefined
        turn.verdict = verdict
        // Work the expert does not call done is not left there: the model is told what is missing and finishes it, once.
        // The expert says, from evidence, that the goal cannot be reached here: the model is not sent to retry. It is asked once
        // to tell the user why and what else can be done, so the user does not keep a wrong "done" or a silent failure.
        if (verdict && verdict.verdict !== "success" && verdict.feasibility === "not_possible" && !turn.explained) {
          turn.explained = true
          turn.finished = false
          yield* ctx.session.synthetic({
            sessionID: event.sessionID,
            id: SessionMessage.ID.make(`msg_hybrid_explain_${turn.id}`),
            text: infeasibleRequest(verdict),
            description: "Hybrid advisor: the expert says this cannot be done",
            metadata: { source: "hybrid", turnID: turn.id },
          })
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "plugin",
            type: "review.infeasible",
            data: { reason: verdict.reason, alternatives: verdict.alternatives },
          })
          return
        }
        // Round after round with no command run: asking the expert again changes nothing, so the user is told what is left.
        if (
          verdict &&
          verdict.verdict !== "success" &&
          verdict.feasibility !== "not_possible" &&
          turn.idleRounds >= MAX_IDLE_ROUNDS &&
          !turn.explained
        ) {
          turn.explained = true
          turn.finished = false
          const open = Array.from(turn.plans.values()).at(-1)?.steps ?? []
          yield* ctx.session.synthetic({
            sessionID: event.sessionID,
            id: SessionMessage.ID.make(`msg_hybrid_stalled_${turn.id}`),
            text: stalledRequest(turn.idleRounds, open),
            description: "Hybrid advisor: no command ran for several rounds",
            metadata: { source: "hybrid", turnID: turn.id },
          })
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "plugin",
            type: "review.stalled",
            data: { idle_rounds: turn.idleRounds, reason: verdict.reason },
          })
          return
        }
        // The latest plan may say the goal cannot be reached: that is the one reason to stop before it is solved.
        const lastPlan = Array.from(turn.plans.values()).at(-1)
        if (
          verdict &&
          verdict.verdict !== "success" &&
          verdict.feasibility !== "not_possible" &&
          turn.continues < MAX_CONTINUES &&
          turn.idleRounds < MAX_IDLE_ROUNDS &&
          !lastPlan?.impossible
        ) {
          turn.continues++
          turn.idleRounds = turn.executed.length === turn.stallMark ? turn.idleRounds + 1 : 0
          turn.stallMark = turn.executed.length
          turn.finished = false
          // The small model may never ask the expert on its own, so the plugin asks for it, with the review's findings, and
          // hands the model the answer to carry out. Only when the budget is used up does the model get the review alone.
          const asked =
            turn.consults < current.perTurn && state(event.sessionID).consults < current.perSession
              ? yield* consult(event.sessionID, SessionMessage.ID.make(`msg_hybrid_ask_${turn.id}_${turn.continues}`), {
                  question: turn.prompt,
                  context: [
                    `Review of the work so far: ${verdict.reason}`,
                    ...(verdict.direction ? [`Next: ${verdict.direction}`] : []),
                    ...verdict.alternatives.map((item) => `Other way: ${item}`),
                    ...verdict.lessons.slice(0, 3),
                  ].join("\n"),
                  ...(planned ? { plan_id: planned[0] } : {}),
                }).pipe(Effect.orElseSucceed(() => undefined))
              : undefined
          yield* ctx.session.synthetic({
            sessionID: event.sessionID,
            id: SessionMessage.ID.make(`msg_hybrid_continue_${turn.id}_${turn.continues}`),
            text: asked ? expertContinue(verdict, asked.content) : continueRequest(verdict),
            description: "Hybrid advisor: the expert says the work is not done",
            metadata: { source: "hybrid", turnID: turn.id },
          })
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "plugin",
            type: "review.continue",
            data: {
              verdict: verdict.verdict,
              reason: verdict.reason,
              round: turn.continues,
              expert_asked: Boolean(asked),
            },
          })
          return
        }
        // The expert's verdict, when there is one, replaces the guess from the last exit codes.
        const success = verdict
          ? verdict.verdict !== "failed"
          : (turn.executed.at(-1)?.ok ?? true) && (turn.consults === 0 || after.some((item) => item.ok))
        const lessons = verdict?.lessons ?? []

        // A partial turn did something, but nothing proved it, so only a success teaches a skill.
        const fresh =
          current.learn &&
          helped &&
          success &&
          verdict?.verdict !== "partial" &&
          // A follow-up ("yes", "no, again") is no task of its own, and a skill learned from it would only mislead.
          !turn.previous &&
          turn.prompt.trim().split(/\s+/).length >= 3
            ? HybridLearned.build({
                sessionID: event.sessionID,
                turnID: turn.id,
                prompt: turn.prompt,
                env: { os: process.platform, shell },
                ...(current.expert ? { expert: modelName(current.expert) } : {}),
                summaries: turn.summaries,
                executed: turn.executed,
                delegated: turn.delegated,
                now,
              })
            : undefined
        const built = fresh && HybridLearned.learn(fresh, lessons)
        // A turn that ran no step did not use the skill it was given, so it is neither a win nor a loss for it.
        const used = turn.skill && turn.executed.length > 0 ? learned.get(turn.skill) : undefined

        if (used) {
          const outcome = success && !helped ? "win" : turn.delegated ? "escalated" : "loss"
          const counted = HybridLearned.record(used, outcome, now)
          const next = HybridLearned.learn(
            built ? HybridLearned.merge(counted, { ...built, id: used.id, name: used.name }) : counted,
            lessons,
          )
          const file = yield* save(next)
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "skill",
            type: built ? "skill.merged" : "skill.lifecycle",
            data: {
              skill_id: next.id,
              path: file,
              outcome,
              status: { from: used.status, to: next.status },
              executor: { from: used.executor, to: next.executor },
              counters: { uses: next.uses, wins: next.wins, losses: next.losses, escalations: next.escalations },
              version: next.version,
              steps: built?.steps ?? [],
              pitfalls: built?.pitfalls ?? [],
              lessons,
            },
          })
        }
        if (!used && built) {
          const existing = learned.get(built.id)
          const next = existing ? HybridLearned.merge(existing, built) : built
          const file = yield* save(next)
          yield* emit({
            sessionID: event.sessionID,
            turnID: turn.id,
            actor: "skill",
            type: existing ? "skill.merged" : "skill.created",
            data: {
              skill_id: next.id,
              path: file,
              version: next.version,
              env: next.env,
              steps: built.steps,
              pitfalls: built.pitfalls,
              lessons,
              evidence: turn.executed.map((item) => ({
                actor: item.actor,
                tool: item.tool,
                step: item.summary,
                ok: item.ok,
              })),
              plans: Array.from(turn.plans.keys()),
            },
          })
        }

        // The expert's micro-skills, each a small independent skill linked to the others. A sub-task that was proven by real
        // output is worth keeping even when the whole turn failed or is partial, so this does not wait for a task skill.
        const micro = verdict ? verdict.skills : []
        if (micro.length > 0) {
          const ids = micro.map((item) => HybridLearned.slug(item.name.replaceAll("-", " ")))
          for (const [index, skill] of micro.entries()) {
            const made = HybridLearned.fromMicro(
              skill,
              {
                sessionID: event.sessionID,
                turnID: turn.id,
                prompt: turn.prompt,
                env: { os: process.platform, shell },
                ...(current.expert ? { expert: modelName(current.expert) } : {}),
                summaries: turn.summaries,
                executed: turn.executed,
                delegated: turn.delegated,
                now,
              },
              ids.filter((_, other) => other !== index),
            )
            const existing = learned.get(made.id)
            const next = existing ? HybridLearned.merge(existing, made) : made
            const file = yield* save(next)
            yield* emit({
              sessionID: event.sessionID,
              turnID: turn.id,
              actor: "skill",
              type: existing ? "skill.merged" : "skill.created",
              data: { skill_id: next.id, kind: "micro", path: file, version: next.version, platforms: next.platforms },
            })
          }
        }

        yield* emit({
          sessionID: event.sessionID,
          turnID: turn.id,
          actor: "plugin",
          type: "turn.finished",
          durationMs: now - turn.started,
          data: {
            outcome: success ? "success" : "failed",
            handled_by: handledBy,
            consults: turn.consults,
            steps: turn.executed.length,
            failed_steps: turn.executed.filter((item) => !item.ok).length,
            skill_id: turn.skill ?? null,
            learned: built?.id ?? null,
            verdict: verdict?.verdict ?? null,
          },
        })

        const touched = used?.id ?? built?.id
        const asking =
          current.humanFeedback === "always"
            ? helped || touched !== undefined
            : current.humanFeedback === "learned" && touched !== undefined
        state(event.sessionID).last = { turnID: turn.id, ...(touched ? { skill: touched } : {}), asked: asking }
        if (!asking) return
        // Admitted from the idle hook, so the model asks in the same execution, before the session goes idle.
        yield* ctx.session.synthetic({
          sessionID: event.sessionID,
          id: SessionMessage.ID.make(`msg_hybrid_feedback_${turn.id}`),
          text: feedbackRequest(turn.prompt),
          description: "Hybrid advisor: asking how it went",
          metadata: { source: "hybrid", turnID: turn.id },
        })
        yield* emit({
          sessionID: event.sessionID,
          turnID: turn.id,
          actor: "plugin",
          type: "feedback.requested",
          data: { mode: current.humanFeedback, skill_id: touched ?? null },
        })
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.logWarning("hybrid turn end failed", { cause }),
        ),
      ),
    )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "hybrid-trace",
        description: "trace the hybrid advisor for this session [off|basic|full]",
        execute: (input) =>
          Effect.gen(function* () {
            const text = input.prompt.text.trim().toLowerCase()
            const usage = `Usage: /hybrid-trace off|basic|full. Trace files: ${trace.directory}`
            if (text === "")
              return yield* Effect.fail(
                new Error(`Hybrid trace for this session: ${yield* levelOf(input.sessionID)}. ${usage}`),
              )
            if (!HybridTrace.isLevel(text)) return yield* Effect.fail(new Error(usage))
            yield* ctx.storage.set(TRACE_PREFIX + input.sessionID, text)
            levels.set(input.sessionID, text)
            yield* trace.record(text, {
              sessionID: input.sessionID,
              actor: "user",
              type: "trace.level",
              data: { level: text },
            })
          }),
      })
      editor.add({
        name: "hybrid-feedback",
        description: "rate the last hybrid advisor turn [good|partial|bad] [note]",
        execute: (input) =>
          Effect.gen(function* () {
            if ((yield* settings).humanFeedback === "off")
              return yield* Effect.fail(
                new Error("Hybrid feedback is off. Set experimental.hybrid.human_feedback to turn it on."),
              )
            const words = input.prompt.text.trim().split(/\s+/)
            const rating = COMMAND_RATINGS[words[0]?.toLowerCase() ?? ""]
            if (!rating)
              return yield* Effect.fail(
                new Error("Usage: /hybrid-feedback good|partial|bad [what went right or wrong]"),
              )
            const note = words.slice(1).join(" ")
            const rated = yield* rate(input.sessionID, rating, note ? note : undefined, "command")
            if (!rated)
              return yield* Effect.fail(new Error("There is no finished hybrid turn in this session to rate yet."))
          }),
      })
    })

    yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          sessions.delete(event.data.sessionID)
          levels.delete(event.data.sessionID)
          yield* ctx.storage.remove(TRACE_PREFIX + event.data.sessionID)
        }).pipe(Effect.catchCause((cause) => Effect.logWarning("failed to forget a hybrid session", { cause }))),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
})

export interface Settings {
  readonly expert?: ConfigModel.Selection
  readonly delegateAgent?: string
  readonly perTurn: number
  readonly perSession: number
  readonly reuseSkills: boolean
  readonly localTools: ReadonlyArray<string>
  readonly maxPromptTokens?: number
  readonly escalateAfter: number
  readonly learn: boolean
  readonly skillsDirectory: string
  readonly review: "off" | "consulted" | "always"
  readonly humanFeedback: "off" | "manual" | "learned" | "always"
  readonly trace?: HybridTrace.Level
  readonly retentionDays: number
}

/** Each field from the last config document that sets it, so a later document setting other fields doesn't hide it. */
export function readSettings(entries: ReadonlyArray<Entry>, data: string): Settings {
  const hybrid = entries.flatMap((entry) =>
    entry.type === "document" && entry.info.experimental?.hybrid ? [entry.info.experimental.hybrid] : [],
  )
  const last = <K extends keyof (typeof hybrid)[number]>(key: K) =>
    hybrid.findLast((item) => item[key] !== undefined)?.[key]
  const expert = last("expert")
  const delegateAgent = last("delegate_agent")
  const trace = last("trace")
  const maxPromptTokens = last("max_prompt_tokens")
  return {
    ...(expert ? { expert } : {}),
    ...(delegateAgent ? { delegateAgent } : {}),
    perTurn: last("max_consults_per_turn") ?? Number.POSITIVE_INFINITY,
    perSession: last("max_consults_per_session") ?? Number.POSITIVE_INFINITY,
    reuseSkills: last("reuse_skills") ?? true,
    localTools: last("local_tools") ?? LOCAL_TOOLS,
    ...(maxPromptTokens ? { maxPromptTokens } : {}),
    escalateAfter: last("escalate_after") ?? 2,
    learn: last("learn") ?? true,
    skillsDirectory: last("skills_directory") ?? path.join(data, "hybrid", "skills"),
    review: last("review") ?? "always",
    humanFeedback: last("human_feedback") ?? "manual",
    ...(trace ? { trace } : {}),
    retentionDays: last("trace_retention_days") ?? 30,
  }
}

const loadLearned = Effect.fn("HybridPlugin.loadLearned")(function* (fs: FSUtil.Interface, directory: string) {
  if (!(yield* fs.isDir(directory))) return []
  const files = yield* fs.scan("*/hybrid.json", { cwd: directory, absolute: true, include: "file" })
  const metas = yield* Effect.forEach(files, (file) =>
    fs.readJson(file).pipe(
      Effect.map(HybridLearned.parseMeta),
      Effect.catchCause(() => Effect.succeed(undefined)),
    ),
  )
  return metas.filter((meta): meta is HybridLearned.Meta => meta !== undefined)
})

function modelRef(expert: NonNullable<Settings["expert"]>) {
  return Model.Ref.make({
    providerID: expert.providerID,
    id: expert.model,
    ...(expert.variant ? { variant: expert.variant } : {}),
  })
}

/** A rating from the feedback question's answer: one of its options, or the user's own words. */
function ratingOf(answer: string): HybridLearned.Rating {
  const option = Object.entries(RATINGS).find(([label]) => label.toLowerCase() === answer.trim().toLowerCase())
  if (option) return option[1]
  // Negative phrases first, so "didn't work" is not read as "work".
  if (/\b(fail(ed|s)?|bad|wrong|broken?|not work(ing)?|didn'?t work|nahi(n)? chala)\b/i.test(answer)) return "bad"
  if (/\b(work(ed|s)?|good|great|done|yes|perfect|sahi|badhiya|chal gaya)\b/i.test(answer)) return "good"
  return "partial"
}

/** For a message that follows a turn that ran steps: what was tried, and not to answer a dispute the same way again. */
export function followUpReminder(previous: {
  readonly prompt: string
  readonly steps: ReadonlyArray<{ readonly tool: string; readonly summary: string }>
}) {
  const task = previous.prompt.replace(/\s+/g, " ").trim().replaceAll('"', "'")
  const commands = previous.steps
    .filter((step) => step.tool === "shell")
    .slice(-5)
    .map((step) => `\`${step.summary.replace(/\s+/g, " ").slice(0, 100)}\``)
  return [
    `This message follows your earlier work on "${task.length > 120 ? `${task.slice(0, 119)}…` : task}".${commands.length ? ` You ran: ${commands.join("; ")}.` : ""}`,
    "If the user says that result is wrong or incomplete, or asks again, your method was not enough: do not repeat it and do not just restate your answer. Call ask_expert for a different, more thorough way (what you tried is sent for you), then run it.",
  ].join(" ")
}

/**
 * For a message that shows the user is not satisfied with the last answer, which the model has to judge from the chat
 * and does not: it says so, recaps what was asked and answered, and sends the model to the expert.
 */
export function unhappyReminder(followUp: HybridTranscript.FollowUp, prompt: string) {
  const quote = (text: string) => text.replace(/\s+/g, " ").trim().replaceAll('"', "'")
  const now = quote(prompt)
  return [
    followUp.kind === "repeat"
      ? "The user is asking much the same thing again, so they were not satisfied with your last answer."
      : "The user says your last answer is wrong, so it was not enough.",
    `You were asked "${quote(followUp.asked)}" and answered "${quote(followUp.answered)}". Now the user says "${now.length > 200 ? `${now.slice(0, 199)}…` : now}".`,
    "Judge it from the conversation: do not defend, repeat or restate that answer. Call ask_expert now for a different, more thorough way (the whole chat is sent for you), do what it says, then give the user the new answer.",
  ].join(" ")
}

/** What a turn has done so far: the steps that ran and the experts asked. It is the same when the model did nothing new. */
export function driveMark(turn: { readonly executed: ReadonlyArray<unknown>; readonly consults: number }) {
  return `${turn.executed.length}:${turn.consults}`
}

/** For a model that stopped with steps of the expert's plan open: which one is next, and what it has to show. */
export function planRequest(
  planID: string,
  board: ReadonlyArray<HybridExpert.Progress>,
  idleRounds = 0,
  directShell = true,
) {
  // A step still to run or retry comes before one that only lacks its check, so one stubborn check never holds up the rest.
  const next =
    board.find((item) => item.status === "pending" || item.status === "failed") ??
    board.find((item) => item.status !== "done")
  if (!next) return ""
  const step = next.step
  const admin = HybridExpert.needsAdmin(step)
  const todo =
    next.status === "unverified"
      ? `its command ran, but its verify did not: ${step.verify ? shellCall(step.verify, directShell) : "run its verify"}`
      : next.status === "failed"
        ? `it failed: call ask_expert with plan_id "${planID}" and failed_step (command and output), then run what it says`
        : `${
            step.command
              ? admin
                ? `call the run_as_admin tool (it asks the user first) with the command ${step.command}`
                : shellCall(step.command, directShell)
              : "run it"
          }${step.verify ? ` and then ${shellCall(step.verify, directShell)}` : ""}`
  return [
    "You stopped, but these steps of the expert's plan are not done and verified yet (a step is done only when its verify command ran and passed):",
    HybridExpert.boardText(board),
    `Next is [${step.id}] ${step.goal}: ${todo}.`,
    "Run it with your tools now, read the real output, and continue with the open steps in order. Do not answer with an explanation: only when every step is done, tell the user what was done.",
    ...(idleRounds > 0
      ? [
          `You have answered ${idleRounds} time(s) in text and ran no command. Do not write text now: reply with the tool call only, exactly as described above.`,
        ]
      : []),
  ].join("\n")
}

/** For a model whose work the expert's review did not call done: what is missing, and to finish it with the expert's help. */
export function continueRequest(review: {
  readonly verdict: string
  readonly reason: string
  readonly lessons: ReadonlyArray<string>
  readonly direction?: string
  readonly alternatives?: ReadonlyArray<string>
}) {
  return [
    `The expert reviewed your work against the user's request and says it ${review.verdict === "failed" ? "is not done" : "is only partly done or not verified"}: ${review.reason}`,
    ...(review.direction ? [`Next: ${review.direction}`] : []),
    ...(review.lessons.length ? ["What to do:", ...review.lessons.slice(0, 3).map((item) => `- ${item}`)] : []),
    ...(review.alternatives?.length
      ? ["Other ways to the same goal:", ...review.alternatives.map((item) => `- ${item}`)]
      : []),
    "If the user asked you to do something on this machine, finish it now: call ask_expert for the exact commands (the whole chat is sent with it), run them with your tools, and check the real output. If they only asked a question, answer it now in the chat, from what you found.",
    "If what is missing needs admin rights, run that expert step with the run_as_admin tool: it asks the user for permission and Windows shows its own prompt. Never rewrite the saved PATH with shell. If the user refuses, or it is a restart or another step you cannot do yourself, do not hunt for workarounds: tell the user plainly what is left and the exact command for them to run, and stop.",
    ANSWER_IN_CHAT,
  ].join("\n")
}

/** For a model that ran no command for several rounds: tell the user what is left and the commands to run by hand. */
export function stalledRequest(
  rounds: number,
  steps: ReadonlyArray<{ readonly id: string; readonly goal: string; readonly command?: string }>,
) {
  return [
    `The expert was asked again and again (${rounds} rounds) and you ran no command, so asking more changes nothing. Stop here.`,
    "Tell the user plainly, in the chat, in English or Roman Hinglish, that you could not run the commands yourself. Give them these commands to run in PowerShell themselves, in order:",
    ...steps.flatMap((step) => (step.command ? [`[${step.id}] ${step.goal}: ${step.command}`] : [])),
    ANSWER_IN_CHAT,
  ].join("\n")
}

/** For a model whose goal the expert says cannot be reached here: tell the user why, with the other ways, and stop. */
export function infeasibleRequest(review: { readonly reason: string; readonly alternatives: ReadonlyArray<string> }) {
  return [
    `The expert reviewed the work and says the goal cannot be reached on this machine: ${review.reason}`,
    ...(review.alternatives.length
      ? ["Other ways it suggests:", ...review.alternatives.map((item) => `- ${item}`)]
      : []),
    "Do not try more commands or workarounds. Tell the user plainly, in the chat, what could not be done and why, and offer the other ways above.",
    ANSWER_IN_CHAT,
  ].join("\n")
}

/** For a model whose work the review did not call done, after the plugin asked the expert itself: the answer to carry out. */
export function expertContinue(
  review: { readonly verdict: string; readonly reason: string; readonly direction?: string },
  answer: string,
) {
  return [
    `The expert reviewed your work against the user's request and says it ${review.verdict === "failed" ? "is not done" : "is only partly done or not verified"}: ${review.reason}`,
    ...(review.direction ? [`Next: ${review.direction}`] : []),
    "The plugin has asked the expert for you. Here is its answer:",
    answer,
    "If the user asked you to do something, carry this out now with your tools and check the real output; do not answer with an explanation. If they asked a question, give the corrected answer in the chat. If a step needs admin rights, use the run_as_admin tool. If the expert says it cannot be done, tell the user why and stop.",
    ANSWER_IN_CHAT,
  ].join("\n")
}

// A small model that is told to keep working on a plain question starts to edit files or to load an unrelated skill.
const ANSWER_IN_CHAT =
  "Give the answer in the chat, in English or Roman Hinglish (Hindi in English letters), never Devanagari script or formal Hindi. Do not write or edit any file, and do not load a skill, unless the user asked for that."

/** For a model that ran tools and stopped without telling the user anything. */
export function answerRequest(prompt: string) {
  const task = prompt.replace(/\s+/g, " ").trim().replaceAll('"', "'")
  return [
    `You stopped without an answer: the user cannot see tool output or files, only your reply. They asked: "${task.length > 300 ? `${task.slice(0, 299)}…` : task}"`,
    "Reply to them now with what you found or did, using only facts from the real tool output above. If something is missing, say that. Do not call more tools.",
    ANSWER_IN_CHAT,
  ].join("\n")
}

/** For a model whose last reply was empty, often because it called something that is not a tool, such as a skill name. */
export function emptyReplyRequest(prompt: string) {
  const task = prompt.replace(/\s+/g, " ").trim().replaceAll('"', "'")
  return [
    "Your last reply was empty, so the user got nothing. A skill name is not a tool: if you tried to call one, use only the tools you were given instead, such as shell to run a command, ask_expert to ask the expert, and read or write for files.",
    `Now answer the user's request: "${task.length > 300 ? `${task.slice(0, 299)}…` : task}". If you do not know how, call ask_expert.`,
  ].join(" ")
}

export function selfCheckRequest(prompt: string) {
  const task = prompt.replace(/\s+/g, " ").trim().replaceAll('"', "'")
  return [
    `Before you stop, check your work against what the user asked: "${task.length > 300 ? `${task.slice(0, 299)}…` : task}"`,
    "Go through each thing they asked for. If any part is not done yet, or you only checked or planned it, do it now with your tools (call ask_expert for the exact commands if you don't know them) and verify it with the real output.",
    "If everything was done and verified, reply with one short line saying what was done. Do not repeat steps that already worked.",
    "If the user only asked a question, answer it in the chat now. Do not write or edit any file, and do not load a skill, unless the user asked for that.",
  ].join("\n")
}

function feedbackRequest(prompt: string) {
  const task = prompt.replace(/\s+/g, " ").trim()
  return [
    "Before you stop, ask the user how the task you just worked on went. Call the question tool with exactly one question:",
    `- header: "${FEEDBACK_HEADER}"`,
    `- question: "How well did this go: ${(task.length > 120 ? `${task.slice(0, 119)}…` : task).replaceAll('"', "'")}?"`,
    '- options: "Worked" (done and verified), "Partly" (some of it worked), "Failed" (it did not work)',
    "After the answer, thank the user in one short line and stop. Don't change anything else.",
  ].join("\n")
}

function feedbackAnswer(input: unknown, output: unknown) {
  if (!isRecord(input) || !Array.isArray(input.questions) || !isRecord(output) || !Array.isArray(output.answers))
    return undefined
  const question: unknown = input.questions[0]
  const answer: unknown = output.answers[0]
  if (!isRecord(question) || question.header !== FEEDBACK_HEADER || !Array.isArray(answer)) return undefined
  const text = answer.filter((item): item is string => typeof item === "string").join(", ")
  return text ? text : undefined
}

function sameModel(ref: Model.Ref, expert: NonNullable<Settings["expert"]>) {
  return ref.providerID === expert.providerID && ref.id === expert.model
}

function modelName(expert: NonNullable<Settings["expert"]>) {
  return `${expert.providerID}/${expert.model}`
}

function newPlanID() {
  return `pln_${crypto.randomUUID().replaceAll("-", "").slice(0, 10)}`
}

// The most telling line of a command's output; the caller redacts it.
function firstLine(output: string) {
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return (lines.find((line) => /error|not found|denied|failed|cannot|unable/i.test(line)) ?? lines.at(-1) ?? "no output").slice(0, 200)
}

function defaultShell() {
  if (process.platform === "win32") return "powershell"
  return path.basename(process.env.SHELL ?? "sh")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

const PATH_BLOCKED =
  "Blocked: the shell tool may not rewrite the saved PATH, which can wipe it for every program. If the user wants it changed, use the run_as_admin tool: it asks the user first, backs the PATH up and restores it if the result is empty. Without that tool, tell the user the exact command to run in their own terminal."

/** Whether a shell command saves a new PATH (user or machine level), which a model must not do by itself. */
export function pathWrite(command: string) {
  return [
    /SetEnvironmentVariable\s*\(\s*['"]path['"]/i,
    /SetEnvironmentVariable\s*\([^)]*['"]machine['"]\s*\)/i,
    /\bsetx(?:\.exe)?\s+(?:\/m\s+)?['"]?path\b/i,
    /\bsetx(?:\.exe)?\b[^\n]*\s\/m\b/i,
    /\breg(?:\.exe)?\s+add\b[^\n]*\\environment[^\n]*\/v\s+['"]?path\b/i,
    /Set-ItemProperty\b[^\n]*\benvironment\b[^\n]*-name\s+['"]?path\b/i,
  ].some((pattern) => pattern.test(command))
}

/**
 * Whether a Code Mode program is a raw command or a program that cannot run here: it calls no `tools.*` function (so it is
 * PowerShell or plain text), or it reaches for child_process, Bun.spawn, Bun.shell, process or require, which the runtime lacks.
 */
export function misusedExecute(code: string) {
  return !/\btools\s*\./.test(code) || /\b(child_process|Bun\s*\.\s*(spawn|shell|\$)|process\s*\.|require\s*\()/.test(code)
}

/**
 * How the model runs a shell command: with its `shell` tool when it has one. Otherwise `shell` only exists inside Code
 * Mode, so the call is an `execute` program with the command as a string (JSON.stringify makes it a valid JS literal).
 */
export function shellCall(command: string, directShell: boolean) {
  return directShell
    ? `call the shell tool with the command: ${command}`
    : `call the execute tool with exactly this code: return await tools.shell({ command: ${JSON.stringify(command)} })`
}

/** The tool rules at the top of the local prompt, for a model that has a `shell` tool and for one that only has `execute`. */
export function toolRules(directShell: boolean) {
  const example = "Test-Path 'C:/Program Files (x86)/Winamp/winamp.exe'"
  return (
    directShell
      ? [
          "TOOL RULES (read first, always follow):",
          "1. Run every command (winget, pip, npm, git, Test-Path, Get-ChildItem, any PowerShell) with the `shell` tool.",
          "2. When the expert gives a step with a command, run exactly that command with the `shell` tool. Do not change it and do not run a different one.",
          "3. If a tool call fails, read the error, call ask_expert, and run what it says.",
          "Example of a correct call:",
          "  tool: shell",
          `  command: ${example}`,
        ]
      : [
          "TOOL RULES (read first, always follow):",
          "1. You have no `shell` tool. Every command (winget, pip, npm, git, Test-Path, Get-ChildItem, any PowerShell) runs inside the `execute` tool, as JavaScript that calls `tools.shell`.",
          "2. Always use exactly this shape and change only the command text:",
          "  tool: execute",
          `  code: return await tools.shell({ command: ${JSON.stringify(example)} })`,
          "3. Never write PowerShell as the code itself, never import child_process, and never use Bun.spawn, Bun.shell or process.",
          "4. When the expert gives a step with a command, put exactly that command in the string.",
          "5. If a call fails, read the error, call ask_expert, and use the shape above.",
        ]
  ).join("\n")
}

export function executeBlocked(next: { readonly id: string; readonly command?: string } | undefined) {
  return [
    "Blocked: `execute` runs JavaScript that calls `tools.*`; it cannot run PowerShell, child_process, Bun.spawn or process. Commands go through `tools.shell`.",
    next?.command
      ? `Call execute again with exactly this code (step [${next.id}] of the expert's plan): return await tools.shell({ command: ${JSON.stringify(next.command)} })`
      : "Use this shape: return await tools.shell({ command: \"...\" }). If you do not know the command, call ask_expert.",
  ].join("\n")
}

const WINDOW_BLOCKED =
  "Blocked: do not open a browser, the Microsoft Store, Settings, File Explorer or any other window. Do it from the command line: a package manager (winget, choco, scoop on Windows; apt, dnf, pacman, brew on Linux and macOS), Invoke-WebRequest or curl to download, Get-AppxPackage or the package manager to read a version. If there is no command-line way, tell the user the exact thing to do by hand and stop."

/** Whether a shell command opens a browser, the Store, Settings or a file window instead of doing the work itself. */
export function opensWindow(command: string) {
  return command
    .split(/[;|\n]|&&/)
    .map((part) => part.trim().replace(/^&\s*/, ""))
    .some(
      (statement) =>
        /^(start-process|saps|start|invoke-item|ii|explorer(\.exe)?|xdg-open|gnome-open|sensible-browser|open|cmd(\.exe)?\s+\/c\s+start)\b/i.test(
          statement,
        ) &&
        (/https?:\/\/|\bwww\.|\b(ms-windows-store|ms-settings|microsoft-edge):/i.test(statement) ||
          /^(start-process|saps|start)\s+(-filepath\s+)?['"]?(chrome|msedge|firefox|iexplore|brave)\b/i.test(statement)),
    )
}

function commandOf(input: unknown) {
  return isRecord(input) && typeof input.command === "string" ? input.command : undefined
}

function delegateCall(input: unknown, agent: string | undefined) {
  if (!agent || !isRecord(input) || input.agent !== agent) return undefined
  return { agent, prompt: typeof input.prompt === "string" ? input.prompt : "" }
}

function exitCodeOf(output: unknown) {
  if (!isRecord(output)) return undefined
  return typeof output.exitCode === "number" || output.exitCode === null ? output.exitCode : undefined
}

const EMPTY_PROGRAM =
  'The program called no tool and returned nothing. A function that is only defined never runs: write the statements at the top level, such as `const r = await tools.shell({ command: "..." }); return r`, without wrapping them in a function.'

/** What was sent to a model: the whole body, plus the counts that say how big it is and which tools it listed. */
export function summarizeRequest(text: string) {
  const body = parseJson(text)
  if (!isRecord(body)) return { body: text, chars: text.length }
  const messages = Array.isArray(body.messages) ? body.messages : []
  const tools = Array.isArray(body.tools) ? body.tools : []
  return {
    chars: text.length,
    message_count: messages.length,
    tool_count: tools.length,
    tool_names: tools.flatMap((tool) => (isRecord(tool) && isRecord(tool.function) ? [String(tool.function.name)] : [])),
    body,
  }
}

/**
 * What a model answered, read from its streamed chunks: the text, the reasoning (what it "thought" before answering), the
 * tool calls with their arguments, why it stopped and how many tokens it used. A reply that is only reasoning shows up
 * here as empty text next to a long reasoning, which is the case that looks like "the model said nothing".
 */
export function summarizeResponse(text: string) {
  const chunks = text
    .split("\n")
    .filter((line) => line.startsWith("data:") && !line.includes("[DONE]"))
    .map((line) => parseJson(line.slice(5).trim()))
    .filter(isRecord)
  if (chunks.length === 0) return { raw: text }
  const calls = new Map<number, { name: string; arguments: string }>()
  const content: string[] = []
  const reasoning: string[] = []
  let finish: unknown = null
  let usage: unknown = null
  chunks.forEach((chunk) => {
    if (chunk.usage) usage = chunk.usage
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (!isRecord(choice)) return
    if (choice.finish_reason) finish = choice.finish_reason
    const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : undefined
    if (!delta) return
    if (typeof delta.content === "string") content.push(delta.content)
    const thought = delta.reasoning ?? delta.reasoning_content
    if (typeof thought === "string") reasoning.push(thought)
    if (Array.isArray(delta.tool_calls))
      delta.tool_calls.forEach((call, position) => {
        if (!isRecord(call)) return
        const index = typeof call.index === "number" ? call.index : position
        const fn = isRecord(call.function) ? call.function : {}
        const known = calls.get(index) ?? { name: "", arguments: "" }
        calls.set(index, {
          name: known.name + (typeof fn.name === "string" ? fn.name : ""),
          arguments: known.arguments + (typeof fn.arguments === "string" ? fn.arguments : ""),
        })
      })
  })
  return {
    content: content.join(""),
    reasoning: reasoning.join(""),
    tool_calls: Array.from(calls.values()),
    finish_reason: finish,
    usage,
    chunks: chunks.length,
  }
}

function parseJson(text: string): unknown {
  return Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(text).pipe(Option.getOrUndefined)
}

/**
 * A Code Mode program that fails to parse or throws still completes as a tool call, and its output has no exit code,
 * so it would count as a success. The output marks the first with `error`; the second case is a program that called
 * no tool and returned nothing, typically a function that was defined but never called.
 */
export function programFailure(tool: string, output: unknown): "error" | "empty" | undefined {
  if (tool !== "execute" || !isRecord(output)) return undefined
  if (output.error === true) return "error"
  const empty = typeof output.output === "string" && ["", "null", "undefined"].includes(output.output.trim())
  return empty && Array.isArray(output.toolCalls) && output.toolCalls.length === 0 ? "empty" : undefined
}

// A short, stable description of a non-shell tool call: its first path- or pattern-like argument.
function summarize(tool: string, input: unknown) {
  if (!isRecord(input)) return tool
  const value = ["filePath", "path", "pattern", "url", "query", "agent", "id"]
    .map((key) => input[key])
    .find((item): item is string => typeof item === "string")
  return value ? `${tool} ${value}` : tool
}

function textOf(content: Tool.Result["content"]) {
  if (content === undefined) return ""
  if (typeof content === "string") return content
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
}
