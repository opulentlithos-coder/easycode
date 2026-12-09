import { describe, expect, test } from "bun:test"
import { Effect, Schema } from "effect"
import fs from "fs/promises"
import path from "path"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { HybridPlugin } from "@opencode/core/plugin/hybrid"
import { HybridAdmin } from "@opencode/core/plugin/hybrid/admin"
import { HybridExpert } from "@opencode/core/plugin/hybrid/expert"
import { HybridLearned } from "@opencode/core/plugin/hybrid/learned"
import { HybridTrace } from "@opencode/core/plugin/hybrid/trace"
import { HybridTranscript } from "@opencode/core/plugin/hybrid/transcript"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Document, Info } from "@opencode/schema/config"
import { ConfigExperimental } from "@opencode/schema/config/experimental"
import { ConfigModel } from "@opencode/schema/config/model"
import { FSUtil } from "@opencode/util/fs-util"
import LOCAL_TEXT from "../../src/plugin/hybrid/local.txt"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(FSUtil.node))

const env = { os: "win32", arch: "x64", shell: "powershell", cwd: "C:/work" }

const plan = {
  summary: "Install Python with winget.",
  assumptions: [],
  steps: [
    { id: "s1", goal: "Install", command: "winget install -e --id Python.Python.3.13", verify: "py --version" },
    { id: "s2", goal: "Verify", command: "python --version", expect: "Python 3.13.x" },
  ],
  needs_user: [],
}

describe("HybridExpert", () => {
  test("parses a plan wrapped in prose or a code fence, and fills missing lists", () => {
    const text =
      'Here you go:\n```json\n{"summary":"Do it","steps":[{"id":"s1","goal":"Run","command":"echo hi"}]}\n```'
    expect(HybridExpert.parse(text)).toEqual({
      summary: "Do it",
      assumptions: [],
      steps: [{ id: "s1", goal: "Run", command: "echo hi" }],
      needs_user: [],
    })
  })

  test("rejects text without a valid plan", () => {
    expect(HybridExpert.parse("I would use winget.")).toBeUndefined()
    expect(HybridExpert.parse('{"summary": 1}')).toBeUndefined()
  })

  test("builds a follow-up prompt with the environment, the previous plan and the escaped failed step", () => {
    const prompt = HybridExpert.prompt({
      environment: env,
      question: "Install Python",
      previous: plan,
      failed: { id: "s2", command: "python --version", output: "<not found>" },
    })
    expect(prompt).toContain("os=win32 arch=x64 shell=powershell")
    expect(prompt).toContain("<previous_plan>")
    expect(prompt).toContain('<failed_step id="s2">')
    expect(prompt).toContain("&lt;not found&gt;")
    expect(prompt).toContain("corrected plan")
    expect(prompt).not.toContain("${")
  })

  test("tells the expert to write paths with forward slashes and no nested double quotes", () => {
    const prompt = HybridExpert.prompt({ environment: env, question: "Create a venv" })
    expect(prompt).toContain("write forward slashes, never a backslash")
    expect(prompt).toContain("Do not put double quotes inside a command")
  })

  test("sends what the local model already ran, with the failures and their real output, escaped", () => {
    const tried = [
      { actor: "local", summary: "python -m venv .venv", ok: true, output: "" },
      { actor: "local", summary: "test -e ./x", ok: false, output: "test : not <recognized>" },
    ]
    const prompt = HybridExpert.prompt({ environment: env, question: "Create a venv", tried })
    expect(prompt).toContain("<tried>\n1. [ok] (local) python -m venv .venv")
    expect(prompt).toContain("2. [FAILED] (local) test -e ./x\n   test : not &lt;recognized&gt;")
    expect(prompt).toContain("Return a corrected plan that starts from the point of failure")
    expect(HybridExpert.prompt({ environment: env, question: "Create a venv" })).not.toContain("<tried>\n")
    expect(prompt).not.toContain("${")
  })

  test("shows the diagnosis first and tells the model to follow the plan exactly", () => {
    const text = HybridExpert.format("pln_2", {
      ...plan,
      diagnosis: "`test -e` is a POSIX command, PowerShell has no `test`.",
    })
    expect(text).toContain("What went wrong: `test -e` is a POSIX command")
    expect(text.indexOf("What went wrong")).toBeLessThan(text.indexOf("Steps ("))
    expect(text).toContain("Follow this plan exactly")
    expect(text).toContain('plan_id "pln_2"')
    expect(HybridExpert.format("pln_1", plan)).not.toContain("What went wrong")
  })

  test("has the expert judge a draft answer, and shows its verdict when there are no steps", () => {
    const prompt = HybridExpert.prompt({
      environment: env,
      question: "Is this answer correct and complete?",
      context: "Ek hi version hai.",
    })
    expect(prompt).toContain("whether a draft answer in <context> is correct")
    expect(prompt).toContain("The steps may be empty when the draft is right")
    expect(prompt).toContain("<context>\nEk hi version hai.\n</context>")
    const text = HybridExpert.format("pln_9", {
      summary: "Wrong: there are six.",
      diagnosis: "java -version shows only the default.",
      assumptions: [],
      steps: [],
      needs_user: [],
    })
    expect(text).toContain("Expert answer pln_9: Wrong: there are six.")
    expect(text).toContain("What went wrong: java -version shows only the default.")
    expect(text).toContain("No steps are needed")
    expect(text).not.toContain("Steps:")
  })

  test("tells the expert to put the corrected command first and to explain what was wrong", () => {
    const prompt = HybridExpert.prompt({ environment: env, question: "Create a venv" })
    expect(prompt).toContain("set diagnosis to one or two plain sentences")
    expect(prompt).toContain("Make the first step of the plan that corrected command")
    expect(prompt).toContain('"diagnosis":')
  })

  test("recognises a plan command however its slashes, quotes and case are written, and names the next step", () => {
    const steps = [
      {
        id: "s1",
        goal: "Create",
        command: "python -m venv .venv",
        verify: "if (-not (Test-Path ./.venv/Scripts/python.exe)) { exit 1 }",
      },
      { id: "s2", goal: "Run", command: "./.venv/Scripts/python.exe --version" },
    ]
    const venv = { summary: "x", assumptions: [], steps, needs_user: [] }
    expect(HybridExpert.followPlan(venv, [], "python -m venv .venv")).toMatchObject({
      onPlan: true,
      next: { id: "s1" },
    })
    expect(
      HybridExpert.followPlan(venv, ["python -m venv .venv"], ".\\.venv\\Scripts\\python.exe --version"),
    ).toMatchObject({
      onPlan: true,
      next: { id: "s2" },
    })
    expect(
      HybridExpert.followPlan(venv, ["python -m venv .venv"], "Test-Path './.venv/Scripts/python.exe'").onPlan,
    ).toBe(true)
    const off = HybridExpert.followPlan(venv, ["python -m venv .venv"], "Get-ChildItem -Path .venv -Recurse")
    expect(off.onPlan).toBe(false)
    expect(off.next?.id).toBe("s2")
    expect(
      HybridExpert.followPlan(venv, ["python -m venv .venv", "./.venv/Scripts/python.exe --version"], "ls").next,
    ).toBeUndefined()
  })

  test("tells the expert to give shell commands and to leave installers to the user", () => {
    const prompt = HybridExpert.prompt({ environment: env, question: "Install Java" })
    expect(prompt).toContain("Never tell it to download or run an .exe or .msi installer")
    expect(prompt).toContain("put it in needs_user")
  })

  test("tells the expert that a verify command must fail with a non-zero exit code", () => {
    const prompt = HybridExpert.prompt({ environment: env, question: "Create a venv" })
    expect(prompt).toContain("A verify command must exit with a non-zero code when the check fails")
    expect(prompt).not.toContain("${")
  })

  test("formats the plan as numbered steps that name the plan id", () => {
    const text = HybridExpert.format("pln_1", plan)
    expect(text).toContain("Expert plan pln_1: Install Python with winget.")
    expect(text).toContain("1. [s1] Install")
    expect(text).toContain("   command: winget install -e --id Python.Python.3.13")
    expect(text).toContain("   verify: py --version")
    expect(text).toContain('plan_id "pln_1"')
  })

  test("redacts secrets, emails and the home directory", () => {
    const text = HybridExpert.redact(
      "key sk-abcdefghijklmnopqrstuvwx token=hunter2 mail me@example.com at /home/me/project Bearer abcdefghijklmnop",
      "/home/me",
    )
    expect(text).not.toContain("sk-abcdefghijklmnopqrstuvwx")
    expect(text).not.toContain("hunter2")
    expect(text).not.toContain("me@example.com")
    expect(text).not.toContain("abcdefghijklmnop")
    expect(text).toContain("~/project")
  })

  test("parses a review, keeping at most five non-empty lessons", () => {
    const review = HybridExpert.parseReview(
      'Verdict below.\n{"verdict":"partial","score":0.6,"reason":"Installed but not verified.","lessons":["Run py --version after winget.","", "a","b","c","d","e"]}',
    )
    expect(review).toEqual({
      verdict: "partial",
      score: 0.6,
      reason: "Installed but not verified.",
      lessons: ["Run py --version after winget.", "a", "b", "c", "d"],
      alternatives: [],
      skills: [],
    })
    expect(HybridExpert.parseReview('{"verdict":"maybe"}')).toBeUndefined()
    expect(HybridExpert.parseReview('{"verdict":"failed"}')).toEqual({
      verdict: "failed",
      reason: "",
      lessons: [],
      alternatives: [],
      skills: [],
    })
  })

  test("keeps the expert's micro-skills that have a name and a workflow, and turns them into skills", () => {
    const review = HybridExpert.parseReview(
      JSON.stringify({
        verdict: "success",
        skills: [
          {
            name: "detect-package-manager",
            purpose: "Find the package manager.",
            workflow: ["Run `winget --version`"],
            validation: ["Exit code is 0"],
            platforms: ["Windows", "linux"],
            related: ["install-package"],
          },
          { name: "", workflow: ["x"] },
          { name: "no-workflow" },
        ],
      }),
    )
    expect(review?.skills.map((item) => item.name)).toEqual(["detect-package-manager"])
    const made = HybridLearned.fromMicro(
      review!.skills[0]!,
      {
        sessionID: "ses_1",
        turnID: "msg_1",
        prompt: "install python",
        env: { os: "win32", shell: "powershell" },
        summaries: [],
        executed: [],
        delegated: false,
        now: 1,
      },
      ["validate-install"],
    )
    expect(made.kind).toBe("micro")
    expect(made.platforms).toEqual(["windows", "linux"])
    expect(made.related).toEqual(["install-package", "validate-install"])
    expect(HybridLearned.markdown(made)).toContain("## Validation")
    // The expert says "windows"; the platform in use reports "win32".
    expect(HybridLearned.match("find the package manager", { os: "win32" }, [made])?.best?.skill.id).toBe(made.id)
    expect(HybridLearned.match("find the package manager", { os: "darwin" }, [made])?.best).toBeUndefined()
  })

  test("shows the master's decision and lesson, and sends an escalation package", () => {
    const text = HybridExpert.format("pln_9", { ...plan, decision: "CORRECT", why: "winget beats a manual download." })
    expect(text).toContain("(CORRECT)")
    expect(text).toContain("Lesson: winget beats a manual download.")
    const asked = HybridExpert.prompt({
      environment: env,
      question: "fix it",
      escalation: { goal: "install python", tools: ["shell"], commands: 2, attempts: 1, errors: ["winget: not found"], assumptions: [] },
    })
    expect(asked).toContain("<escalation>")
    expect(asked).toContain("winget: not found")
  })

  test("builds a review prompt from the task, the plans and the escaped tool output", () => {
    const prompt = HybridExpert.reviewPrompt({
      environment: env,
      task: "python install karo",
      plans: [["pln_1", plan]],
      executed: [
        { actor: "local", summary: "python --version", ok: false, output: "<not recognized>" },
        { actor: "local", summary: "py --version", ok: true, output: "Python 3.13.1" },
      ],
    })
    expect(prompt).toContain("Environment: win32 x64, shell powershell")
    expect(prompt).toContain('<plan id="pln_1">')
    expect(prompt).toContain("1. [FAILED] (local) python --version\n   &lt;not recognized&gt;")
    expect(prompt).toContain("2. [ok] (local) py --version\n   Python 3.13.1")
    expect(prompt).not.toContain("${")
    expect(prompt).not.toContain("not valid JSON")
  })

  test("asks for the JSON object only when a review is requested again", () => {
    const input = { environment: env, task: "python install karo", plans: [], executed: [] }
    expect(HybridExpert.reviewPrompt({ ...input, retry: true })).toContain("Reply with the JSON object only.")
  })

  test("rejects a review whose JSON is cut off, so that it is asked for again", () => {
    // A real reply: the last lesson ends with a stray `].}` instead of closing the string and the array.
    const broken =
      '{"verdict":"partial","score":0.43,"reason":"Not verified.","lessons":["Use `py -3 -m venv .venv`.","Keep the backslashes and the leading `.\\\\"].}'
    expect(HybridExpert.parseReview(broken)).toBeUndefined()
  })

  test("keeps the last lines of a long output", () => {
    const output = Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n")
    const kept = HybridExpert.tail(output, 3)
    expect(kept).toBe("[97 earlier lines omitted]\nline 97\nline 98\nline 99")
  })
})

const turn = (overrides: Partial<HybridLearned.Turn> = {}): HybridLearned.Turn => ({
  sessionID: "ses_1",
  turnID: "msg_1",
  prompt: "python install karo",
  env: { os: "win32", shell: "powershell" },
  expert: "anthropic/claude",
  summaries: ["Install Python with winget."],
  executed: [
    { tool: "shell", summary: "python --version", ok: false, output: "python: The term 'python' is not recognized" },
    { tool: "shell", summary: "winget install -e --id Python.Python.3.13", ok: true, output: "Successfully installed" },
    { tool: "shell", summary: "py --version", ok: true, output: "Python 3.13.1" },
  ],
  delegated: false,
  now: 1_000,
  ...overrides,
})

describe("HybridLearned", () => {
  test("builds a skill from the verified steps, with failures the turn got past as pitfalls", () => {
    const skill = HybridLearned.build(turn())
    expect(skill).toMatchObject({
      id: "python-install-win32",
      status: "candidate",
      executor: "local",
      env: { os: "win32", shell: "powershell" },
      steps: ["`winget install -e --id Python.Python.3.13`", "`py --version`"],
      examples: ["python install karo"],
      trace: [{ session_id: "ses_1", turn_id: "msg_1" }],
    })
    expect(skill?.pitfalls).toEqual(["`python --version` failed: python: The term 'python' is not recognized"])
  })

  test("builds nothing when no step succeeded", () => {
    expect(
      HybridLearned.build(turn({ executed: [{ tool: "shell", summary: "x", ok: false, output: "error" }] })),
    ).toBeUndefined()
  })

  test("merges a newer run: new steps replace old ones, examples and pitfalls accumulate", () => {
    const first = HybridLearned.build(turn())!
    const second = HybridLearned.build(
      turn({
        prompt: "install python please",
        turnID: "msg_2",
        executed: [{ tool: "shell", summary: "winget install Python.Python.3.14", ok: true, output: "ok" }],
        now: 2_000,
      }),
    )!
    const merged = HybridLearned.merge(first, second)
    expect(merged.version).toBe(2)
    expect(merged.steps).toEqual(["`winget install Python.Python.3.14`"])
    expect(merged.examples).toEqual(["python install karo", "install python please"])
    expect(merged.pitfalls).toEqual(first.pitfalls)
    expect(merged.trace.map((item) => item.turn_id)).toEqual(["msg_1", "msg_2"])
  })

  test("promotes a skill after wins and moves repeated escalations to the expert", () => {
    const skill = HybridLearned.build(turn())!
    const trusted = [1, 2, 3].reduce((meta, now) => HybridLearned.record(meta, "win", now), skill)
    expect(trusted).toMatchObject({ status: "trusted", executor: "local", wins: 3, uses: 3 })

    const escalated = [1, 2].reduce((meta, now) => HybridLearned.record(meta, "escalated", now), skill)
    expect(escalated).toMatchObject({ executor: "expert", losses: 2, escalations: 2 })

    const retired = [1, 2, 3].reduce((meta, now) => HybridLearned.record(meta, "loss", now), skill)
    expect(retired.status).toBe("retired")
  })

  test("matches a prompt to a skill of the same OS only, and never to a retired one", () => {
    const skill = HybridLearned.build(turn())!
    expect(HybridLearned.match("please install python", { os: "win32" }, [skill])?.best?.skill.id).toBe(skill.id)
    expect(HybridLearned.match("please install python", { os: "linux" }, [skill])?.best).toBeUndefined()
    expect(HybridLearned.match("deploy the website", { os: "win32" }, [skill])?.best).toBeUndefined()
    expect(
      HybridLearned.match("please install python", { os: "win32" }, [{ ...skill, status: "retired" }])?.best,
    ).toBeUndefined()
  })

  test("renders a SKILL.md with frontmatter, steps and pitfalls", () => {
    const text = HybridLearned.markdown(HybridLearned.build(turn())!)
    expect(text.startsWith("---\nname: python-install-win32\ndescription: ")).toBe(true)
    expect(text).toContain("## Steps\n1. `winget install -e --id Python.Python.3.13`\n2. `py --version`")
    expect(text).toContain("## Pitfalls")
  })

  test("round-trips its bookkeeping, reads files from before lessons and feedback, and rejects malformed files", () => {
    const skill = HybridLearned.build(turn())!
    expect(HybridLearned.parseMeta(JSON.parse(JSON.stringify(skill)))).toEqual(skill)
    const older = JSON.parse(JSON.stringify(skill))
    delete older.lessons
    delete older.feedback
    expect(HybridLearned.parseMeta(older)).toEqual(skill)
    expect(HybridLearned.parseMeta({ id: "x" })).toBeUndefined()
  })

  test("adds review lessons once each and renders them", () => {
    const skill = HybridLearned.build(turn())!
    const learned = HybridLearned.learn(HybridLearned.learn(skill, ["Run py --version after winget."]), [
      "Run py --version after winget.",
      "Use py, not python, on a fresh install.",
    ])
    expect(learned.lessons).toEqual(["Run py --version after winget.", "Use py, not python, on a fresh install."])
    expect(HybridLearned.markdown(learned)).toContain("## Lessons\n- Run py --version after winget.")
    expect(HybridLearned.learn(skill, [])).toBe(skill)
  })

  test("user ratings retire a refuted new skill, trust a confirmed one, and keep notes", () => {
    const skill = HybridLearned.build(turn())!
    const refuted = HybridLearned.feedback(skill, "bad", "It installed 3.12, not 3.13", 2_000)
    expect(refuted).toMatchObject({ status: "retired", feedback: { good: 0, partial: 0, bad: 1 } })
    expect(refuted.pitfalls.at(-1)).toBe("User: It installed 3.12, not 3.13")

    const trusted = [1, 2].reduce((meta, now) => HybridLearned.feedback(meta, "good", undefined, now), skill)
    expect(trusted).toMatchObject({ status: "trusted", verified_at: 2, feedback: { good: 2, bad: 0 } })
    expect(HybridLearned.markdown(trusted)).toContain("User ratings: 2 good, 0 partial, 0 bad.")

    const used = HybridLearned.record(skill, "win", 1)
    expect(HybridLearned.feedback(used, "bad", undefined, 2).status).toBe("candidate")
    expect(HybridLearned.feedback(used, "partial", "slow", 2)).toMatchObject({
      status: "candidate",
      pitfalls: [...used.pitfalls, "User: slow"],
    })
    expect(HybridLearned.feedback(refuted, "good", "works now", 3)).toMatchObject({ status: "retired" })
    expect(
      HybridLearned.feedback(HybridLearned.feedback(refuted, "good", undefined, 3), "good", "works now", 4),
    ).toMatchObject({ status: "candidate", lessons: ["User: works now"] })
  })
})

describe("HybridTrace", () => {
  test("resolves the first set level", () => {
    expect(HybridTrace.resolve(undefined, "full", "basic")).toBe("full")
    expect(HybridTrace.resolve("nonsense", undefined, "basic")).toBe("basic")
    expect(HybridTrace.resolve(undefined, undefined)).toBe("off")
  })

  test("basic keeps redacted previews, full keeps the redacted text", () => {
    const redacted = `token=[redacted] ${"x".repeat(300)}`
    expect(HybridTrace.shape("basic", { text: `token=abc ${"x".repeat(300)}`, n: 1 }, "/home/me")).toEqual({
      text: `${redacted.slice(0, 200)}… [${redacted.length} chars]`,
      n: 1,
    })
    expect(HybridTrace.shape("full", { list: ["/home/me/a"] }, "/home/me")).toEqual({ list: ["~/a"] })
  })

  it.live("appends events in order to one JSON-lines file per session, and writes nothing when off", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsUtil = yield* FSUtil.Service
      const trace = HybridTrace.make({ fs: fsUtil, directory: path.join(tmp.path, "traces"), home: "/home/me" })
      yield* trace.record("off", { sessionID: "ses_off", actor: "plugin", type: "ignored", data: {} })
      yield* trace.record("basic", {
        sessionID: "ses_1",
        turnID: "msg_1",
        actor: "local",
        type: "expert.asked",
        data: { question: "How?" },
      })
      yield* trace.record("full", {
        sessionID: "ses_1",
        actor: "expert",
        type: "expert.answered",
        durationMs: 12,
        data: { plan: plan },
      })

      const files = yield* Effect.promise(() => fs.readdir(path.join(tmp.path, "traces")))
      expect(files).toEqual(["ses_1.jsonl"])
      const lines = (yield* Effect.promise(() => fs.readFile(path.join(tmp.path, "traces", "ses_1.jsonl"), "utf8")))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      expect(lines.map((line) => [line.seq, line.type, line.actor])).toEqual([
        [1, "expert.asked", "local"],
        [2, "expert.answered", "expert"],
      ])
      expect(lines[0]).toMatchObject({
        v: 1,
        level: "basic",
        session_id: "ses_1",
        turn_id: "msg_1",
        data: { question: "How?" },
      })
      expect(lines[1]).toMatchObject({ duration_ms: 12, data: { plan: { summary: plan.summary } } })
    }),
  )

  it.live("prunes trace files older than the retention", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const fsUtil = yield* FSUtil.Service
      const directory = path.join(tmp.path, "traces")
      const trace = HybridTrace.make({ fs: fsUtil, directory, home: "/home/me" })
      yield* trace.record("basic", { sessionID: "old", actor: "plugin", type: "x", data: {} })
      yield* trace.record("basic", { sessionID: "new", actor: "plugin", type: "x", data: {} })
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
      yield* Effect.promise(() => fs.utimes(path.join(directory, "old.jsonl"), old, old))
      yield* trace.prune(30, Date.now())
      expect(yield* Effect.promise(() => fs.readdir(directory))).toEqual(["new.jsonl"])
    }),
  )
})

describe("HybridPlugin.programFailure", () => {
  test("flags a Code Mode program that failed to parse or threw", () => {
    const output = { output: "SyntaxError: Unexpected token", toolCalls: [], files: [], error: true }
    expect(HybridPlugin.programFailure("execute", output)).toBe("error")
  })

  test("flags a program that called no tool and returned nothing, such as a function that was never called", () => {
    expect(HybridPlugin.programFailure("execute", { output: "null", toolCalls: [], files: [] })).toBe("empty")
    expect(HybridPlugin.programFailure("execute", { output: "", toolCalls: [], files: [] })).toBe("empty")
  })

  test("accepts a program that called a tool, or that returned a value", () => {
    const call = { tool: "shell", status: "completed" as const }
    expect(HybridPlugin.programFailure("execute", { output: "null", toolCalls: [call], files: [] })).toBeUndefined()
    expect(
      HybridPlugin.programFailure("execute", { output: '{"exitCode":0}', toolCalls: [], files: [] }),
    ).toBeUndefined()
  })

  test("ignores other tools and outputs that are not a program result", () => {
    expect(HybridPlugin.programFailure("shell", { output: "null", toolCalls: [], error: true })).toBeUndefined()
    expect(HybridPlugin.programFailure("execute", undefined)).toBeUndefined()
    expect(HybridPlugin.programFailure("execute", "null")).toBeUndefined()
  })
})

describe("HybridTranscript", () => {
  const message = (value: object) => value as unknown as SessionMessage.Info
  const user = (text: string) => message({ type: "user", text })
  const assistant = (...content: object[]) => message({ type: "assistant", content })
  const shell = (command: string, state: object) => ({
    type: "tool",
    name: "shell",
    state: { input: { command }, ...state },
  })
  const done = (text: string) => ({ status: "completed", content: [{ type: "text", text }] })

  test("renders the user, the model's answer and what it ran, oldest first, and skips the rest", () => {
    const text = HybridTranscript.render([
      user("kitne java version hai"),
      assistant(
        { type: "reasoning", text: "thinking" },
        shell("java -version", done('java version "1.8.0_481"')),
        shell("test -e x", { status: "error", error: { message: "not recognized" } }),
        shell("sleep 9", { status: "running" }),
        { type: "text", text: "Ek hi version hai." },
      ),
      message({ type: "synthetic", text: "Before you stop, check your work" }),
      message({ type: "idle" }),
      user("nahi, 5 hai"),
    ])
    expect(text.split("\n")).toEqual([
      "USER: kitne java version hai",
      "TOOL shell: java -version",
      'RESULT: java version "1.8.0_481"',
      "TOOL shell: test -e x",
      "RESULT: (error) not recognized",
      "TOOL shell: sleep 9",
      "RESULT: (not finished)",
      "ASSISTANT: Ek hi version hai.",
      "USER: nahi, 5 hai",
    ])
  })

  test("keeps the end of a long output and the start of a long message", () => {
    const text = HybridTranscript.render([
      user(`start ${"x".repeat(900)}`),
      assistant(shell("run", done(`${"y".repeat(900)} the error is here`))),
    ])
    const [first, , result] = text.split("\n")
    expect(first.startsWith("USER: start ")).toBe(true)
    expect(first.endsWith("…")).toBe(true)
    expect(result.startsWith("RESULT: …")).toBe(true)
    expect(result.endsWith("the error is here")).toBe(true)
  })

  test("drops the oldest lines when the chat is too long", () => {
    const messages = Array.from({ length: 30 }, (_, index) => user(`message number ${index}`))
    const text = HybridTranscript.render(messages, { ...HybridTranscript.SHORT, total: 200 })
    expect(text.split("\n")[0]).toMatch(/^\[\d+ earlier lines omitted\]$/)
    expect(text).toContain("message number 29")
    expect(text).not.toContain("message number 0\n")
    expect(text.length).toBeLessThan(260)
    expect(HybridTranscript.render([])).toBe("")
  })

  describe("emptyReply", () => {
    test("sees a reply with no text and no tool call, as the provider leaves after a call to a tool that does not exist", () => {
      expect(HybridTranscript.emptyReply([user("java kitne hai"), assistant({ type: "text", text: "" })])).toBe(true)
      expect(
        HybridTranscript.emptyReply([
          user("java kitne hai"),
          assistant({ type: "reasoning", text: "hmm" }, { type: "text", text: "  " }),
        ]),
      ).toBe(true)
    })

    test("is not empty when there is text or a tool call, or no reply yet", () => {
      expect(HybridTranscript.emptyReply([user("x"), assistant({ type: "text", text: "Ek hi hai." })])).toBe(false)
      expect(HybridTranscript.emptyReply([user("x"), assistant(shell("java -version", done("1.8")))])).toBe(false)
      expect(HybridTranscript.emptyReply([user("x")])).toBe(false)
      expect(HybridTranscript.emptyReply([])).toBe(false)
    })

    test("judges only the reply to the last user message", () => {
      expect(
        HybridTranscript.emptyReply([
          user("a"),
          assistant({ type: "text", text: "" }),
          user("b"),
          assistant({ type: "text", text: "ok" }),
        ]),
      ).toBe(false)
      expect(
        HybridTranscript.emptyReply([
          user("a"),
          assistant({ type: "text", text: "ok" }),
          user("b"),
          assistant({ type: "text", text: "" }),
        ]),
      ).toBe(true)
    })
  })

  describe("followUp", () => {
    const answer = (text: string) => assistant({ type: "text", text })
    const chat = [
      user("panjabi samosa kaise banate hai"),
      answer("Maida lo aur aloo bharo."),
      user("khuchoo gabdu kaise banta hai"),
      answer("Sooji aur ghee lo."),
    ]

    test("sees the same question asked again, also with other words around it, and what was answered before", () => {
      expect(HybridTranscript.followUp(chat, "khuchoo gabdu kaise banta hai batao")).toEqual({
        kind: "repeat",
        asked: "khuchoo gabdu kaise banta hai",
        answered: "Sooji aur ghee lo.",
      })
      expect(HybridTranscript.followUp(chat, "panjabi samosa kaise banate hai")?.kind).toBe("repeat")
    })

    test("sees a message that says the answer is wrong, in Hinglish or English", () => {
      expect(HybridTranscript.followUp(chat, "nahi ye galat hai, 5 version hai")?.kind).toBe("dispute")
      expect(HybridTranscript.followUp(chat, "that is wrong, try again")?.kind).toBe("dispute")
    })

    test("treats a new question as a new question, and a first message as nothing to follow", () => {
      expect(HybridTranscript.followUp(chat, "python ka version check karo")).toBeUndefined()
      expect(HybridTranscript.followUp([], "nahi galat hai")).toBeUndefined()
    })

    test("works when the new message is already stored, and when it is exactly the earlier one", () => {
      const stored = [...chat, user("khuchoo gabdu kaise banta hai")]
      expect(HybridTranscript.followUp(stored, "khuchoo gabdu kaise banta hai")?.kind).toBe("repeat")
      // Nothing earlier than the stored message, so it is not a repeat of itself.
      expect(HybridTranscript.followUp([user("hello there friend")], "hello there friend")).toBeUndefined()
    })

    test("says so when the model answered with commands only", () => {
      const ran = [user("java kitne hai"), assistant(shell("java -version", done("1.8")))]
      expect(HybridTranscript.followUp(ran, "java kitne hai")?.answered).toBe("(it ran commands and gave no text)")
    })
  })

  test("goes into the expert's prompt and the review prompt, escaped, and only when there is a chat", () => {
    const conversation = "USER: install <java>\nASSISTANT: done"
    const ask = HybridExpert.prompt({ environment: env, question: "q", conversation })
    expect(ask).toContain("<conversation>\nUSER: install &lt;java&gt;\nASSISTANT: done\n</conversation>")
    const review = HybridExpert.reviewPrompt({ environment: env, task: "t", plans: [], executed: [], conversation })
    expect(review).toContain("<conversation>\nUSER: install &lt;java&gt;")
    expect(HybridExpert.prompt({ environment: env, question: "q" })).not.toContain("<conversation>\n")
    expect(HybridExpert.reviewPrompt({ environment: env, task: "t", plans: [], executed: [] })).not.toContain(
      "<conversation>\n",
    )
    expect(ask).not.toContain("${")
    expect(review).not.toContain("${")
  })
})

describe("HybridExpert follow-up", () => {
  const steps = [{ actor: "local", summary: "java -version", ok: true, output: 'java version "1.8.0_481"' }]

  test("sends the expert what was tried before and what the user says now, escaped", () => {
    const prompt = HybridExpert.prompt({
      environment: env,
      question: "How many Java versions are installed?",
      earlier: { prompt: "kitne java version hai", request: "nahi, 5 hai <check>", steps },
    })
    expect(prompt).toContain('<previous_attempt request="kitne java version hai">\n1. [ok] (local) java -version')
    expect(prompt).toContain("<user_request>\nnahi, 5 hai &lt;check&gt;\n</user_request>")
    expect(prompt).toContain("do not repeat it. Give a different, more thorough method")
    expect(HybridExpert.prompt({ environment: env, question: "x" })).not.toContain("<previous_attempt request")
  })
})

describe("HybridPlugin.followUpReminder", () => {
  test("names what was run and says not to repeat it or restate the answer", () => {
    const text = HybridPlugin.followUpReminder({
      prompt: "kitne java version hai system me",
      steps: [
        { tool: "shell", summary: "java -version" },
        { tool: "read", summary: "read x" },
      ],
    })
    expect(text).toContain('follows your earlier work on "kitne java version hai system me"')
    expect(text).toContain("You ran: `java -version`.")
    expect(text).not.toContain("read x")
    expect(text).toContain("do not repeat it and do not just restate your answer")
    expect(text).toContain("ask_expert")
  })

  test("keeps only the last five shell commands", () => {
    const steps = Array.from({ length: 8 }, (_, index) => ({ tool: "shell", summary: `cmd${index}` }))
    const text = HybridPlugin.followUpReminder({ prompt: "x", steps })
    expect(text).toContain("`cmd3`")
    expect(text).toContain("`cmd7`")
    expect(text).not.toContain("`cmd2`")
  })
})

describe("expert review direction", () => {
  test("reads feasibility, direction and alternatives, and keeps at most four alternatives", () => {
    const review = HybridExpert.parseReview(
      JSON.stringify({
        verdict: "failed",
        reason: "Nothing was set.",
        feasibility: "possible",
        direction: "Set JAVA_HOME at machine level as an admin step.",
        alternatives: ["a", "b", "c", "d", "e", " "],
        lessons: [],
      }),
    )
    expect(review?.feasibility).toBe("possible")
    expect(review?.direction).toContain("admin step")
    expect(review?.alternatives).toEqual(["a", "b", "c", "d"])
  })

  test("a review without the new fields still parses", () => {
    const review = HybridExpert.parseReview('{"verdict":"success","reason":"ok"}')
    expect(review?.alternatives).toEqual([])
    expect(review?.feasibility).toBeUndefined()
  })

  test("the review prompt asks for feasibility, direction and alternatives", () => {
    const text = HybridExpert.reviewPrompt({
      environment: { os: "win32", arch: "x64", shell: "powershell", cwd: "C:/x" },
      task: "set java 17",
      plans: [],
      executed: [],
    })
    expect(text).toContain('"feasibility"')
    expect(text).toContain('"alternatives"')
    expect(text).toContain("not_possible")
  })

  test("tells the model to explain, with the other ways, and not to retry", () => {
    const text = HybridPlugin.infeasibleRequest({ reason: "No such product.", alternatives: ["Use product B"] })
    expect(text).toContain("cannot be reached")
    expect(text).toContain("- Use product B")
    expect(text).toContain("Do not try more commands")
  })

  test("a continue message carries the direction and the other ways", () => {
    const text = HybridPlugin.continueRequest({
      verdict: "failed",
      reason: "r",
      lessons: [],
      direction: "Do the machine-level step.",
      alternatives: ["Use JAVA_HOME per project"],
    })
    expect(text).toContain("Next: Do the machine-level step.")
    expect(text).toContain("- Use JAVA_HOME per project")
  })
})

describe("HybridPlugin.expertContinue", () => {
  test("hands the model the expert's answer the plugin asked for, and says when to stop", () => {
    const text = HybridPlugin.expertContinue(
      { verdict: "failed", reason: "Java 8 is still the default." },
      "Expert plan pln_1: do it",
    )
    expect(text).toContain("is not done: Java 8 is still the default.")
    expect(text).toContain("Expert plan pln_1: do it")
    expect(text).toContain("carry this out now")
    expect(text).toContain("cannot be done")
  })

  test("an impossible plan tells the model to stop and explain", () => {
    const text = HybridExpert.format("pln_2", {
      summary: "Not possible",
      diagnosis: "This OS has no such feature.",
      assumptions: [],
      steps: [],
      needs_user: [],
      impossible: true,
    })
    expect(text).toContain("cannot be done here")
    expect(text).toContain("This OS has no such feature.")
  })
})

describe("HybridPlugin.continueRequest", () => {
  test("tells the model what the expert found missing, what to do, and to finish with the expert's help", () => {
    const text = HybridPlugin.continueRequest({
      verdict: "failed",
      reason: "Nothing was set: JAVA_HOME and PATH still point to Java 8.",
      lessons: [
        "Set JAVA_HOME with setx JAVA_HOME 'C:/Program Files/Microsoft/jdk-17'",
        "Read it back with $env:JAVA_HOME",
        "c",
        "d",
      ],
    })
    expect(text).toContain("says it is not done: Nothing was set: JAVA_HOME and PATH still point to Java 8.")
    expect(text).toContain("What to do:\n- Set JAVA_HOME with setx")
    expect(text).toContain("- c")
    expect(text).not.toContain("- d")
    expect(text).toContain("call ask_expert for the exact commands")
    expect(text).toContain("answer it now in the chat")
  })

  test("says it differently for a partly done request, and leaves out the lessons when there are none", () => {
    const text = HybridPlugin.continueRequest({ verdict: "partial", reason: "Not verified.", lessons: [] })
    expect(text).toContain("is only partly done or not verified: Not verified.")
    expect(text).not.toContain("What to do:")
  })
})

describe("HybridPlugin.emptyReplyRequest", () => {
  test("says the reply was empty, that a skill name is not a tool, and repeats the request", () => {
    const text = HybridPlugin.emptyReplyRequest('java k kitne "version" system me hai')
    expect(text).toContain("Your last reply was empty")
    expect(text).toContain("A skill name is not a tool")
    expect(text).toContain("shell to run a command, ask_expert to ask the expert")
    expect(text).toContain(`"java k kitne 'version' system me hai"`)
  })
})

describe("HybridPlugin.unhappyReminder", () => {
  const followUp = { kind: "repeat", asked: 'kitne "java" hai', answered: "Ek hi hai." } as const

  test("says the user is not satisfied, recaps the exchange and sends the model to the expert", () => {
    const text = HybridPlugin.unhappyReminder(followUp, "kitne java hai system me")
    expect(text).toContain("asking much the same thing again, so they were not satisfied")
    expect(text).toContain(`You were asked "kitne 'java' hai" and answered "Ek hi hai."`)
    expect(text).toContain('Now the user says "kitne java hai system me"')
    expect(text).toContain("do not defend, repeat or restate that answer")
    expect(text).toContain("Call ask_expert now")
  })

  test("says it differently when the user called the answer wrong", () => {
    const text = HybridPlugin.unhappyReminder({ ...followUp, kind: "dispute" }, "nahi 5 hai")
    expect(text).toContain("says your last answer is wrong")
  })
})

describe("HybridPlugin.selfCheckRequest", () => {
  test("asks the model to check each thing the user asked and to finish what is missing", () => {
    const text = HybridPlugin.selfCheckRequest('check karo system me jdk 25 hai kya ni hai to "install" karo')
    expect(text).toContain("jdk 25 hai kya ni hai to 'install' karo")
    expect(text).toContain("If any part is not done yet, or you only checked or planned it, do it now")
    expect(text).toContain("ask_expert")
    expect(text).toContain("reply with one short line")
  })

  test("keeps a long request short and on one line", () => {
    const text = HybridPlugin.selfCheckRequest(`first line\n${"word ".repeat(200)}`)
    expect(text.split("\n")).toHaveLength(4)
    expect(text.split("\n")[0]).toContain("…")
    expect(text.split("\n")[0].length).toBeLessThan(420)
  })
})

describe("HybridPlugin.withoutSkillList", () => {
  test("removes the skill list and keeps the rest of the system text", () => {
    const text = [
      "# Your Model",
      "- Name: GPT OSS 20B",
      "Skills provide specialized instructions and workflows for specific tasks.",
      "Use the skill tool to load a skill when a task matches its description.",
      "<available_skills>",
      "  <skill><id>docs</id></skill>",
      "</available_skills>",
      "",
      "Today's date: Wed Dec 09 2026",
    ].join("\n")
    expect(HybridPlugin.withoutSkillList(text)).toBe(
      ["# Your Model", "- Name: GPT OSS 20B", "", "Today's date: Wed Dec 09 2026"].join("\n"),
    )
  })

  test("removes the line for no skills and leaves text without a list alone", () => {
    const text = ["a", "Skills provide specialized instructions.", "No skills are currently available.", "b"].join("\n")
    expect(HybridPlugin.withoutSkillList(text)).toBe("a\nb")
    expect(HybridPlugin.withoutSkillList("nothing to remove")).toBe("nothing to remove")
  })
})

describe("HybridPlugin.trimHistory", () => {
  const message = (role: string, text: string, source?: string) => ({ role, text, ...(source ? { metadata: { source } } : {}) })
  const anchor = (item: { role: string; metadata?: { source?: string } }) => item.role === "user" && item.metadata?.source !== "hybrid"
  const big = "x".repeat(400)
  const chat = [
    message("user", "task"),
    message("assistant", big),
    message("tool", big),
    message("assistant", big),
    message("tool", big),
    message("user", "continue", "hybrid"),
    message("assistant", "newest"),
  ]

  test("keeps everything that fits", () => {
    expect(HybridPlugin.trimHistory(chat, { fixed: 0, budget: 10_000, anchor })).toEqual(chat)
  })

  test("drops the oldest messages, keeps the user's task and the newest messages", () => {
    const kept = HybridPlugin.trimHistory(chat, { fixed: 0, budget: 150, anchor })
    expect(kept[0]).toEqual(chat[0])
    expect(kept.at(-1)).toEqual(chat.at(-1))
    expect(kept.length).toBeLessThan(chat.length)
  })

  test("never starts the kept steps at a tool result without the call that made it", () => {
    for (const budget of [100, 200, 330, 450, 600]) {
      const kept = HybridPlugin.trimHistory(chat, { fixed: 0, budget, anchor })
      const rest = kept.slice(kept[0] === chat[0] ? 1 : 0)
      expect(rest[0]?.role).not.toBe("tool")
    }
  })

  test("keeps the call with its result when only the result would fit", () => {
    const calls = [message("user", "task"), message("assistant", big), message("tool", "ok")]
    const kept = HybridPlugin.trimHistory(calls, { fixed: 0, budget: 20, anchor })
    expect(kept.map((item) => item.role)).toEqual(["user", "assistant", "tool"])
  })

  test("keeps the newest message even when it alone is over the budget", () => {
    expect(HybridPlugin.trimHistory(chat, { fixed: 100_000, budget: 10, anchor }).at(-1)).toEqual(chat.at(-1))
  })
})

describe("HybridPlugin.localTools", () => {
  const all = ["shell", "read", "automation_create", "opencode_artifact_create", "experimental_image_generate", "subagent", "ask_expert", "run_as_admin", "execute"]

  test("hides every tool the smaller model does not need", () => {
    expect(HybridPlugin.localTools(all, HybridPlugin.LOCAL_TOOLS, false)).toEqual(["shell", "read", "ask_expert", "run_as_admin", "execute"])
  })

  test("keeps the subagent tool only when a delegate agent is set", () => {
    expect(HybridPlugin.localTools(all, HybridPlugin.LOCAL_TOOLS, true)).toContain("subagent")
    expect(HybridPlugin.localTools(all, HybridPlugin.LOCAL_TOOLS, false)).not.toContain("subagent")
  })

  test("a wildcard keeps every tool", () => {
    expect(HybridPlugin.localTools(all, ["*"], false)).toEqual(all)
  })
})

describe("HybridPlugin.readSettings", () => {
  const document = (hybrid: ConfigExperimental.Info["hybrid"]) =>
    new Document({ type: "document", info: new Info({ experimental: new ConfigExperimental.Info({ hybrid }) }) })

  test("uses defaults when nothing is configured", () => {
    expect(HybridPlugin.readSettings([], "/data")).toEqual({
      perTurn: Number.POSITIVE_INFINITY,
      perSession: Number.POSITIVE_INFINITY,
      reuseSkills: true,
      localTools: HybridPlugin.LOCAL_TOOLS,
      escalateAfter: 2,
      learn: true,
      skillsDirectory: path.join("/data", "hybrid", "skills"),
      review: "always",
      humanFeedback: "manual",
      retentionDays: 30,
    })
  })

  test("max_prompt_tokens is off unless configured", () => {
    expect(HybridPlugin.readSettings([], "/data").maxPromptTokens).toBeUndefined()
    expect(HybridPlugin.readSettings([document({ max_prompt_tokens: 7000 })], "/data").maxPromptTokens).toBe(7000)
  })

  test("local_tools replaces the default tools of the smaller model", () => {
    expect(HybridPlugin.readSettings([document({ local_tools: ["shell"] })], "/data").localTools).toEqual(["shell"])
  })

  test("reuse_skills false turns off existing skills", () => {
    expect(HybridPlugin.readSettings([document({ reuse_skills: false })], "/data").reuseSkills).toBe(false)
  })

  test("reads each field from the last document that sets it", () => {
    const settings = HybridPlugin.readSettings(
      [
        document({
          expert: Schema.decodeUnknownSync(ConfigModel.Selection)("anthropic/claude"),
          max_consults_per_turn: 5,
        }),
        document({ trace: "full", learn: false, review: "consulted" }),
        document({ human_feedback: "learned" }),
      ],
      "/data",
    )
    expect(settings).toMatchObject({
      expert: { providerID: "anthropic", model: "claude" },
      perTurn: 5,
      trace: "full",
      learn: false,
      review: "consulted",
      humanFeedback: "learned",
    })
  })
})

describe("HybridExpert.progress", () => {
  const plan = Schema.decodeUnknownSync(HybridExpert.Plan)({
    summary: "make a venv",
    steps: [
      { id: "s1", goal: "create it", command: "python -m venv .venv", verify: "test -f ./.venv/Scripts/python.exe" },
      { id: "s2", goal: "check it", command: "./.venv/Scripts/python.exe --version" },
    ],
  })
  const shell = (summary: string, ok = true) => ({ tool: "shell", summary, ok })
  const status = (executed: ReadonlyArray<ReturnType<typeof shell>>) =>
    HybridExpert.progress(plan, executed).map((item) => item.status)

  test("nothing ran, every step is pending", () => {
    expect(status([])).toEqual(["pending", "pending"])
  })

  test("a command without its verify is not done", () => {
    expect(status([shell("python -m venv .venv")])).toEqual(["unverified", "pending"])
  })

  test("a verify that passed after the command makes the step done", () => {
    expect(status([shell("python -m venv .venv"), shell("test -f ./.venv/Scripts/python.exe")])).toEqual([
      "done",
      "pending",
    ])
  })

  test("a verify that ran before the command does not count", () => {
    expect(status([shell("test -f ./.venv/Scripts/python.exe"), shell("python -m venv .venv")])).toEqual([
      "unverified",
      "pending",
    ])
  })

  test("a failed command or failed verify is failed", () => {
    expect(status([shell("python -m venv .venv", false)])[0]).toBe("failed")
    expect(status([shell("python -m venv .venv"), shell("test -f ./.venv/Scripts/python.exe", false)])[0]).toBe(
      "failed",
    )
  })

  test("a step without a verify is done once its command ran", () => {
    expect(status([shell("./.venv/Scripts/python.exe --version")])[1]).toBe("done")
  })

  test("only shell commands count", () => {
    expect(status([{ tool: "read", summary: "python -m venv .venv", ok: true }])).toEqual(["pending", "pending"])
  })

  test("the board lists each step with its status", () => {
    expect(HybridExpert.boardText(HybridExpert.progress(plan, [shell("python -m venv .venv")]))).toBe(
      "1. [unverified] s1: create it\n2. [pending] s2: check it",
    )
  })

  test("the review prompt carries the board", () => {
    const text = HybridExpert.reviewPrompt({
      environment: { os: "win32", arch: "x64", shell: "powershell", cwd: "C:/x" },
      task: "make a venv",
      plans: [["p1", plan]],
      executed: [{ actor: "local", tool: "shell", summary: "python -m venv .venv", ok: true, output: "" }],
    })
    expect(text).toContain("<board>")
    expect(text).toContain("1. [unverified] s1: create it")
  })
})

describe("HybridExpert research", () => {
  test("a plan with no steps and facts to look up tells the model to search and ask again", () => {
    const plan = Schema.decodeUnknownSync(HybridExpert.Plan)({
      summary: "need the version",
      steps: [],
      research: ["latest LTS Java and its winget id"],
    })
    const text = HybridExpert.format("p9", plan)
    expect(text).toContain("latest LTS Java and its winget id")
    expect(text).toContain('call ask_expert again with plan_id "p9"')
  })

  test("research is optional in the expert JSON", () => {
    expect(HybridExpert.parse('{"summary":"x","steps":[]}')?.research).toBeUndefined()
  })

  test("the prompts ask for subtasks, a verify per step and research", () => {
    const text = HybridExpert.prompt({
      environment: { os: "win32", arch: "x64", shell: "powershell", cwd: "C:/x" },
      question: "q",
    })
    expect(text).toContain("split it into small subtasks")
    expect(text).toContain("research")
  })
})

describe("HybridPlugin.planRequest", () => {
  const plan = Schema.decodeUnknownSync(HybridExpert.Plan)({
    summary: "x",
    steps: [{ id: "s1", goal: "install", command: "winget install X", verify: "x --version" }],
  })
  const request = (executed: ReadonlyArray<{ tool: string; summary: string; ok: boolean }>) =>
    HybridPlugin.planRequest("p1", HybridExpert.progress(plan, executed))

  test("names the first open step and its command", () => {
    const text = request([])
    expect(text).toContain("[pending] s1")
    expect(text).toContain("call the shell tool with the command: winget install X and then call the shell tool with the command: x --version")
  })

  test("an unverified step asks for its verify only", () => {
    expect(request([{ tool: "shell", summary: "winget install X", ok: true }])).toContain("call the shell tool with the command: x --version")
  })

  test("a failed step goes back to the expert", () => {
    expect(request([{ tool: "shell", summary: "winget install X", ok: false }])).toContain(
      'call ask_expert with plan_id "p1"',
    )
  })

  test("nothing is asked once every step is done", () => {
    expect(
      request([
        { tool: "shell", summary: "winget install X", ok: true },
        { tool: "shell", summary: "x --version", ok: true },
      ]),
    ).toBe("")
  })
})

describe("HybridPlugin.opensWindow", () => {
  test("a command that opens a browser, the Store or Settings is caught", () => {
    for (const command of [
      "Start-Process 'ms-windows-store://downloadsandupdates'",
      "Start-Process 'https://www.microsoft.com/notepad'",
      "start https://example.com",
      "explorer.exe https://example.com",
      "Start-Process chrome",
      "Start-Process -FilePath msedge -ArgumentList 'https://example.com'",
      "Start-Process ms-settings:windowsupdate",
      "xdg-open https://example.com",
      "open https://example.com",
      "cmd /c start https://example.com",
      "Get-AppxPackage Microsoft.WindowsNotepad; Start-Process 'ms-windows-store://downloadsandupdates'",
    ])
      expect(HybridPlugin.opensWindow(command)).toBe(true)
  })

  test("commands that do the work from the command line are left alone", () => {
    for (const command of [
      "winget upgrade --id Microsoft.WindowsNotepad --silent",
      "winget install Google.Chrome --silent",
      "Invoke-WebRequest https://example.com/file.zip -OutFile ./file.zip",
      "curl -L https://example.com/file.tar.gz -o file.tar.gz",
      "Get-AppxPackage -Name Microsoft.WindowsNotepad | Select-Object Name,Version",
      "Start-Process -FilePath ./setup.exe -ArgumentList '/S' -Wait",
      "git clone https://github.com/a/b",
      "sudo apt-get install -y curl",
      "& ./.venv/Scripts/python.exe --version",
    ])
      expect(HybridPlugin.opensWindow(command)).toBe(false)
  })
})

describe("command-line only rule in the prompts", () => {
  test("the local model and the expert are told to work from the command line", () => {
    const local = HybridExpert.render(LOCAL_TEXT, { delegate: "" })
    expect(local).toContain("Do everything from the command line")
    expect(local).toContain("Never open a browser")
    const expert = HybridExpert.prompt({ environment: env, question: "q" })
    expect(expert).toContain("Plan only command-line work")
    expect(expert).toContain("Never plan a step that opens a browser")
  })
})

describe("HybridPlugin.driveMark", () => {
  const step = { tool: "shell", summary: "x --version", ok: true }

  test("is the same while the model runs nothing and asks nobody, so it is not sent to the plan again", () => {
    expect(HybridPlugin.driveMark({ executed: [step], consults: 2 })).toBe(
      HybridPlugin.driveMark({ executed: [step], consults: 2 }),
    )
  })

  test("changes when a step ran or the expert was asked", () => {
    const before = HybridPlugin.driveMark({ executed: [step], consults: 2 })
    expect(HybridPlugin.driveMark({ executed: [step, step], consults: 2 })).not.toBe(before)
    expect(HybridPlugin.driveMark({ executed: [step], consults: 3 })).not.toBe(before)
  })
})

describe("HybridTranscript.unanswered", () => {
  const user = (text: string): SessionMessage.Info => ({ type: "user", text }) as unknown as SessionMessage.Info
  const assistant = (...content: unknown[]): SessionMessage.Info =>
    ({ type: "assistant", content }) as unknown as SessionMessage.Info

  test("a last reply with only tool calls or blank text has no answer", () => {
    expect(HybridTranscript.unanswered([user("x"), assistant({ type: "tool", name: "read" })])).toBe(true)
    expect(HybridTranscript.unanswered([user("x"), assistant({ type: "text", text: "  " })])).toBe(true)
  })

  test("a last reply with text is an answer", () => {
    expect(
      HybridTranscript.unanswered([
        user("x"),
        assistant({ type: "tool", name: "read" }, { type: "text", text: "Kafka 3.9" }),
      ]),
    ).toBe(false)
  })

  test("nothing to judge without a reply", () => {
    expect(HybridTranscript.unanswered([user("x")])).toBe(false)
    expect(HybridTranscript.unanswered([])).toBe(false)
  })
})

describe("HybridPlugin.answerRequest", () => {
  test("asks for a chat answer from the real output, without files or skills", () => {
    const text = HybridPlugin.answerRequest("kaun sa kafka version accha hai")
    expect(text).toContain("kaun sa kafka version accha hai")
    expect(text).toContain("Do not call more tools")
    expect(text).toContain("Do not write or edit any file")
  })

  test("the continue and self-check messages keep a plain question out of files and skills", () => {
    expect(HybridPlugin.continueRequest({ verdict: "partial", reason: "r", lessons: [] })).toContain(
      "Do not write or edit any file",
    )
    expect(HybridPlugin.selfCheckRequest("q")).toContain("Do not write or edit any file")
  })
})

describe("HybridPlugin.pathWrite", () => {
  test("catches the ways a saved PATH is rewritten", () => {
    for (const command of [
      "[Environment]::SetEnvironmentVariable('Path',$cleanedPath,'User')",
      "[System.Environment]::SetEnvironmentVariable(\"PATH\", $x, 'Machine')",
      "setx PATH C:/x",
      "setx /M Path C:/x",
      "reg add HKCU\\Environment /v Path /t REG_EXPAND_SZ /d C:/x /f",
      "Set-ItemProperty -Path 'HKCU:/Environment' -Name Path -Value x",
    ])
      expect(HybridPlugin.pathWrite(command)).toBe(true)
  })

  test("leaves reads, session-only changes and other variables alone", () => {
    for (const command of [
      "[Environment]::GetEnvironmentVariable('Path','Machine')",
      "$env:Path = 'C:/x;' + $env:Path",
      "[Environment]::SetEnvironmentVariable('JAVA_HOME','C:/jdk','User')",
      "setx JAVA_HOME C:/jdk",
      "where.exe java",
    ])
      expect(HybridPlugin.pathWrite(command)).toBe(false)
  })
})

describe("admin and PATH rules", () => {
  test("the expert is told to leave PATH changes to the user", () => {
    const text = HybridExpert.prompt({
      environment: { os: "win32", arch: "x64", shell: "powershell", cwd: "C:/x" },
      question: "q",
    })
    expect(text).toContain('"admin": true')
    expect(text).toContain("Saving a PATH")
    expect(text).toContain("machine PATH before the user PATH")
  })

  test("a not-done review does not send the model hunting for workarounds", () => {
    expect(HybridPlugin.continueRequest({ verdict: "partial", reason: "r", lessons: [] })).toContain("run_as_admin")
    expect(HybridPlugin.continueRequest({ verdict: "partial", reason: "r", lessons: [] })).toContain(
      "Never rewrite the saved PATH",
    )
  })
})

describe("HybridAdmin", () => {
  test("the elevated wrapper backs the PATH up, runs the command, and restores a PATH that came out empty", () => {
    const text = HybridAdmin.wrapper("C:/Temp/hybrid-admin-1")
    expect(text).toContain("machine-path-backup.txt")
    expect(text).toContain("user-path-backup.txt")
    expect(text).toContain("command.ps1")
    expect(text).toContain("Length -lt $oldMachine.Length / 2")
    expect(text).toContain("SetEnvironmentVariable('Path',$oldMachine,'Machine')")
    expect(text).toContain("exit.txt")
  })

  test("a directory with a quote or backslash stays one PowerShell string", () => {
    const text = HybridAdmin.wrapper("C:\\Users\\O'Neil\\Temp")
    expect(text).toContain("$dir = 'C:/Users/O''Neil/Temp'")
  })

  test("a plan step that needs admin says to use run_as_admin", () => {
    const plan = Schema.decodeUnknownSync(HybridExpert.Plan)({
      summary: "x",
      steps: [{ id: "s1", goal: "g", command: "c", admin: true }],
    })
    expect(HybridExpert.format("p1", plan)).toContain("run_as_admin")
  })
})

describe("plan board with an unrunnable verify and admin steps", () => {
  const plan = Schema.decodeUnknownSync(HybridExpert.Plan)({
    summary: "set java 17",
    steps: [
      { id: "s1", goal: "look", command: "java -version", verify: "exit 0" },
      {
        id: "s2",
        goal: "set it",
        command: "[Environment]::SetEnvironmentVariable('JAVA_HOME','C:/jdk17','Machine')",
        verify: "[Environment]::GetEnvironmentVariable('JAVA_HOME','Machine')",
      },
    ],
  })

  test("a verify like exit 0 is not waited for", () => {
    expect(
      HybridExpert.progress(plan, [{ tool: "shell", summary: "java -version", ok: true }]).map((item) => item.status),
    ).toEqual(["done", "pending"])
  })

  test("a step that writes a machine-level variable is an admin step even when the plan forgot to say so", () => {
    expect(HybridExpert.needsAdmin(plan.steps[0])).toBe(false)
    expect(HybridExpert.needsAdmin(plan.steps[1])).toBe(true)
    expect(HybridExpert.needsAdmin({ id: "x", goal: "g", command: "echo hi", admin: true })).toBe(true)
    expect(HybridExpert.format("p1", plan)).toContain("run_as_admin")
  })

  test("the next step is one still to run before one that only lacks its check", () => {
    const stuck = Schema.decodeUnknownSync(HybridExpert.Plan)({
      summary: "x",
      steps: [
        { id: "s1", goal: "a", command: "tool-a --run", verify: "tool-a --check" },
        { id: "s2", goal: "b", command: "tool-b --run" },
      ],
    })
    const text = HybridPlugin.planRequest(
      "p1",
      HybridExpert.progress(stuck, [{ tool: "shell", summary: "tool-a --run", ok: true }]),
    )
    expect(text).toContain("Next is [s2]")
  })

  test("an admin step is to be run with run_as_admin", () => {
    const text = HybridPlugin.planRequest(
      "p1",
      HybridExpert.progress(plan, [{ tool: "shell", summary: "java -version", ok: true }]),
    )
    expect(text).toContain("call the run_as_admin tool")
  })

  test("the shell tool may not save a machine-level variable either", () => {
    expect(HybridPlugin.pathWrite("[Environment]::SetEnvironmentVariable('JAVA_HOME','C:/jdk','Machine')")).toBe(true)
    expect(HybridPlugin.pathWrite("setx JAVA_HOME C:/jdk /M")).toBe(true)
    expect(HybridPlugin.pathWrite("[Environment]::SetEnvironmentVariable('JAVA_HOME','C:/jdk','User')")).toBe(false)
  })
})

describe("hierarchical agent system", () => {
  const turn = {
    sessionID: "ses_1",
    turnID: "msg_1",
    prompt: "install python on this machine",
    env: { os: "linux", shell: "bash" },
    summaries: [],
    executed: [],
    delegated: false,
    now: 10,
  }
  const micro = HybridExpert.parseReview(
    JSON.stringify({
      verdict: "success",
      skills: [
        {
          name: "install-package",
          purpose: "Install software.",
          inputs: ["package"],
          outputs: ["installed package"],
          prerequisites: ["network"],
          workflow: ["Run the package manager"],
          validation: ["package --version exits 0"],
          failure_modes: ["no network"],
          recovery: ["retry later"],
          platforms: ["linux", "windows", "macos"],
        },
      ],
    }),
  )!.skills[0]!

  test("the prompts carry the trainer, decision, subtask, micro-skill and output rules", () => {
    const asked = HybridExpert.prompt({ environment: env, question: "q" })
    expect(asked).toContain("trainer")
    expect(asked).toContain("APPROVE")
    expect(asked).toContain("s2.1")
    expect(asked).toContain('"why"')
    expect(asked).not.toContain("${escalation}")
    const reviewed = HybridExpert.reviewPrompt({ environment: env, task: "t", plans: [], executed: [] })
    expect(reviewed).toContain("micro-skills")
    expect(reviewed).toContain("Only you can call a task complete")
    expect(reviewed).toContain('"failure_modes"')
  })

  test("a decision must be one of the four, and why is optional", () => {
    expect(HybridExpert.parse('{"summary":"s","decision":"REJECT","why":"w","steps":[]}')?.decision).toBe("REJECT")
    expect(HybridExpert.parse('{"summary":"s","decision":"MAYBE","steps":[]}')).toBeUndefined()
    expect(HybridExpert.parse('{"summary":"s","steps":[]}')?.why).toBeUndefined()
  })

  test("a plan with dotted subtask ids is tracked step by step", () => {
    const nested = HybridExpert.parse(
      JSON.stringify({
        summary: "s",
        steps: [
          { id: "s1", goal: "check os", command: "uname -a", verify: "uname -a" },
          { id: "s1.1", goal: "check version", command: "lsb_release -a", verify: "lsb_release -a" },
        ],
      }),
    )!
    const board = HybridExpert.progress(nested, [
      { tool: "shell", summary: "uname -a", ok: true },
      { tool: "shell", summary: "uname -a", ok: true },
    ])
    expect(board.map((item) => item.status)).toEqual(["done", "pending"])
  })

  test("the escalation package is left out unless asked for, and lists goal, tools, errors and assumptions", () => {
    expect(HybridExpert.prompt({ environment: env, question: "q" })).not.toContain("<escalation>")
    const text = HybridExpert.prompt({
      environment: env,
      question: "q",
      escalation: {
        goal: "install <python>",
        tools: ["shell", "read"],
        skill: "install-python",
        commands: 3,
        attempts: 2,
        errors: ["apt: permission denied"],
        assumptions: ["sudo exists"],
      },
    })
    expect(text).toContain("goal: install &lt;python&gt;")
    expect(text).toContain("tools used: shell, read")
    expect(text).toContain("skill used: install-python")
    expect(text).toContain("commands executed: 3")
    expect(text).toContain("earlier consults this turn: 2")
    expect(text).toContain("- apt: permission denied")
    expect(text).toContain("- sudo exists")
  })

  test("the escalation package also carries the current task, the command log and the latest log", () => {
    const text = HybridExpert.prompt({
      environment: env,
      question: "q",
      escalation: {
        goal: "install python",
        tools: ["shell"],
        commands: 2,
        attempts: 1,
        errors: [],
        assumptions: [],
        current: "s2 Install: winget install python",
        commandLog: ["ok: winget --version", "FAILED: winget install python"],
        logs: "No package found",
      },
    })
    expect(text).toContain("current task: s2 Install: winget install python")
    expect(text).toContain("- FAILED: winget install python")
    expect(text).toContain("latest log:\nNo package found")
  })

  test("the smaller model's draft plan goes to the expert for review, and is left out otherwise", () => {
    expect(HybridExpert.prompt({ environment: env, question: "q" })).not.toContain("<draft_plan>\n")
    const text = HybridExpert.prompt({ environment: env, question: "q", draft: "1. check os <2. install" })
    expect(text).toContain("<draft_plan>\n1. check os &lt;2. install\n</draft_plan>")
    expect(text).toContain("APPROVE, CORRECT, EXPAND or REJECT")
    expect(text).not.toContain("${draft}")
  })

  test("a step names its tools, and the plan shows them", () => {
    const parsed = HybridExpert.parse(
      '{"summary":"s","steps":[{"id":"s1","goal":"look","command":"uname -a","tools":["shell"],"verify":"uname -a"}]}',
    )!
    expect(parsed.steps[0]?.tools).toEqual(["shell"])
    expect(HybridExpert.format("pln_1", parsed)).toContain("tools: shell")
    expect(HybridExpert.parse('{"summary":"s","steps":[{"id":"s1","goal":"look"}]}')?.steps[0]?.tools).toBeUndefined()
  })

  test("a command that is a step's verify is found, so its result can be logged as a validation", () => {
    const parsed = HybridExpert.parse(JSON.stringify(plan))!
    expect(HybridExpert.verifiedStep(parsed, "py --version")?.id).toBe("s1")
    expect(HybridExpert.verifiedStep(parsed, "winget install -e --id Python.Python.3.13")).toBeUndefined()
  })

  test("the review is told which learned skill was used so it can improve or split it", () => {
    const without = HybridExpert.reviewPrompt({ environment: env, task: "t", plans: [], executed: [] })
    expect(without).not.toContain("<skill_used>\n")
    expect(without).not.toContain("${skill}")
    const text = HybridExpert.reviewPrompt({
      environment: env,
      task: "t",
      plans: [],
      executed: [],
      skill: "# install-python\n1. `winget install python`",
    })
    expect(text).toContain("<skill_used>\n# install-python")
    expect(text).toContain("split it into smaller skills")
  })

  test("a review may return more than six micro-skills, up to twelve", () => {
    const skills = Array.from({ length: 14 }, (_, index) => ({ name: `skill-${index}`, workflow: ["do it"] }))
    const review = HybridExpert.parseReview(JSON.stringify({ verdict: "success", skills }))!
    expect(review.skills).toHaveLength(12)
  })

  test("the local prompt tells the model to send its own plan as draft_plan before anything runs", () => {
    expect(LOCAL_TEXT).toContain("draft_plan")
    expect(LOCAL_TEXT).toContain("approve, correct, expand or reject")
  })

  test("a micro-skill round-trips through its bookkeeping and renders every storage field", () => {
    const made = HybridLearned.fromMicro(micro, turn, ["validate-install"])
    expect(HybridLearned.parseMeta(JSON.parse(JSON.stringify(made)))).toEqual(made)
    const text = HybridLearned.markdown(made)
    for (const title of [
      "Purpose: Install software.",
      "Supported platforms: linux, windows, macos",
      "## Inputs",
      "## Outputs",
      "## Prerequisites",
      "## Validation",
      "## Failure modes",
      "## Recovery",
      "## Related skills",
      "## Generated from tasks",
    ])
      expect(text).toContain(title)
    expect(made.related).toEqual(["validate-install"])
    expect(made.status).toBe("candidate")
  })

  test("a skill file from before these fields still loads as a task skill", () => {
    const old = HybridLearned.build({
      ...turn,
      executed: [{ tool: "shell", summary: "python --version", ok: true, output: "Python 3" }],
    })!
    const stripped = Object.fromEntries(
      Object.entries(old).filter(
        ([key]) =>
          !["kind", "purpose", "inputs", "outputs", "prerequisites", "validation", "failure_modes", "recovery", "platforms", "related"].includes(key),
      ),
    )
    const loaded = HybridLearned.parseMeta(stripped)
    expect(loaded?.kind).toBe("task")
    expect(loaded?.platforms).toEqual([])
    expect(HybridLearned.markdown(loaded!)).not.toContain("## Inputs")
  })

  test("merging a micro-skill keeps what was known and adds the new platforms and failure modes", () => {
    const first = HybridLearned.fromMicro(micro, turn, [])
    const second = HybridLearned.fromMicro(
      { ...micro, platforms: ["windows"], failure_modes: ["disk full"], recovery: [] },
      { ...turn, now: 20 },
      ["detect-os"],
    )
    const merged = HybridLearned.merge(first, second)
    expect(merged.version).toBe(2)
    expect(merged.platforms).toEqual(["linux", "windows", "macos"])
    expect(merged.failure_modes).toEqual(["no network", "disk full"])
    expect(merged.recovery).toEqual(["retry later"])
    expect(merged.related).toEqual(["detect-os"])
  })

  test("a micro-skill never lists itself as related and ignores unknown platforms for matching", () => {
    const made = HybridLearned.fromMicro({ ...micro, related: ["install-package"] }, turn, [])
    expect(made.related).toEqual([])
    expect(HybridLearned.match("install package software", { os: "darwin" }, [made])?.best?.skill.id).toBe(made.id)
    expect(HybridLearned.match("install package software", { os: "freebsd" }, [made])?.best).toBeUndefined()
  })

  test("format shows a decision, a lesson and the dotted subtasks for a plan", () => {
    const text = HybridExpert.format("pln_1", {
      summary: "s",
      decision: "EXPAND",
      why: "check permissions first",
      assumptions: [],
      needs_user: [],
      steps: [
        { id: "s1", goal: "check os", command: "uname" },
        { id: "s1.1", goal: "check version", command: "uname -r" },
      ],
    })
    expect(text).toContain("(EXPAND)")
    expect(text).toContain("Lesson: check permissions first")
    expect(text).toContain("[s1.1] check version")
  })

  test("the local model is told to plan first and to keep the internals from the user", () => {
    const local = HybridExpert.render(LOCAL_TEXT, { delegate: "" })
    expect(local).toContain("Plan before you act")
    expect(local).toContain("never your planning")
  })
})

describe("HybridPlugin execute misuse", () => {
  test("a raw PowerShell command or a program with no tools call is misuse", () => {
    expect(HybridPlugin.misusedExecute("Test-Path 'C:/Program Files (x86)/Winamp/winamp.exe'")).toBe(true)
    expect(HybridPlugin.misusedExecute('const r = await tools.shell({ command: "winget list" }); return r')).toBe(false)
  })

  test("child_process, Bun.spawn and process are misuse even beside tools", () => {
    expect(HybridPlugin.misusedExecute('import { exec } from "child_process"; await tools.shell({})')).toBe(true)
    expect(HybridPlugin.misusedExecute("const p = Bun.spawn(['winget']); await tools.shell({})")).toBe(true)
    expect(HybridPlugin.misusedExecute("const d = process.env.LOCALAPPDATA; await tools.shell({})")).toBe(true)
  })

  test("the refusal names the next plan step's command, or asks the expert", () => {
    expect(HybridPlugin.executeBlocked({ id: "s2", command: "winget list" })).toContain('return await tools.shell({ command: "winget list" })')
    expect(HybridPlugin.executeBlocked(undefined)).toContain("ask_expert")
  })

  test("the plan request and the local prompt name the shell tool", () => {
    const plan = Schema.decodeUnknownSync(HybridExpert.Plan)({
      summary: "x",
      steps: [{ id: "s1", goal: "g", command: "echo hi", verify: "echo hi" }],
    })
    const text = HybridPlugin.planRequest("p1", HybridExpert.progress(plan, []))
    expect(text).toContain("call the shell tool with the command: echo hi")
    expect(HybridPlugin.planRequest("p1", HybridExpert.progress(plan, []), 0, false)).toContain(
      'return await tools.shell({ command: "echo hi" })',
    )
    const direct = HybridExpert.render(LOCAL_TEXT, { delegate: "", toolRules: HybridPlugin.toolRules(true) })
    expect(direct).toContain("TOOL RULES")
    expect(direct).toContain("with the `shell` tool")
    const code = HybridExpert.render(LOCAL_TEXT, { delegate: "", toolRules: HybridPlugin.toolRules(false) })
    expect(code).toContain("You have no `shell` tool")
    expect(code).toContain("return await tools.shell({ command:")
  })
})

describe("HybridPlugin stalled turns", () => {
  test("the stalled request gives the user the plan's commands", () => {
    const text = HybridPlugin.stalledRequest(4, [
      { id: "s1", goal: "check", command: "Test-Path x" },
      { id: "s2", goal: "note" },
    ])
    expect(text).toContain("ran no command")
    expect(text).toContain("[s1] check: Test-Path x")
    expect(text).not.toContain("[s2]")
  })

  test("after idle rounds the plan request asks for the tool call only", () => {
    const plan = Schema.decodeUnknownSync(HybridExpert.Plan)({
      summary: "x",
      steps: [{ id: "s1", goal: "g", command: "echo hi", verify: "echo hi" }],
    })
    const board = HybridExpert.progress(plan, [])
    expect(HybridPlugin.planRequest("p1", board)).not.toContain("tool call only")
    expect(HybridPlugin.planRequest("p1", board, 2)).toContain("tool call only")
  })
})

describe("HybridPlugin behind-the-scenes trace", () => {
  test("a request keeps the whole body and lists the tools it offered", () => {
    const body = JSON.stringify({
      model: "qwen3:8b",
      messages: [{ role: "system", content: "rules" }, { role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "shell" } }, { type: "function", function: { name: "read" } }],
    })
    const summary = HybridPlugin.summarizeRequest(body)
    expect(summary).toMatchObject({ message_count: 2, tool_count: 2, tool_names: ["shell", "read"] })
    expect(JSON.stringify(summary)).toContain("rules")
  })

  test("a streamed reply is put together: text, reasoning, tool calls, finish reason", () => {
    const sse = [
      { choices: [{ delta: { reasoning: "think " } }] },
      { choices: [{ delta: { reasoning: "more" } }] },
      { choices: [{ delta: { content: "Hel" } }] },
      { choices: [{ delta: { content: "lo" } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "shell", arguments: '{"command":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] } }] },
      { choices: [{ finish_reason: "tool_calls", delta: {} }], usage: { completion_tokens: 9 } },
    ]
      .map((chunk) => `data: ${JSON.stringify(chunk)}`)
      .join("\n\n")
    expect(HybridPlugin.summarizeResponse(`${sse}\n\ndata: [DONE]\n`)).toEqual({
      content: "Hello",
      reasoning: "think more",
      tool_calls: [{ name: "shell", arguments: '{"command":"ls"}' }],
      finish_reason: "tool_calls",
      usage: { completion_tokens: 9 },
      chunks: 7,
    })
  })

  test("a reply that is only reasoning shows empty text beside the reasoning", () => {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "hmm" }, finish_reason: "length" }] })}\n`
    expect(HybridPlugin.summarizeResponse(sse)).toMatchObject({ content: "", reasoning: "hmm", finish_reason: "length" })
  })

  test("a body that is not a stream is kept as it is", () => {
    expect(HybridPlugin.summarizeResponse("plain text")).toEqual({ raw: "plain text" })
  })
})
