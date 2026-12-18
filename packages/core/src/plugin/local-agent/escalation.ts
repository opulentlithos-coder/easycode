export * as LocalAgentEscalation from "./escalation.js"

import { LocalAgentScrub } from "./scrub.js"

export type Limits = {
  /** Failed verification rounds before the expert is asked. */
  readonly verifyFailures: number
  /** Steps in a row that ran no new command and changed nothing. */
  readonly stalledSteps: number
  /** Steps of one task before the expert looks at it. */
  readonly stepBudget: number
  /** Expert calls one task may use. */
  readonly expertBudget: number
}

export const DEFAULT_LIMITS: Limits = { verifyFailures: 2, stalledSteps: 3, stepBudget: 40, expertBudget: 3 }

export type Signals = {
  readonly verifyFailures: number
  readonly stalledSteps: number
  readonly steps: number
  readonly unknownReview: boolean
  readonly expertCalls: number
}

export type Reason = "verify-failures" | "no-progress" | "step-budget" | "needs-review"
export type Decision =
  | { readonly ask: true; readonly reason: Reason }
  | { readonly ask: false; readonly blocked?: "expert-budget" }

/**
 * Whether to ask the expert. The rules decide, not the small model: it often cannot tell that it is stuck.
 * When the expert budget is used up the decision is "no", and `blocked` says why, so the caller reports to the user
 * instead of looping.
 */
export function decide(signals: Signals, limits: Limits = DEFAULT_LIMITS): Decision {
  const reason = trigger(signals, limits)
  if (!reason) return { ask: false }
  if (signals.expertCalls >= limits.expertBudget) return { ask: false, blocked: "expert-budget" }
  return { ask: true, reason }
}

function trigger(signals: Signals, limits: Limits): Reason | undefined {
  if (signals.unknownReview) return "needs-review"
  if (signals.verifyFailures >= limits.verifyFailures) return "verify-failures"
  if (signals.stalledSteps >= limits.stalledSteps) return "no-progress"
  if (signals.steps >= limits.stepBudget) return "step-budget"
  return undefined
}

export type Brief = {
  readonly query: string
  readonly criteria: ReadonlyArray<string>
  readonly steps: ReadonlyArray<string>
  readonly lastError?: string
  readonly snippets?: ReadonlyArray<string>
  readonly reason: Reason
}

/** The message for the expert: short, scrubbed of secrets and the home folder, and cut to `maxChars`. */
export function brief(input: Brief, options: { readonly home?: string; readonly maxChars?: number } = {}) {
  const max = options.maxChars ?? 12_000
  const head = [
    `Why you are asked: ${input.reason}`,
    `Task: ${input.query}`,
    `Success criteria:\n${input.criteria.map((item) => `- ${item}`).join("\n") || "- none were written"}`,
  ].join("\n\n")
  const tail = [
    input.lastError ? `Last error:\n${input.lastError}` : "",
    ...(input.snippets ?? []).map((snippet) => `Relevant code:\n${snippet}`),
  ]
    .filter(Boolean)
    .join("\n\n")
  // The newest steps matter most, so the oldest go first when there is no room.
  const room = Math.max(0, max - head.length - tail.length - 80)
  const steps = trimOldest(input.steps, room)
  return LocalAgentScrub.scrub(
    [head, `Steps so far:\n${steps.join("\n") || "(none)"}`, tail].filter(Boolean).join("\n\n").slice(0, max),
    options.home,
  )
}

function trimOldest(lines: ReadonlyArray<string>, room: number) {
  const kept = lines.reduceRight<string[]>((out, line) => {
    const used = out.reduce((sum, item) => sum + item.length + 1, 0)
    return used + line.length + 1 > room ? out : [line, ...out]
  }, [])
  return kept.length < lines.length ? [`(${lines.length - kept.length} older steps left out)`, ...kept] : kept
}

/** Answers kept for the length of a task, so the same question is not paid for twice. */
export function cache() {
  const answers = new Map<string, string>()
  return {
    get: (key: string) => answers.get(key),
    set: (key: string, answer: string) => answers.set(key, answer),
    key: (text: string) => String(Bun.hash(text)),
  }
}
