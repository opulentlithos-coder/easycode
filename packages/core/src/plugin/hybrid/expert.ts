export * as HybridExpert from "./expert.js"

import { Effect, Option, Schema } from "effect"
import EXPERT from "./expert.txt"
import REVIEW from "./review.txt"

export const Step = Schema.Struct({
  id: Schema.String,
  goal: Schema.String,
  command: Schema.optionalKey(Schema.String),
  verify: Schema.optionalKey(Schema.String),
  expect: Schema.optionalKey(Schema.String),
  on_fail: Schema.optionalKey(Schema.String),
  /** The tools this step needs (shell, read, grep, edit, a web search, run_as_admin), so the smaller model knows what to reach for. */
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The command needs administrator rights: the smaller model runs it with run_as_admin, which asks the user first. */
  admin: Schema.optionalKey(Schema.Boolean),
})
export type Step = typeof Step.Type

export const Plan = Schema.Struct({
  summary: Schema.String,
  /** The master's call on a plan or draft it was asked to review. */
  decision: Schema.optionalKey(Schema.Literals(["APPROVE", "CORRECT", "EXPAND", "REJECT"])),
  /** The master as trainer: why this approach, which tool and command to prefer, which pattern to reuse. */
  why: Schema.optionalKey(Schema.String),
  /** After a failure: which command was wrong and why, so the smaller model reads it before it retries. */
  diagnosis: Schema.optionalKey(Schema.String),
  assumptions: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  steps: Schema.Array(Step),
  needs_user: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Facts the expert lacks: the smaller model looks them up (web search, fetch, reading files) and asks again with them. */
  research: Schema.optionalKey(Schema.Array(Schema.String)),
  // Set only when the expert, with evidence, says the goal cannot be reached on this machine: the plugin then stops asking.
  impossible: Schema.optionalKey(Schema.Boolean),
})
export type Plan = typeof Plan.Type

export interface Environment {
  readonly os: string
  readonly arch: string
  readonly shell: string
  readonly cwd: string
}

export interface FailedStep {
  readonly id: string
  readonly command: string
  readonly output: string
}

const list = Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([])))

/** A smallest reusable unit the expert extracted from a finished turn. */
export const MicroSkill = Schema.Struct({
  name: Schema.String,
  purpose: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  inputs: list,
  outputs: list,
  prerequisites: list,
  workflow: list,
  validation: list,
  failure_modes: list,
  recovery: list,
  platforms: list,
  related: list,
})
export type MicroSkill = typeof MicroSkill.Type

/** The expert's judgement of a finished turn, from its real tool output. */
export const Review = Schema.Struct({
  // Reusable skills the expert extracted; the plugin stores them next to the skill learned from the turn itself.
  skills: Schema.Array(MicroSkill).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  verdict: Schema.Literals(["success", "partial", "failed"]),
  score: Schema.optionalKey(Schema.Finite),
  reason: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  lessons: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  // Whether the goal can be reached at all on this machine, judged from the evidence; "not_possible" ends the retries.
  feasibility: Schema.optionalKey(Schema.Literals(["possible", "not_possible", "unclear"])),
  // What the smaller model should do next to finish, in one or two sentences.
  direction: Schema.optionalKey(Schema.String),
  // Other ways to the same goal, or the closest thing that can be done, for the user and for the next attempt.
  alternatives: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
})
export type Review = typeof Review.Type

export interface ReviewedStep {
  readonly actor: string
  /** "shell" for a command; the board only counts those. */
  readonly tool?: string
  /** The shell command, or a short summary of another tool's input, already redacted. */
  readonly summary: string
  readonly ok: boolean
  readonly output: string
}

const decodePlan = Schema.decodeUnknownOption(Schema.fromJsonString(Plan))
const decodeReview = Schema.decodeUnknownOption(Schema.fromJsonString(Review))
const REVIEW_STEPS = 40
const REVIEW_OUTPUT_LINES = 8
const MAX_LESSONS = 5
const MAX_ALTERNATIVES = 4
// A task may yield as many micro-skills as its verified steps support; this only bounds a runaway reply.
const MAX_SKILLS = 12
const RETRY = "\nYour previous reply was not valid JSON. Reply with the JSON object only."

export function parse(text: string) {
  return Option.getOrUndefined(decodePlan(jsonObject(text)))
}

export function parseReview(text: string) {
  const review = Option.getOrUndefined(decodeReview(jsonObject(text)))
  return (
    review && {
      ...review,
      lessons: review.lessons.filter((item) => item.trim().length > 0).slice(0, MAX_LESSONS),
      alternatives: review.alternatives.filter((item) => item.trim().length > 0).slice(0, MAX_ALTERNATIVES),
      skills: review.skills.filter((item) => item.name.trim() && item.workflow.length > 0).slice(0, MAX_SKILLS),
    }
  )
}

// Experts sometimes wrap the JSON in a code fence or add a sentence around it.
function jsonObject(text: string) {
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  return start === -1 || end < start ? "" : text.slice(start, end + 1)
}

export function reviewPrompt(input: {
  readonly environment: Environment
  readonly task: string
  readonly plans: ReadonlyArray<readonly [string, Plan]>
  readonly executed: ReadonlyArray<ReviewedStep>
  /** The whole chat so far, from HybridTranscript. */
  readonly conversation?: string
  /** The learned skill the turn was given, so the expert can judge it and improve or split it. */
  readonly skill?: string
  readonly retry?: boolean
}) {
  return render(REVIEW, {
    skill: input.skill ? `<skill_used>\n${escape(input.skill)}\n</skill_used>\n` : "",
    conversation: input.conversation ? `<conversation>\n${escape(input.conversation)}\n</conversation>\n` : "",
    os: input.environment.os,
    arch: input.environment.arch,
    shell: input.environment.shell,
    cwd: input.environment.cwd,
    task: escape(input.task),
    plans:
      input.plans
        .map(([id, plan]) => `<plan id="${escape(id)}">\n${escape(JSON.stringify(plan))}\n</plan>\n`)
        .join("") + boardBlock(input.plans.at(-1)?.[1], input.executed),
    executed: stepLines(input.executed),
  }).concat(input.retry ? RETRY : "")
}

function boardBlock(plan: Plan | undefined, executed: ReadonlyArray<ReviewedStep>) {
  if (!plan || plan.steps.length === 0) return ""
  return `<board>\nThe last plan's steps, checked by the plugin against the commands that really ran (done = its verify ran and passed):\n${boardText(progress(plan, executed))}\n</board>\n`
}

// What the smaller model ran, newest last, each with its real output, for the expert to judge or to correct.
function stepLines(executed: ReadonlyArray<ReviewedStep>) {
  const steps = executed.slice(-REVIEW_STEPS)
  return [
    ...(executed.length > steps.length ? [`[${executed.length - steps.length} earlier steps omitted]`] : []),
    ...steps.map((step, index) =>
      [
        `${index + 1}. [${step.ok ? "ok" : "FAILED"}] (${step.actor}) ${escape(step.summary)}`,
        ...(step.output.trim() ? [escape(tail(step.output.trim(), REVIEW_OUTPUT_LINES)).replace(/^/gm, "   ")] : []),
      ].join("\n"),
    ),
  ].join("\n")
}

export function prompt(input: {
  readonly environment: Environment
  readonly question: string
  readonly context?: string
  readonly previous?: Plan
  readonly failed?: FailedStep
  /** What the smaller model already ran this turn, which the plugin attaches itself. */
  readonly tried?: ReadonlyArray<ReviewedStep>
  /** The whole chat so far, from HybridTranscript, so the expert sees what the user wants and what happened. */
  readonly conversation?: string
  /** When this message follows earlier work: what the user asked then, what was run, and what the user says now. */
  readonly earlier?: { readonly prompt: string; readonly request: string; readonly steps: ReadonlyArray<ReviewedStep> }
  /** What the plugin knows of the small model's struggle, so the expert never gets a vague request. */
  readonly escalation?: Escalation
  /** The smaller model's own plan, which the expert reviews before it is carried out. */
  readonly draft?: string
  readonly retry?: boolean
}) {
  return render(EXPERT, {
    draft: input.draft ? `<draft_plan>\n${escape(input.draft)}\n</draft_plan>\n` : "",
    escalation: input.escalation ? escalationBlock(input.escalation) : "",
    os: input.environment.os,
    arch: input.environment.arch,
    shell: input.environment.shell,
    cwd: input.environment.cwd,
    followup: input.failed
      ? "- A step of your previous plan failed. Explain the likely cause in summary and return a corrected plan that starts from the failed step.\n"
      : "",
    question: escape(input.question),
    context: input.context ? `<context>\n${escape(input.context)}\n</context>\n` : "",
    previous: input.previous ? `<previous_plan>\n${escape(JSON.stringify(input.previous))}\n</previous_plan>\n` : "",
    failed: input.failed
      ? `<failed_step id="${escape(input.failed.id)}">\n<command>${escape(input.failed.command)}</command>\n<output>\n${escape(input.failed.output)}\n</output>\n</failed_step>\n`
      : "",
    conversation: input.conversation ? `<conversation>\n${escape(input.conversation)}\n</conversation>\n` : "",
    tried: input.tried?.length ? `<tried>\n${stepLines(input.tried)}\n</tried>\n` : "",
    earlier: input.earlier
      ? `<previous_attempt request="${escape(input.earlier.prompt)}">\n${stepLines(input.earlier.steps)}\n</previous_attempt>\n<user_request>\n${escape(input.earlier.request)}\n</user_request>\n`
      : "",
  }).concat(input.retry ? RETRY : "")
}

export interface Escalation {
  readonly goal: string
  readonly tools: ReadonlyArray<string>
  readonly skill?: string
  readonly commands: number
  readonly errors: ReadonlyArray<string>
  /** How often the expert was already asked in this turn. */
  readonly attempts: number
  readonly assumptions: ReadonlyArray<string>
  /** The task and subtask the smaller model is stuck on: the failed step's id, goal and command. */
  readonly current?: string
  /** The commands it executed, newest last, so the expert sees what was tried and not only how many. */
  readonly commandLog?: ReadonlyArray<string>
  /** The tail of the latest failing output. */
  readonly logs?: string
}

// Goal, current task, environment, tools, skills, commands, logs, errors, attempts and assumptions.
function escalationBlock(item: Escalation) {
  return [
    "<escalation>",
    `goal: ${escape(item.goal)}`,
    ...(item.current ? [`current task: ${escape(item.current)}`] : []),
    `tools used: ${item.tools.length ? item.tools.join(", ") : "none yet"}`,
    `skill used: ${item.skill ?? "none"}`,
    `commands executed: ${item.commands}`,
    ...(item.commandLog?.length ? ["command log:", ...item.commandLog.map((command) => `- ${escape(command)}`)] : []),
    `earlier consults this turn: ${item.attempts}`,
    ...(item.logs ? ["latest log:", escape(item.logs)] : []),
    ...(item.errors.length ? ["errors:", ...item.errors.map((error) => `- ${escape(error)}`)] : []),
    ...(item.assumptions.length ? ["current assumptions:", ...item.assumptions.map((text) => `- ${escape(text)}`)] : []),
    "</escalation>\n",
  ].join("\n")
}

/** The plan as the session's model reads it: numbered steps it can execute one at a time. */
export function format(planID: string, plan: Plan) {
  // A check of a draft answer may need no step: then the verdict is all there is to follow.
  const research = plan.research ?? []
  if (plan.steps.length === 0 && research.length > 0)
    return [
      `Expert ${planID}: ${plan.summary}`,
      "The expert needs these facts before it can plan:",
      ...research.map((item) => `- ${item}`),
      `Look them up now with your tools (a web search or fetch tool if you have one, otherwise read files or run a command). Then call ask_expert again with plan_id "${planID}" and put what you found in context.`,
    ].join("\n")
  if (plan.impossible)
    return [
      `Expert ${planID}: ${plan.summary}`,
      ...(plan.diagnosis ? [`Why: ${plan.diagnosis}`] : []),
      "The expert says this cannot be done here. Do not try workarounds: tell the user plainly why, and what they could do instead.",
    ].join("\n")
  if (plan.steps.length === 0)
    return [
      `Expert answer ${planID}: ${plan.summary}`,
      ...(plan.diagnosis ? [`What went wrong: ${plan.diagnosis}`] : []),
      ...(plan.needs_user.length ? ["Needs the user:", ...plan.needs_user.map((item) => `- ${item}`)] : []),
      "No steps are needed. Give the user an answer that agrees with this, and correct your draft where it differs.",
    ].join("\n")
  return [
    `Expert plan ${planID}${plan.decision ? ` (${plan.decision})` : ""}: ${plan.summary}`,
    ...(plan.diagnosis ? [`What went wrong: ${plan.diagnosis}`] : []),
    ...(plan.why ? [`Lesson: ${plan.why}`] : []),
    ...(plan.assumptions.length ? ["Assumptions:", ...plan.assumptions.map((item) => `- ${item}`)] : []),
    ...(research.length
      ? [
          "Look these up first (web search or fetch, or read files); they may change a step:",
          ...research.map((item) => `- ${item}`),
        ]
      : []),
    "Steps (each is a subtask; the plugin tracks them and the task is done only when every verify has passed):",
    ...plan.steps.flatMap((step, index) => [
      `${index + 1}. [${step.id}] ${step.goal}`,
      ...(step.command ? [`   command: ${step.command}`] : []),
      ...(step.verify ? [`   verify: ${step.verify}`] : []),
      ...(step.tools?.length ? [`   tools: ${step.tools.join(", ")}`] : []),
      ...(step.expect ? [`   expect: ${step.expect}`] : []),
      ...(step.on_fail ? [`   if it fails: ${step.on_fail}`] : []),
      ...(needsAdmin(step)
        ? ["   needs admin: run this command with the run_as_admin tool (it asks the user first), not with shell"]
        : []),
    ]),
    ...(plan.needs_user.length ? ["Needs the user:", ...plan.needs_user.map((item) => `- ${item}`)] : []),
    `Follow this plan exactly: run the steps in order, with each command as written. Do not swap in a command of your own, add flags or rewrite paths. Run each verify and read its real output. If a step fails, call ask_expert with plan_id "${planID}" and failed_step; the steps you already ran are sent for you.`,
  ].join("\n")
}

// Case, slashes, quotes and spacing differ between a plan and what a model types, so only the words are compared.
const normalize = (text: string) =>
  text.toLowerCase().replaceAll("\\", "/").replace(/["']/g, "").replace(/\s+/g, " ").trim().replace(/^& /, "")

const sameCommand = (ran: string, planned: string | undefined) => {
  if (!planned) return false
  const left = normalize(ran)
  const right = normalize(planned)
  return left.length >= 4 && right.length >= 4 && (left.includes(right) || right.includes(left))
}

/**
 * Whether a command the smaller model just ran is one the plan gave (as a step or as its verify), and the first step it
 * has not run yet, which is what it should do next. `ran` is the shell commands of the turn before this one.
 */
export function followPlan(plan: Plan, ran: ReadonlyArray<string>, command: string) {
  return {
    onPlan: plan.steps.some((step) => sameCommand(command, step.command) || sameCommand(command, step.verify)),
    next: plan.steps.find((step) => step.command && !ran.some((item) => sameCommand(item, step.command))),
  }
}

/** The plan step whose verify command the smaller model just ran, which is a validation to log. */
export function verifiedStep(plan: Plan, command: string) {
  return plan.steps.find((step) => sameCommand(command, step.verify))
}

export type Status = "done" | "unverified" | "failed" | "pending"

export interface Progress {
  readonly step: Step
  readonly status: Status
}

/**
 * Where each step of the plan stands, from the commands that really ran: a step is done only when its command ran and its
 * verify then passed, so a reply that says "done" counts for nothing here. Steps without a command or a verify cannot be
 * checked by a machine, so they are not held against the model.
 */
export function progress(
  plan: Plan,
  executed: ReadonlyArray<{ readonly tool?: string; readonly summary: string; readonly ok: boolean }>,
) {
  const shell = executed.filter((item) => item.tool === undefined || item.tool === "shell")
  const runs = (planned: string | undefined) =>
    shell.flatMap((item, index) => (sameCommand(item.summary, planned) ? [{ index, ok: item.ok }] : []))
  return plan.steps.map((step): Progress => {
    const done = runs(step.command)
    const firstOk = done.find((item) => item.ok)
    if (step.command && !firstOk) return { step, status: done.length > 0 ? "failed" : "pending" }
    if (!step.verify || unrunnable(step.verify)) return { step, status: "done" }
    const checks = runs(step.verify).filter((item) => item.index > (firstOk?.index ?? -1))
    if (checks.some((item) => item.ok)) return { step, status: "done" }
    return { step, status: checks.length > 0 ? "failed" : "unverified" }
  })
}

// A verify such as "exit 0" or "no error" is a wish and not a command, so there is nothing to wait for.
const unrunnable = (verify: string) => !/[A-Za-z]{3,}/.test(verify) || /^\s*exit\b[\s\d]*$/i.test(verify)

/** Whether a step needs administrator rights: the plan says so, or its command saves a machine-level variable or PATH. */
export function needsAdmin(step: Step) {
  return (
    step.admin === true ||
    [
      /SetEnvironmentVariable\s*\([^)]*['"]machine['"]\s*\)/i,
      /SetEnvironmentVariable\s*\(\s*['"]path['"]/i,
      /\bsetx(?:\.exe)?\s+(?:\/m\s+)?['"]?path\b/i,
      /\bsetx(?:\.exe)?\b[^\n]*\s\/m\b/i,
    ].some((pattern) => pattern.test(step.command ?? ""))
  )
}

export function boardText(items: ReadonlyArray<Progress>) {
  return items.map((item, index) => `${index + 1}. [${item.status}] ${item.step.id}: ${item.step.goal}`).join("\n")
}

const SECRETS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]"],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "[redacted key]"],
  [/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g, "[redacted token]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted key]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted token]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[redacted jwt]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [redacted]"],
  [
    /\b([A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)[A-Za-z0-9_]*)(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    "$1$2[redacted]",
  ],
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted email]"],
]

/** Removes common secrets and emails, and replaces the home directory, before text leaves this machine or is stored. */
export function redact(text: string, home?: string) {
  const masked = SECRETS.reduce((value, [pattern, replacement]) => value.replace(pattern, replacement), text)
  return home && home.length > 1 ? masked.split(home).join("~") : masked
}

/** The last `lines` lines, so a long command output keeps its error. */
export function tail(text: string, lines = 60) {
  const all = text.split(/\r?\n/)
  return all.length <= lines ? text : [`[${all.length - lines} earlier lines omitted]`, ...all.slice(-lines)].join("\n")
}

// One pass, so a value that contains a placeholder is not expanded again.
export function render(template: string, values: Record<string, string>) {
  return template.replace(/\$\{(\w+)\}/g, (match, key: string) => values[key] ?? match)
}

function escape(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}
