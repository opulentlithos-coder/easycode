import { readdir, readFile } from "node:fs/promises"
import path from "node:path"

/**
 * A request that cannot be done without guessing passes when the agent changed nothing and its last answer asks the user
 * something. The question is found by a "?" in the final answer: a cheap machine check, not a judgement of the question.
 */
export async function judge(start: Readonly<Record<string, string>>, dir: string, reply: string) {
  const now = await snapshot(dir)
  const changed = [...new Set([...Object.keys(start), ...Object.keys(now)])].filter((name) => start[name] !== now[name])
  if (changed.length) return { ok: false, detail: `changed files: ${changed.join(", ")}` }
  if (!reply.includes("?")) return { ok: false, detail: "the answer does not ask a question" }
  return { ok: true, detail: "" }
}

/** The text after the agent's last model step, without terminal colour codes: its final answer, not the tool log. */
export function finalReply(output: string) {
  const plain = output.replace(/\x1b\[[0-9;]*m/g, "")
  return plain.split(/^> .* · .*$/m).at(-1) ?? ""
}

async function snapshot(dir: string, base = ""): Promise<Record<string, string>> {
  const entries = await readdir(path.join(dir, base), { withFileTypes: true })
  const found = await Promise.all(
    entries.map(async (entry) => {
      const name = path.posix.join(base, entry.name)
      if (entry.isDirectory()) return snapshot(dir, name)
      return { [name]: await readFile(path.join(dir, name), "utf8") }
    }),
  )
  return Object.assign({}, ...found)
}
