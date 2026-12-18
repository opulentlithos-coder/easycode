import { describe, expect, test } from "bun:test"
import { LocalAgentEscalation } from "@opencode/core/plugin/local-agent/escalation"

const calm = { verifyFailures: 0, stalledSteps: 0, steps: 3, unknownReview: false, expertCalls: 0 }

describe("escalation", () => {
  test("asks nothing while the work moves", () => {
    expect(LocalAgentEscalation.decide(calm)).toEqual({ ask: false })
  })

  test.each([
    [{ verifyFailures: 2 }, "verify-failures"],
    [{ stalledSteps: 3 }, "no-progress"],
    [{ steps: 40 }, "step-budget"],
    [{ unknownReview: true }, "needs-review"],
  ] as const)("asks on %o", (change, reason) => {
    expect(LocalAgentEscalation.decide({ ...calm, ...change })).toEqual({ ask: true, reason })
  })

  test("a used-up expert budget blocks, it does not ask", () => {
    expect(LocalAgentEscalation.decide({ ...calm, verifyFailures: 5, expertCalls: 3 })).toEqual({
      ask: false,
      blocked: "expert-budget",
    })
  })

  test("the brief is scrubbed, cut to size and keeps the newest steps", () => {
    const steps = Array.from({ length: 400 }, (_, index) => `step ${index} with C:\\Users\\Someone\\file`)
    const text = LocalAgentEscalation.brief(
      {
        query: "fix the build, key sk-abcdefghijklmnopqrstuvwx",
        criteria: ["bun test exits 0"],
        steps,
        lastError: "boom",
        reason: "verify-failures",
      },
      { home: "C:\\Users\\Someone", maxChars: 2_000 },
    )
    expect(text.length).toBeLessThanOrEqual(2_000)
    expect(text).not.toContain("sk-abc")
    expect(text).not.toContain("Someone")
    expect(text).toContain("step 399")
    expect(text).not.toContain("step 0 ")
    expect(text).toContain("older steps left out")
  })

  test("the cache returns what was stored for the same text", () => {
    const cache = LocalAgentEscalation.cache()
    const key = cache.key("same question")
    expect(cache.get(key)).toBeUndefined()
    cache.set(key, "answer")
    expect(cache.get(cache.key("same question"))).toBe("answer")
  })
})
