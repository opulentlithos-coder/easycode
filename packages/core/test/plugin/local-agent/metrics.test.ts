import { describe, expect, test } from "bun:test"
import { LocalAgentMetrics } from "@opencode/core/plugin/local-agent/metrics"

const run = (taskID: string, change: Partial<LocalAgentMetrics.Run> = {}): LocalAgentMetrics.Run => ({
  kind: "run",
  runID: `r-${taskID}-${change.at ?? 1}`,
  taskID,
  at: 1,
  durationMs: 2000,
  steps: 4,
  toolCalls: 3,
  loops: 0,
  blocked: 0,
  expertCalls: 0,
  tokens: 100,
  expertTokens: 0,
  costUsd: 0.01,
  verifier: "pass",
  ...change,
})
const result = (taskID: string, passed: boolean, at = 2): LocalAgentMetrics.Result => ({ kind: "result", taskID, at, passed })

describe("metrics", () => {
  test("success comes from the benchmark check, and a verifier that said pass on a failed task is a false positive", () => {
    const summary = LocalAgentMetrics.summarize([
      run("a"),
      result("a", true),
      run("b", { verifier: "pass", expertCalls: 2 }),
      result("b", false),
      run("c", { verifier: "unknown" }),
      result("c", false),
    ])
    expect(summary.tasks).toBe(3)
    expect(summary.successRate).toBeCloseTo(1 / 3)
    expect(summary.falsePositiveRate).toBeCloseTo(1 / 3)
    expect(summary.unknownRate).toBeCloseTo(1 / 3)
    expect(summary.expertCallsPerTask).toBeCloseTo(2 / 3)
    expect(summary.failedTasks).toEqual(["b", "c"])
  })

  test("the newest run of a task counts, and skill use is measured against success", () => {
    const summary = LocalAgentMetrics.summarize([
      run("a", { at: 1, skill: "s1" }),
      result("a", false, 2),
      run("a", { at: 3, skill: "s1" }),
      result("a", true, 4),
      run("b"),
      result("b", true),
    ])
    expect(summary.tasks).toBe(2)
    expect(summary.skillHitRate).toBeCloseTo(1 / 2)
    expect(summary.successAfterSkill).toBe(1)
  })

  test("a run outside the benchmark counts by its own verifier", () => {
    const summary = LocalAgentMetrics.summarize([run("x", { taskID: undefined, verifier: "pass" })])
    expect(summary.successRate).toBe(1)
    expect(LocalAgentMetrics.summarize([]).successRate).toBe(0)
  })

  test("a log round-trips, and a half-written last line is skipped", () => {
    const records = [run("a"), result("a", true)]
    const text = records.map(LocalAgentMetrics.encode).join("\n") + '\n{"kind":"run","runI'
    expect(LocalAgentMetrics.parse(text)).toEqual(records)
  })

  test("compare lists what regressed and what was fixed", () => {
    const base = [run("a"), result("a", true), run("b"), result("b", false)]
    const now = [run("a"), result("a", false), run("b"), result("b", true)]
    const comparison = LocalAgentMetrics.compare(base, now)
    expect(comparison.regressions).toEqual(["a"])
    expect(comparison.fixed).toEqual(["b"])
    expect(LocalAgentMetrics.report(comparison)).toContain("Regressions (passed before, fail now): a")
  })
})
