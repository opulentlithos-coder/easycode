import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { LocalAgentVerifier } from "@opencode/core/plugin/local-agent/verifier"

const bun = process.execPath
let dir = ""
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "la-verify-"))
  await writeFile(path.join(dir, "out.txt"), "hello world")
})
afterAll(() => rm(dir, { recursive: true, force: true }))

describe("verifier", () => {
  test("a command that exits 0 passes and one that exits 1 fails with its output", async () => {
    const summary = await LocalAgentVerifier.verify(
      [
        { type: "exit", command: [bun, "-e", "process.exit(0)"] },
        { type: "exit", command: [bun, "-e", "console.error('boom'); process.exit(1)"] },
      ],
      dir,
    )
    expect(summary.status).toBe("fail")
    expect(summary.results.map((result) => result.status)).toEqual(["pass", "fail"])
    expect(LocalAgentVerifier.failures(summary)).toContain("boom")
  })

  test("an expected exit code other than 0 is respected", async () => {
    const summary = await LocalAgentVerifier.verify([{ type: "exit", command: [bun, "-e", "process.exit(3)"], code: 3 }], dir)
    expect(summary.status).toBe("pass")
  })

  test("output and file checks compare text", async () => {
    const summary = await LocalAgentVerifier.verify(
      [
        { type: "output", command: [bun, "-e", "console.log('v1.2.3')"], matches: "v\\d+\\.\\d+" },
        { type: "file", path: "out.txt", contains: "hello" },
        { type: "file", path: "out.txt", contains: "absent" },
        { type: "file", path: "missing.txt" },
      ],
      dir,
    )
    expect(summary.results.map((result) => result.status)).toEqual(["pass", "pass", "fail", "fail"])
  })

  test("a missing program fails, it does not throw", async () => {
    const summary = await LocalAgentVerifier.verify([{ type: "exit", command: ["definitely-not-a-program-xyz"] }], dir)
    expect(summary.status).toBe("fail")
    expect(summary.results[0]?.detail).toContain("could not run")
  })

  test("a command that runs past its timeout fails", async () => {
    const summary = await LocalAgentVerifier.verify(
      [{ type: "exit", command: [bun, "-e", "setTimeout(() => {}, 30000)"], timeoutMs: 300 }],
      dir,
    )
    expect(summary.status).toBe("fail")
  })

  test("a manual check is unknown, and no checks at all is unknown, never a pass", async () => {
    expect((await LocalAgentVerifier.verify([{ type: "manual", note: "looks right" }], dir)).status).toBe("unknown")
    expect((await LocalAgentVerifier.verify([], dir)).status).toBe("unknown")
    const mixed = await LocalAgentVerifier.verify(
      [{ type: "manual", note: "x" }, { type: "exit", command: [bun, "-e", "process.exit(1)"] }],
      dir,
    )
    expect(mixed.status).toBe("fail")
  })

  test("rounds: fail retries until the cap, then escalates; unknown goes to review", () => {
    const fail = { status: "fail" as const, results: [] }
    expect(LocalAgentVerifier.next(fail, 1, 3)).toBe("retry")
    expect(LocalAgentVerifier.next(fail, 3, 3)).toBe("escalate")
    expect(LocalAgentVerifier.next({ status: "unknown", results: [] }, 1, 3)).toBe("review")
    expect(LocalAgentVerifier.next({ status: "pass", results: [] }, 9, 3)).toBe("done")
  })

  test("what a turn showed: the last build or test command decides", () => {
    const history = (...items: Array<[string, number | null]>) => items.map(([command, code]) => ({ command, code }))
    expect(LocalAgentVerifier.observed(history(["ls", 0]))).toBe("unknown")
    expect(LocalAgentVerifier.observed(history(["bun test", 1], ["bun test", 0]))).toBe("pass")
    expect(LocalAgentVerifier.observed(history(["bun test", 0], ["npm run build", 1]))).toBe("fail")
    expect(LocalAgentVerifier.observed(history(["cat test.txt", 0]))).toBe("unknown")
  })

  test("argv only for commands without shell syntax", () => {
    expect(LocalAgentVerifier.argv("bun test --bail")).toEqual(["bun", "test", "--bail"])
    expect(LocalAgentVerifier.argv("bun test | tee out")).toBeUndefined()
    expect(LocalAgentVerifier.argv('echo "hi"')).toBeUndefined()
  })
})
