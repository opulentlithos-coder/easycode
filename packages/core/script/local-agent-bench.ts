/**
 * The benchmark for the local agent: runs a command on each task in a fresh folder, checks the result with the task's
 * own machine checks, and writes one JSONL record per task.
 *
 *   bun script/local-agent-bench.ts run --agent "<command>" --out runs/base.jsonl [--only id,id] [--shared-db file]
 *   bun script/local-agent-bench.ts reference --out runs/reference.jsonl      (applies each task's known solution)
 *   bun script/local-agent-bench.ts report runs/now.jsonl [--base runs/base.jsonl]
 *
 * The agent command runs in the task folder (through powershell on Windows, sh elsewhere) with these variables:
 * OPENCODE_LOCAL_AGENT_TASK (the task id), OPENCODE_LOCAL_AGENT_LOG (the JSONL file the plugin appends its run to,
 * which makes steps, expert calls and cost appear in the report) and BENCH_QUERY (the request).
 */
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { finalReply, judge } from "../benchmark/local-agent/clarify.js"
import { tasks, type Task } from "../benchmark/local-agent/tasks.js"
import { LocalAgentMetrics } from "../src/plugin/local-agent/metrics.js"
import { LocalAgentVerifier } from "../src/plugin/local-agent/verifier.js"

const [command, ...rest] = process.argv.slice(2)
const flag = (name: string) => {
  const at = rest.indexOf(`--${name}`)
  return at < 0 ? undefined : rest[at + 1]
}

if (command === "run" || command === "reference") await runAll(command)
else if (command === "report") await report()
else console.log("usage: run --agent <cmd> --out <file> | reference --out <file> | report <file> [--base <file>]")

async function runAll(mode: "run" | "reference") {
  const out = flag("out")
  const agent = flag("agent")
  if (!out || (mode === "run" && !agent)) return console.log("--out is required, and --agent for run")
  const only = flag("only")?.split(",")
  await mkdir(path.dirname(path.resolve(out)), { recursive: true })
  const selected = tasks.filter((task) => !only || only.includes(task.id))
  // One task at a time: agents share the machine, and two at once make the timings meaningless.
  for (const task of selected) {
    const dir = await mkdtemp(path.join(tmpdir(), `bench-${task.id}-`))
    await writeFiles(dir, task.files)
    const started = Date.now()
    const log = path.resolve(out)
    // The reference run stands in for an agent: it applies the known solution, or asks a question for an unclear task.
    let reply = task.clarify ? "Which one do you mean?" : ""
    if (mode === "reference") await writeFiles(dir, task.solution)
    else {
      const dbDir = await mkdtemp(path.join(tmpdir(), `bench-db-${task.id}-`))
      reply = await runAgent(agent!, task, dir, log, dbDir)
      await rm(dbDir, { recursive: true, force: true })
    }
    const verdict = task.clarify
      ? await judge(task.files, dir, finalReply(reply))
      : await LocalAgentVerifier.verify(task.checks, dir).then((verification) => ({
          ok: verification.status === "pass",
          detail: LocalAgentVerifier.failures(verification),
        }))
    await appendFile(log, LocalAgentMetrics.encode({ kind: "result", taskID: task.id, at: Date.now(), passed: verdict.ok }) + "\n")
    console.log(`${verdict.ok ? "PASS" : "FAIL"} ${task.id} (${((Date.now() - started) / 1000).toFixed(1)}s)`)
    if (!verdict.ok) console.log(verdict.detail)
    await rm(dir, { recursive: true, force: true })
  }
  console.log("\n" + LocalAgentMetrics.report(undefined, LocalAgentMetrics.summarize(LocalAgentMetrics.parse(await readFile(path.resolve(out), "utf8")))))
}

async function runAgent(agent: string, task: Task, cwd: string, log: string, dbDir: string) {
  const wrap = process.platform === "win32" ? ["powershell", "-NoProfile", "-NonInteractive", "-Command"] : ["sh", "-c"]
  const proc = Bun.spawn([...wrap, agent], {
    cwd,
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
    timeout: 10 * 60 * 1000,
    // A fresh database per task: learned skills and sessions from one task must not leak into the next, or into the
    // developer's own database. `--shared-db <file>` keeps one database across the run, to measure skill learning.
    env: {
      ...process.env,
      OPENCODE_DB: flag("shared-db") ?? path.join(dbDir, "opencode.db"),
      OPENCODE_LOCAL_AGENT_TASK: task.id,
      OPENCODE_LOCAL_AGENT_LOG: log,
      BENCH_QUERY: task.query,
    },
  })
  // Echo the agent's output as it comes, and keep it: an unclear task is judged by the agent's final answer.
  const chunks: string[] = []
  const decoder = new TextDecoder()
  for await (const chunk of proc.stdout) {
    const text = decoder.decode(chunk, { stream: true })
    chunks.push(text)
    process.stdout.write(text)
  }
  await proc.exited
  return chunks.join("")
}

async function writeFiles(dir: string, files: Readonly<Record<string, string>>) {
  await Promise.all(
    Object.entries(files).map(async ([name, text]) => {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true })
      await writeFile(path.join(dir, name), text)
    }),
  )
}

async function report() {
  const file = rest[0]
  if (!file) return console.log("usage: report <file> [--base <file>]")
  const current = LocalAgentMetrics.parse(await readFile(file, "utf8"))
  const base = flag("base")
  if (!base) return console.log(LocalAgentMetrics.report(undefined, LocalAgentMetrics.summarize(current)))
  console.log(LocalAgentMetrics.report(LocalAgentMetrics.compare(LocalAgentMetrics.parse(await readFile(base, "utf8")), current)))
}
