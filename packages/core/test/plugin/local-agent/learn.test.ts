import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { LocalAgentLearn } from "@opencode/core/plugin/local-agent/learn"
import { LocalAgentVerifier } from "@opencode/core/plugin/local-agent/verifier"

const pass: LocalAgentVerifier.Summary = { status: "pass", results: [] }
const NOW = Date.UTC(2026, 11, 15)
const DAY = 24 * 60 * 60 * 1000

const meta = (change: Partial<LocalAgentLearn.Meta> = {}): LocalAgentLearn.Meta => ({
  id: "a",
  name: "make-report",
  description: "generate the monthly report file",
  os: "linux",
  params: {},
  steps: ["echo hi"],
  criteria: [{ type: "exit", command: ["true"] }],
  learnedFrom: "local",
  successCount: 1,
  failCount: 0,
  lastVerified: NOW,
  replayed: true,
  ...change,
})

describe("distill and parameterize", () => {
  test("keeps only commands that worked, once each, in order", () => {
    const steps = [
      { command: "npm i", ok: false, actor: "local" as const },
      { command: "npm install", ok: true, actor: "local" as const },
      { command: "npm install", ok: true, actor: "local" as const },
      { command: "bun test", ok: true, actor: "expert" as const },
    ]
    expect(LocalAgentLearn.distill(steps)).toEqual(["npm install", "bun test"])
  })

  test("paths and ports become parameters, the same value with the same name", () => {
    const made = LocalAgentLearn.parameterize([
      "cat /home/u/app/a.txt > /home/u/app/b.txt",
      "bun dev --port 3000",
      "curl http://localhost:3000/health",
      "type C:\\work\\x.txt",
    ])
    expect(made.commands).toEqual([
      "cat {path_1} > {path_2}",
      "bun dev --port {port}",
      "curl http://localhost:{port}/health",
      "type {path_3}",
    ])
    expect(made.params).toEqual({
      path_1: "/home/u/app/a.txt",
      path_2: "/home/u/app/b.txt",
      port: "3000",
      path_3: "C:\\work\\x.txt",
    })
    expect(LocalAgentLearn.fill(made.commands, { ...made.params, port: "8080" })[1]).toBe("bun dev --port 8080")
  })
})

describe("gate", () => {
  const criteria = [{ type: "exit" as const, command: ["bun", "test"] }]
  test("passes only a verified run with a machine check and safe commands", () => {
    expect(LocalAgentLearn.gate({ verification: pass, commands: ["bun test"], criteria }).ok).toBe(true)
  })

  test.each([
    ["not verified", { verification: { status: "unknown" as const, results: [] }, commands: ["bun test"], criteria }],
    ["no criteria", { verification: pass, commands: ["bun test"], criteria: [] }],
    ["manual only", { verification: pass, commands: ["bun test"], criteria: [{ type: "manual" as const, note: "x" }] }],
    ["no commands", { verification: pass, commands: [], criteria }],
    ["a command that needs a yes", { verification: pass, commands: ["git push origin dev"], criteria }],
  ])("refuses: %s", (_, input) => expect(LocalAgentLearn.gate(input).ok).toBe(false))
})

describe("replay", () => {
  let dir = ""
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "la-replay-"))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  test("runs the steps with the given values, then the checks, in the fresh folder", async () => {
    const steps = [process.platform === "win32" ? "Set-Content -Path {name} -Value ok" : "printf ok > {name}"]
    const result = await LocalAgentLearn.replay(
      { steps, criteria: [{ type: "file", path: "made.txt", contains: "ok" }] },
      { name: "made.txt" },
      dir,
    )
    expect(result.ok).toBe(true)
    expect((await readFile(path.join(dir, "made.txt"), "utf8")).trim()).toBe("ok")
  })

  test("a failing step stops the replay", async () => {
    const result = await LocalAgentLearn.replay({ steps: ["exit 3"], criteria: [] }, {}, dir)
    expect(result.ok).toBe(false)
  })

  test("a skill whose checks fail is not good", async () => {
    await writeFile(path.join(dir, "present.txt"), "x")
    const result = await LocalAgentLearn.replay(
      { steps: [process.platform === "win32" ? "echo done" : "true"], criteria: [{ type: "file", path: "absent.txt" }] },
      {},
      dir,
    )
    expect(result.ok).toBe(false)
  })
})

describe("lifecycle", () => {
  test("a fresh, replayed skill on this OS is active; others are not", () => {
    expect(LocalAgentLearn.state(meta(), NOW, "linux")).toBe("active")
    expect(LocalAgentLearn.state(meta({ replayed: false }), NOW, "linux")).toBe("candidate")
    expect(LocalAgentLearn.state(meta(), NOW, "win32")).toBe("stale")
    expect(LocalAgentLearn.state(meta({ lastVerified: NOW - 31 * DAY }), NOW, "linux")).toBe("stale")
  })

  test("failures demote and then remove; a pass refreshes the verification", () => {
    const once = LocalAgentLearn.record(meta(), false, NOW)
    expect(LocalAgentLearn.state(once, NOW, "linux")).toBe("active")
    const twice = LocalAgentLearn.record(once, false, NOW)
    expect(LocalAgentLearn.state(twice, NOW, "linux")).toBe("demoted")
    const many = LocalAgentLearn.record(LocalAgentLearn.record(twice, false, NOW), false, NOW)
    expect(LocalAgentLearn.state(many, NOW, "linux")).toBe("remove")
    const stale = meta({ lastVerified: NOW - 40 * DAY })
    expect(LocalAgentLearn.record(stale, true, NOW).lastVerified).toBe(NOW)
  })

  test("a skill learned again is the same skill, and promotion makes it offered", () => {
    const input = { query: "build the app", commands: ["bun install", "bun run build"], criteria: [], os: "linux", learnedFrom: "local" as const, now: NOW }
    const first = LocalAgentLearn.candidate(input)
    expect(LocalAgentLearn.candidate(input).id).toBe(first.id)
    expect(LocalAgentLearn.state(first, NOW, "linux")).toBe("candidate")
    expect(LocalAgentLearn.state(LocalAgentLearn.promote(first, NOW), NOW, "linux")).toBe("active")
  })

  test("match picks the closest active skill and ignores the rest", () => {
    const report = meta({ id: "r" })
    const build = meta({ id: "b", name: "build-app", description: "compile and bundle the web application" })
    const candidate = meta({ id: "c", name: "report-draft", description: "generate the monthly report file", replayed: false })
    expect(LocalAgentLearn.match("please generate the monthly report", [build, candidate, report], NOW, "linux")?.id).toBe("r")
    expect(LocalAgentLearn.match("translate this poem to french", [build, report], NOW, "linux")).toBeUndefined()
  })

  test("duplicates keep the one with the better record", () => {
    const good = meta({ id: "good", successCount: 5 })
    const bad = meta({ id: "bad", successCount: 1, failCount: 1 })
    expect(LocalAgentLearn.duplicates([bad, good, meta({ id: "other", steps: ["different"] })])).toEqual({
      keep: ["good", "other"],
      drop: ["bad"],
    })
  })

  test("the SKILL.md lists steps and checks, and nothing else from the log", () => {
    const text = LocalAgentLearn.markdown(meta({ steps: ["cat {path_1}"], params: { path_1: "/a/b" }, criteria: [{ type: "file", path: "out.txt" }] }))
    expect(text).toContain("name: make-report")
    expect(text).toContain("1. `cat {path_1}`")
    expect(text).toContain("file out.txt")
  })
})
