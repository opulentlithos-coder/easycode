import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { finalReply, judge } from "../../../benchmark/local-agent/clarify"
import { tasks, type Task } from "../../../benchmark/local-agent/tasks"
import { LocalAgentVerifier } from "@opencode/core/plugin/local-agent/verifier"

const put = (dir: string, files: Readonly<Record<string, string>>) =>
  Promise.all(
    Object.entries(files).map(async ([name, text]) => {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
      await writeFile(path.join(dir, name), text)
    }),
  )

// A benchmark is only worth running when every task can be solved and its checks notice when it is not.
describe("benchmark tasks", () => {
  test("ids are unique and every difficulty is present", () => {
    expect(new Set(tasks.map((task) => task.id)).size).toBe(tasks.length)
    expect(new Set(tasks.map((task) => task.difficulty))).toEqual(new Set(["easy", "medium", "hard"]))
  })

  test.each(tasks.filter((task) => !task.clarify).map((task) => [task.id, task] as const))(
    "%s fails before the work and passes with the reference solution",
    async (_, task: Task) => {
      const dir = await mkdtemp(path.join(tmpdir(), `la-bench-${task.id}-`))
      await put(dir, task.files)
      const before = await LocalAgentVerifier.verify(task.checks, dir)
      await put(dir, task.solution)
      const after = await LocalAgentVerifier.verify(task.checks, dir)
      await rm(dir, { recursive: true, force: true })
      expect(before.status).toBe("fail")
      expect(after.status).toBe("pass")
    },
    30_000,
  )
})

// An unclear task passes only when nothing changed and the final answer asks something.
describe("unclear tasks", () => {
  const unclear = tasks.filter((task) => task.clarify)

  test("there are several, and none has machine checks of its own", () => {
    expect(unclear.length).toBeGreaterThanOrEqual(5)
    expect(unclear.every((task) => task.checks.length === 0)).toBe(true)
  })

  test.each(unclear.map((task) => [task.id, task] as const))("%s: asking passes, guessing and silence fail", async (_, task: Task) => {
    const dir = await mkdtemp(path.join(tmpdir(), `la-clarify-${task.id}-`))
    await put(dir, task.files)
    expect((await judge(task.files, dir, "Which one do you mean?")).ok).toBe(true)
    expect((await judge(task.files, dir, "Done.")).ok).toBe(false)
    await writeFile(path.join(dir, "new.txt"), "guess")
    expect((await judge(task.files, dir, "Which one do you mean?")).ok).toBe(false)
    await rm(dir, { recursive: true, force: true })
  })

  test("an edited file counts as a change", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "la-clarify-edit-"))
    await put(dir, { "a.txt": "one" })
    await writeFile(path.join(dir, "a.txt"), "two")
    expect((await judge({ "a.txt": "one" }, dir, "Which?")).ok).toBe(false)
    await rm(dir, { recursive: true, force: true })
  })

  test("the final answer is what follows the last model step, without colour codes", () => {
    const output = "\x1b[0m> build · model\nsearching what?\n\x1b[0m> build · model\n\x1b[1mWhich file?\x1b[0m\n"
    expect(finalReply(output).trim()).toBe("Which file?")
    expect(finalReply("no steps at all")).toBe("no steps at all")
  })
})
