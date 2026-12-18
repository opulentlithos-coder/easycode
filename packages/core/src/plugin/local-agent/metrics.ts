export * as LocalAgentMetrics from "./metrics.js"

import { Schema } from "effect"

/** What one run of the agent did. The plugin writes one per finished turn. */
export const Run = Schema.Struct({
  kind: Schema.Literal("run"),
  runID: Schema.String,
  taskID: Schema.optional(Schema.String),
  at: Schema.Finite,
  durationMs: Schema.Finite,
  steps: Schema.Finite,
  toolCalls: Schema.Finite,
  /** Commands cut off by the loop guard. */
  loops: Schema.Finite,
  blocked: Schema.Finite,
  /** Calls whose tool name was repaired (`read<|channel|>x` to `read`). Absent in older logs. */
  renamedTools: Schema.optional(Schema.Finite),
  /** Calls to a tool that does not exist. Absent in older logs. */
  unknownTools: Schema.optional(Schema.Finite),
  /** Calls and failures by tool, counting the calls made inside Code Mode as well as `execute` itself. */
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ calls: Schema.Finite, failed: Schema.Finite }))),
  expertCalls: Schema.Finite,
  tokens: Schema.Finite,
  expertTokens: Schema.Finite,
  costUsd: Schema.Finite,
  skill: Schema.optional(Schema.String),
  /** What the verifier said at the end of the run. */
  verifier: Schema.Literals(["pass", "fail", "unknown", "none"]),
})
export type Run = typeof Run.Type

/** What the benchmark's own check said about a task, independent of the agent and its verifier. */
export const Result = Schema.Struct({
  kind: Schema.Literal("result"),
  taskID: Schema.String,
  at: Schema.Finite,
  passed: Schema.Boolean,
})
export type Result = typeof Result.Type

export type Entry = Run | Result
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([Run, Result])))

export const encode = (record: Entry) => JSON.stringify(record)

/** Lines that are not a record, such as a half-written last line, are skipped. */
export function parse(text: string): Entry[] {
  return text.split("\n").flatMap((line) => {
    if (!line.trim()) return []
    const record = decode(line)
    return record._tag === "Some" ? [record.value] : []
  })
}

export type Summary = {
  readonly tasks: number
  readonly successRate: number
  readonly expertCallsPerTask: number
  readonly avgSteps: number
  readonly costPerTask: number
  readonly secondsPerTask: number
  readonly loopsPerTask: number
  /** Commands the policy or the loop guard refused, per task. */
  readonly blockedPerTask: number
  /**
   * Tasks that had a command refused and still failed, as a share of all tasks. A refusal that stopped needed work is
   * a false block, and this is where it shows; a refusal on a task that passed anyway did no harm.
   */
  readonly blockedAndFailedRate: number
  /** Calls to a tool that does not exist, and calls whose name was repaired, per task. */
  readonly unknownToolsPerTask: number
  readonly renamedToolsPerTask: number
  /** Tool calls per task, and those that were wasted: a call that failed, or one to a tool that does not exist. */
  readonly toolCallsPerTask: number
  readonly wastedCallsPerTask: number
  /** Tasks that finished without calling any tool, as a share of all tasks. */
  readonly noToolRate: number
  /** Success on the tool-use tasks (ids starting `tool-`) and on all the others, so a new group does not move the old number. */
  readonly successToolUse: number | undefined
  readonly successOther: number | undefined
  /** Calls that failed, as a share of all tool calls. */
  readonly toolFailureRate: number
  /** Calls and failures of each tool over all runs, busiest first. */
  readonly tools: ReadonlyArray<{ readonly tool: string; readonly calls: number; readonly failed: number }>
  /** Tasks that used a learned skill, as a share of all tasks. */
  readonly skillHitRate: number
  /** Success of the tasks that used a skill. Undefined when none did. */
  readonly successAfterSkill: number | undefined
  /** The verifier said pass and the benchmark check failed: the worst mistake a verifier makes. */
  readonly falsePositiveRate: number
  readonly unknownRate: number
  readonly passedTasks: ReadonlyArray<string>
  readonly failedTasks: ReadonlyArray<string>
}

const mean = (values: ReadonlyArray<number>) => (values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length)
const share = (part: number, whole: number) => (whole === 0 ? 0 : part / whole)

/**
 * One row per task: its newest run joined with its newest benchmark result. Success comes from the benchmark check
 * when there is one, never from the agent's verifier, which is only measured against it.
 */
export function summarize(records: ReadonlyArray<Entry>): Summary {
  const latest = <T extends Entry>(kind: T["kind"]) =>
    records
      .filter((record): record is T => record.kind === kind)
      .reduce((map, record) => map.set(key(record), record), new Map<string, T>())
  const runs = latest<Run>("run")
  const results = latest<Result>("result")
  const ids = [...new Set([...runs.keys(), ...results.keys()])]
  const rows = ids.map((id) => {
    const run = runs.get(id)
    const result = results.get(id)
    const passed = result ? result.passed : run?.verifier === "pass"
    return { id, run, passed, verifier: run?.verifier, benchmarked: result !== undefined }
  })
  const withRun = rows.flatMap((row) => (row.run ? [row.run] : []))
  const skilled = rows.filter((row) => row.run?.skill)
  const checked = rows.filter((row) => row.benchmarked && row.verifier !== undefined && row.verifier !== "none")
  return {
    tasks: rows.length,
    successRate: share(rows.filter((row) => row.passed).length, rows.length),
    expertCallsPerTask: mean(withRun.map((run) => run.expertCalls)),
    avgSteps: mean(withRun.map((run) => run.steps)),
    costPerTask: mean(withRun.map((run) => run.costUsd)),
    secondsPerTask: mean(withRun.map((run) => run.durationMs / 1000)),
    loopsPerTask: mean(withRun.map((run) => run.loops)),
    blockedPerTask: mean(withRun.map((run) => run.blocked)),
    blockedAndFailedRate: share(rows.filter((row) => !row.passed && (row.run?.blocked ?? 0) > 0).length, rows.length),
    toolCallsPerTask: mean(withRun.map((run) => run.toolCalls)),
    wastedCallsPerTask: mean(withRun.map((run) => (run.unknownTools ?? 0) + failedCalls(run))),
    noToolRate: share(withRun.filter((run) => run.toolCalls === 0).length, rows.length),
    successToolUse: successOf(rows.filter((row) => row.id.startsWith(TOOL_TASKS))),
    successOther: successOf(rows.filter((row) => !row.id.startsWith(TOOL_TASKS))),
    unknownToolsPerTask: mean(withRun.map((run) => run.unknownTools ?? 0)),
    renamedToolsPerTask: mean(withRun.map((run) => run.renamedTools ?? 0)),
    toolFailureRate: share(
      byTool(withRun).reduce((sum, item) => sum + item.failed, 0),
      byTool(withRun).reduce((sum, item) => sum + item.calls, 0),
    ),
    tools: byTool(withRun),
    skillHitRate: share(skilled.length, rows.length),
    successAfterSkill: skilled.length === 0 ? undefined : share(skilled.filter((row) => row.passed).length, skilled.length),
    falsePositiveRate: share(checked.filter((row) => row.verifier === "pass" && !row.passed).length, checked.length),
    unknownRate: share(rows.filter((row) => row.verifier === "unknown").length, rows.length),
    passedTasks: rows.filter((row) => row.passed).map((row) => row.id),
    failedTasks: rows.filter((row) => !row.passed).map((row) => row.id),
  }
}

const TOOL_TASKS = "tool-"
const failedCalls = (run: Run) => Object.values(run.tools ?? {}).reduce((sum, count) => sum + count.failed, 0)
const successOf = (rows: ReadonlyArray<{ readonly passed: boolean }>) =>
  rows.length === 0 ? undefined : share(rows.filter((row) => row.passed).length, rows.length)

function byTool(runs: ReadonlyArray<Run>) {
  const totals = runs
    .flatMap((run) => Object.entries(run.tools ?? {}))
    .reduce((map, [tool, count]) => {
      const seen = map.get(tool) ?? { calls: 0, failed: 0 }
      return map.set(tool, { calls: seen.calls + count.calls, failed: seen.failed + count.failed })
    }, new Map<string, { calls: number; failed: number }>())
  return [...totals].map(([tool, count]) => ({ tool, ...count })).sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool))
}

// A run without a task id (real use, not the benchmark) is its own row.
const key = (record: Entry) => (record.kind === "result" ? record.taskID : (record.taskID ?? record.runID))

export type Comparison = {
  readonly base: Summary
  readonly current: Summary
  /** Passed before, fails now. */
  readonly regressions: ReadonlyArray<string>
  readonly fixed: ReadonlyArray<string>
}

export function compare(base: ReadonlyArray<Entry>, current: ReadonlyArray<Entry>): Comparison {
  const before = summarize(base)
  const after = summarize(current)
  return {
    base: before,
    current: after,
    regressions: before.passedTasks.filter((id) => after.failedTasks.includes(id)),
    fixed: before.failedTasks.filter((id) => after.passedTasks.includes(id)),
  }
}

const pct = (value: number) => `${(value * 100).toFixed(0)}%`
const delta = (before: number, after: number, format: (value: number) => string) =>
  `${format(before)} -> ${format(after)}`

export function report(comparison?: Comparison, single?: Summary) {
  const current = comparison?.current ?? single!
  const row = (name: string, pick: (summary: Summary) => number, format: (value: number) => string) =>
    `| ${name} | ${comparison ? delta(pick(comparison.base), pick(current), format) : format(pick(current))} |`
  return [
    `Tasks: ${current.tasks}`,
    "",
    "| Metric | Value |",
    "|---|---|",
    row("Success rate", (s) => s.successRate, pct),
    row("Expert calls per task", (s) => s.expertCallsPerTask, (v) => v.toFixed(2)),
    row("Steps per task", (s) => s.avgSteps, (v) => v.toFixed(1)),
    row("Cost per task (USD)", (s) => s.costPerTask, (v) => v.toFixed(4)),
    row("Seconds per task", (s) => s.secondsPerTask, (v) => v.toFixed(1)),
    row("Loops per task", (s) => s.loopsPerTask, (v) => v.toFixed(2)),
    row("Blocked commands per task", (s) => s.blockedPerTask, (v) => v.toFixed(2)),
    row("Failed tasks with a block (false-block suspects)", (s) => s.blockedAndFailedRate, pct),
    row("Tool calls per task", (s) => s.toolCallsPerTask, (v) => v.toFixed(1)),
    row("Wasted tool calls per task (failed or no such tool)", (s) => s.wastedCallsPerTask, (v) => v.toFixed(2)),
    row("Tasks that used no tool", (s) => s.noToolRate, pct),
    row("Calls to a tool that does not exist, per task", (s) => s.unknownToolsPerTask, (v) => v.toFixed(2)),
    row("Tool names repaired, per task", (s) => s.renamedToolsPerTask, (v) => v.toFixed(2)),
    row("Tool calls that failed", (s) => s.toolFailureRate, pct),
    row("Skill hit rate", (s) => s.skillHitRate, pct),
    row("Verifier false positives", (s) => s.falsePositiveRate, pct),
    row("Verifier unknown", (s) => s.unknownRate, pct),
    ...(current.successToolUse === undefined || current.successOther === undefined
      ? []
      : [`| Success on tool-use tasks | ${pct(current.successToolUse)} |`, `| Success on the other tasks | ${pct(current.successOther)} |`]),
    ...(current.successAfterSkill === undefined ? [] : [`| Success after a skill | ${pct(current.successAfterSkill)} |`]),
    ...(current.tools.length === 0
      ? []
      : ["", "| Tool | Calls | Failed |", "|---|---|---|", ...current.tools.map((item) => `| ${item.tool} | ${item.calls} | ${item.failed} |`)]),
    ...(comparison
      ? [
          "",
          `Regressions (passed before, fail now): ${comparison.regressions.join(", ") || "none"}`,
          `Fixed: ${comparison.fixed.join(", ") || "none"}`,
        ]
      : [`Failed: ${current.failedTasks.join(", ") || "none"}`]),
  ].join("\n")
}
