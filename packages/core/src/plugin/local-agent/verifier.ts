export * as LocalAgentVerifier from "./verifier.js"

import { Schema } from "effect"
import path from "path"

const Command = Schema.Array(Schema.String)
const Expect = { contains: Schema.optional(Schema.String), matches: Schema.optional(Schema.String) }

/**
 * A check the machine can run. `manual` has no machine check: it is never a pass, only `unknown`, which goes to a
 * reviewer. Commands are argument lists, not shell strings, so nothing is quoted or expanded on the way.
 */
export const Check = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("exit"),
    command: Command,
    cwd: Schema.optional(Schema.String),
    code: Schema.optional(Schema.Finite),
    timeoutMs: Schema.optional(Schema.Finite),
  }),
  Schema.Struct({
    type: Schema.Literal("output"),
    command: Command,
    cwd: Schema.optional(Schema.String),
    timeoutMs: Schema.optional(Schema.Finite),
    ...Expect,
  }),
  Schema.Struct({ type: Schema.Literal("file"), path: Schema.String, ...Expect }),
  Schema.Struct({ type: Schema.Literal("manual"), note: Schema.String }),
])
export type Check = typeof Check.Type

export type Status = "pass" | "fail" | "unknown"
export type Result = { readonly check: Check; readonly status: Status; readonly detail: string }
export type Summary = { readonly status: Status; readonly results: ReadonlyArray<Result> }

export const DEFAULT_TIMEOUT_MS = 120_000

/**
 * Runs every check. One failed check fails the whole; with none failed, one `unknown` makes it `unknown`. No checks at
 * all is `unknown` too: without a success criterion nothing was shown to be done.
 */
export async function verify(checks: ReadonlyArray<Check>, cwd: string): Promise<Summary> {
  const results = await Promise.all(checks.map((check) => run(check, cwd)))
  return { status: summarize(results), results }
}

export function summarize(results: ReadonlyArray<Result>): Status {
  if (results.some((result) => result.status === "fail")) return "fail"
  if (results.length === 0 || results.some((result) => result.status === "unknown")) return "unknown"
  return "pass"
}

export type Next = "done" | "retry" | "escalate" | "review"

/** What to do after a verification round. Failing rounds are capped; `unknown` goes to review, never to done. */
export function next(summary: Summary, round: number, maxRounds: number): Next {
  if (summary.status === "pass") return "done"
  if (summary.status === "unknown") return "review"
  return round >= maxRounds ? "escalate" : "retry"
}

/** The failed checks as text for the model, so it knows what to fix. */
export function failures(summary: Summary) {
  return summary.results
    .filter((result) => result.status === "fail")
    .map((result) => `- ${describe(result.check)}: ${result.detail}`)
    .join("\n")
}

export function describe(check: Check) {
  if (check.type === "file") return `file ${check.path}`
  if (check.type === "manual") return `manual: ${check.note}`
  return `${check.type} ${check.command.join(" ")}`
}

async function run(check: Check, cwd: string): Promise<Result> {
  if (check.type === "manual") return { check, status: "unknown", detail: check.note }
  if (check.type === "file") return file(check, cwd)
  const base = check.cwd ? path.resolve(cwd, check.cwd) : cwd
  const done = await spawn(check.command, base, check.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  if (done.error) return { check, status: "fail", detail: done.error }
  if (check.type === "exit") {
    const want = check.code ?? 0
    return done.code === want
      ? { check, status: "pass", detail: `exit code ${want}` }
      : { check, status: "fail", detail: `exit code ${done.code}, expected ${want}\n${tail(done.output)}` }
  }
  const mismatch = textMismatch(done.output, check)
  return mismatch
    ? { check, status: "fail", detail: `${mismatch}\n${tail(done.output)}` }
    : { check, status: "pass", detail: "output matches" }
}

async function file(check: Extract<Check, { type: "file" }>, cwd: string): Promise<Result> {
  const target = Bun.file(path.resolve(cwd, check.path))
  if (!(await target.exists())) return { check, status: "fail", detail: "the file does not exist" }
  if (check.contains === undefined && check.matches === undefined) return { check, status: "pass", detail: "the file exists" }
  const mismatch = textMismatch(await target.text(), check)
  return mismatch ? { check, status: "fail", detail: mismatch } : { check, status: "pass", detail: "content matches" }
}

function textMismatch(text: string, expect: { readonly contains?: string; readonly matches?: string }) {
  if (expect.contains !== undefined && !text.includes(expect.contains)) return `missing the text ${JSON.stringify(expect.contains)}`
  if (expect.matches !== undefined && !new RegExp(expect.matches).test(text)) return `does not match /${expect.matches}/`
  return undefined
}

const tail = (text: string) => text.trim().split("\n").slice(-12).join("\n")

async function spawn(command: ReadonlyArray<string>, cwd: string, timeoutMs: number) {
  const proc = await Promise.resolve()
    .then(() => Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: timeoutMs }))
    .catch((cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause))))
  if (proc instanceof Error) return { code: -1, output: "", error: `could not run: ${proc.message}` }
  const [stdout, stderr, code] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited])
  // A command stopped by the timeout exits from a signal, which Bun reports as a non-zero code.
  if (proc.signalCode) return { code, output: stdout + stderr, error: `stopped by ${proc.signalCode} after ${timeoutMs} ms` }
  return { code, output: stdout + stderr, error: undefined }
}

// A command that builds, tests or checks the project. It is the evidence a turn leaves when nobody wrote a criterion.
const proof =
  /^\s*(?:(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:test|check|typecheck|build|lint)\b|npx\s+(?:tsc|vitest|jest|eslint)\b|pytest\b|python3?\s+-m\s+pytest\b|cargo\s+(?:test|check|build|clippy)\b|go\s+(?:test|build|vet)\b|make\b|tsc\b|dotnet\s+(?:test|build)\b|mvn\s+\S*(?:test|verify|package)|gradlew?\s+(?:test|build|check))/i

/**
 * The command as an argument list, when it has no shell syntax to expand. A check runs argument lists only, so a
 * command with pipes, quotes or variables has no check form and the caller must treat it as unverifiable.
 */
export function argv(command: string): ReadonlyArray<string> | undefined {
  if (/[|&;<>$`"'()*?\\]/.test(command)) return undefined
  const parts = command.trim().split(/\s+/)
  return parts[0] ? parts : undefined
}

export const isProof = (command: string) => proof.test(command)

/**
 * What a finished turn shows without a written criterion: the last build or test command it ran. Passed when it exited
 * 0, failed otherwise. A turn that ran none shows nothing, so it is `unknown`, not a pass.
 */
export function observed(history: ReadonlyArray<{ readonly command: string; readonly code: number | null }>): Status {
  const last = history.findLast((item) => isProof(item.command))
  if (!last) return "unknown"
  return last.code === 0 ? "pass" : "fail"
}
