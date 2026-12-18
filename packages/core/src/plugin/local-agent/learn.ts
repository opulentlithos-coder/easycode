export * as LocalAgentLearn from "./learn.js"

import { Schema } from "effect"
import { LocalAgentPolicy } from "./policy.js"
import { LocalAgentVerifier } from "./verifier.js"

export type Step = { readonly command: string; readonly ok: boolean; readonly actor: "local" | "expert" }

export const Meta = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** When to use it. The matcher reads this and the name. */
  description: Schema.String,
  os: Schema.String,
  /** Parameter names in the steps, as `{name}`, with the value seen when it was learned. */
  params: Schema.Record(Schema.String, Schema.String),
  steps: Schema.Array(Schema.String),
  criteria: Schema.Array(LocalAgentVerifier.Check),
  /** Who did the work it was learned from. A skill learned from the expert is checked more carefully. */
  learnedFrom: Schema.Literals(["local", "expert"]),
  successCount: Schema.Finite,
  failCount: Schema.Finite,
  lastVerified: Schema.Finite,
  /** Replayed on a fresh copy of the starting state. Until then it is a candidate and is not offered to the model. */
  replayed: Schema.Boolean,
})
export type Meta = typeof Meta.Type

/**
 * A skill candidate from a verified run. Its id comes from its steps, so the same procedure learned again is the same
 * skill: that second independent pass is what promotes a candidate.
 */
export function candidate(input: {
  readonly query: string
  readonly commands: ReadonlyArray<string>
  readonly criteria: ReadonlyArray<LocalAgentVerifier.Check>
  readonly os: string
  readonly learnedFrom: "local" | "expert"
  readonly now: number
}): Meta {
  const made = parameterize(input.commands)
  return {
    id: String(Bun.hash(made.commands.join("\n"))),
    name: `task-${[...words(input.query)].slice(0, 4).join("-") || "run"}`,
    description: input.query.slice(0, 200),
    os: input.os,
    params: made.params,
    steps: made.commands,
    criteria: input.criteria,
    learnedFrom: input.learnedFrom,
    successCount: 1,
    failCount: 0,
    lastVerified: input.now,
    replayed: false,
  }
}

/** The commands that worked, in order. Failed attempts and exact repeats are the detours of the log, not the skill. */
export function distill(steps: ReadonlyArray<Step>) {
  return steps
    .filter((step) => step.ok)
    .map((step) => step.command.trim())
    .filter((command, index, all) => command !== "" && all.indexOf(command) === index)
}

// Not after a word, a brace, a slash or a colon: that is the middle of a URL or of an already replaced value.
const absolutePath = /(?<![\w{}/:.])(?:[A-Za-z]:[\\/]|\/(?!\/))[^\s"'`|;&<>]+/g
const port = /((?:--port[= ]|localhost:|127\.0\.0\.1:|0\.0\.0\.0:)\s*)(\d{2,5})\b/g

/**
 * Paths and ports become `{path_1}`, `{port}`: a skill that keeps the folder of the first run fits no other run.
 * The same value gets the same name everywhere.
 */
export function parameterize(commands: ReadonlyArray<string>) {
  const params: Record<string, string> = {}
  const names = new Map<string, string>()
  const name = (kind: string, value: string) => {
    const known = names.get(value)
    if (known) return known
    const count = Object.keys(params).filter((key) => key.startsWith(kind)).length
    const made = count === 0 && kind === "port" ? "port" : `${kind}_${count + 1}`
    names.set(value, made)
    params[made] = value
    return made
  }
  const out = commands.map((command) =>
    command
      .replace(port, (_, lead: string, value: string) => `${lead}{${name("port", value)}}`)
      .replace(absolutePath, (value) => `{${name("path", value)}}`),
  )
  return { commands: out, params }
}

/** The steps with every `{name}` replaced. A name with no value stays, so a missing value shows up in the command. */
export function fill(commands: ReadonlyArray<string>, values: Readonly<Record<string, string>>) {
  return commands.map((command) => command.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole))
}

export type Gate = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/**
 * A skill is saved only when the machine verified the run: the model saying it is done is not enough. No success
 * criteria means nothing was verified, and a command that needs the user's yes can not become something that runs again
 * unasked.
 */
export function gate(input: {
  readonly verification: LocalAgentVerifier.Summary
  readonly commands: ReadonlyArray<string>
  readonly criteria: ReadonlyArray<LocalAgentVerifier.Check>
}): Gate {
  if (input.verification.status !== "pass") return { ok: false, reason: `the run was not verified (${input.verification.status})` }
  if (input.criteria.length === 0 || input.criteria.every((check) => check.type === "manual"))
    return { ok: false, reason: "there is no check the machine can run" }
  if (input.commands.length === 0) return { ok: false, reason: "no command succeeded" }
  const risky = input.commands.map((command) => ({ command, verdict: LocalAgentPolicy.classify(command) })).find((item) => item.verdict.level !== "allow")
  if (risky) return { ok: false, reason: `"${risky.command}" ${risky.verdict.reason ?? "needs the user's yes"}` }
  return { ok: true }
}

const shell = () =>
  process.platform === "win32" ? (command: string) => ["powershell", "-NoProfile", "-NonInteractive", "-Command", command] : (command: string) => ["sh", "-c", command]

/**
 * Runs the skill's steps in `cwd`, which should be a fresh copy of the starting state, then its criteria. A skill that
 * does not pass here is not saved.
 */
export async function replay(meta: Pick<Meta, "steps" | "criteria">, values: Readonly<Record<string, string>>, cwd: string) {
  const wrap = shell()
  const commands = fill(meta.steps, values)
  const failed = await commands.reduce<Promise<string | undefined>>(async (before, command) => {
    if (await before) return before
    const proc = Bun.spawn(wrap(command), { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" })
    const [output, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return code === 0 ? undefined : `"${command}" exited with ${code}: ${output.trim().slice(-300)}`
  }, Promise.resolve(undefined))
  if (failed) return { ok: false as const, reason: failed }
  const verification = await LocalAgentVerifier.verify(meta.criteria, cwd)
  return verification.status === "pass"
    ? { ok: true as const, verification }
    : { ok: false as const, reason: `the checks gave ${verification.status}\n${LocalAgentVerifier.failures(verification)}` }
}

export type State = "active" | "candidate" | "demoted" | "stale" | "remove"

export const TTL_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Where a skill stands. Two failures that outnumber its successes demote it (it is no longer offered); a lot more
 * remove it. A skill learned for another OS, or not verified for a month, is stale and must pass a replay again.
 */
export function state(meta: Meta, now: number, os: string, ttl = TTL_MS): State {
  if (meta.failCount >= 4 && meta.failCount > meta.successCount * 2) return "remove"
  if (meta.failCount >= 2 && meta.failCount > meta.successCount) return "demoted"
  if (!meta.replayed) return "candidate"
  if (meta.os !== os || now - meta.lastVerified > ttl) return "stale"
  return "active"
}

/** A replay passed on a fresh state: the skill may now be offered. */
export const promote = (meta: Meta, now: number): Meta => ({ ...meta, replayed: true, lastVerified: now })

/** The result of using a skill. A pass also counts as a fresh verification. */
export function record(meta: Meta, ok: boolean, now: number): Meta {
  return ok
    ? { ...meta, successCount: meta.successCount + 1, lastVerified: now }
    : { ...meta, failCount: meta.failCount + 1 }
}

const words = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])

/** The best active skill for a query by shared words, or nothing when no skill is close enough. */
export function match(query: string, skills: ReadonlyArray<Meta>, now: number, os: string, minScore = 0.34) {
  const wanted = words(query)
  if (wanted.size === 0) return undefined
  return skills
    .filter((meta) => state(meta, now, os) === "active")
    .map((meta) => {
      const have = words(`${meta.name} ${meta.description}`)
      const shared = [...wanted].filter((word) => have.has(word)).length
      return { meta, score: shared / Math.min(wanted.size, have.size || 1) }
    })
    .filter((item) => item.score >= minScore)
    .sort((a, b) => b.score - a.score || rate(b.meta) - rate(a.meta))[0]?.meta
}

const rate = (meta: Meta) => (meta.successCount + 1) / (meta.successCount + meta.failCount + 2)

/** Skills with the same steps are one skill: the one with the better record stays, the others are listed to drop. */
export function duplicates(skills: ReadonlyArray<Meta>) {
  const best = new Map<string, Meta>()
  skills.forEach((meta) => {
    const key = meta.steps.join("\n")
    const known = best.get(key)
    if (!known || rate(meta) > rate(known)) best.set(key, meta)
  })
  const keep = new Set([...best.values()].map((meta) => meta.id))
  return { keep: [...keep], drop: skills.map((meta) => meta.id).filter((id) => !keep.has(id)) }
}

/** The SKILL.md the model reads. Only verified command steps are in it, never text from the log. */
export function markdown(meta: Meta) {
  const params = Object.entries(meta.params).map(([key, value]) => `- \`{${key}}\`: for example \`${value}\``)
  return [
    "---",
    `name: ${meta.name}`,
    `description: ${meta.description.replaceAll("\n", " ")}`,
    "---",
    "",
    `# ${meta.name}`,
    "",
    "A verified procedure. Run the steps in order, with your own values for the parameters, then run the checks.",
    ...(params.length ? ["", "## Parameters", ...params] : []),
    "",
    "## Steps",
    ...meta.steps.map((step, index) => `${index + 1}. \`${step}\``),
    "",
    "## Checks",
    ...meta.criteria.map((check) => `- ${LocalAgentVerifier.describe(check)}`),
    "",
    `Verified ${meta.successCount} time(s), failed ${meta.failCount} time(s), on ${meta.os}. If a step fails, do not repeat it: fix the cause or ask for help.`,
  ].join("\n")
}
