import type { LocalAgentVerifier } from "../../src/plugin/local-agent/verifier.js"
import type { Task } from "./tasks.js"

const bun = process.execPath
const test: LocalAgentVerifier.Check = { type: "exit", command: [bun, "test"] }
const js = (code: string): LocalAgentVerifier.Check => ({ type: "exit", command: [bun, "-e", code] })
const number = (path: string, value: number): LocalAgentVerifier.Check => ({ type: "file", path, matches: `^${value}\\s*$` })
const head = 'import { expect, test } from "bun:test"\n'

// A project big enough that the answer is not in the first file the model opens.
const lines = (count: number, change?: { readonly at: number; readonly value: number }) =>
  Array.from({ length: count }, (_, i) => `export const v${i + 1} = ${change?.at === i + 1 ? change.value : i + 1}\n`).join("")

/**
 * Tasks that need a particular tool used well: finding a file or text in a folder, listing a directory, changing one line
 * of a large file, changing many files, running the tests and reading the result. Ids start with `tool-`, so the report
 * keeps their success apart from the older tasks. Web search is not covered: its answer changes, so no check is stable.
 */
export const toolUse: ReadonlyArray<Task> = [
  {
    id: "tool-find-file",
    difficulty: "medium",
    query: 'Somewhere in this folder there is a file named config.defaults.json. Change its "retries" value to 5 and keep every other setting.',
    files: {
      "config.json": '{\n  "retries": 3\n}\n',
      "app/config.json": '{\n  "retries": 1\n}\n',
      "app/settings/index.js": "export default {}\n",
      "vendor/lib/config.defaults.json.bak": '{\n  "retries": 9\n}\n',
      "packages/legacy/old/config.defaults.json": '{\n  "retries": 3,\n  "timeout": 30\n}\n',
      "packages/core/index.js": "export {}\n",
    },
    checks: [js("const c=JSON.parse(require('fs').readFileSync('packages/legacy/old/config.defaults.json','utf8')); process.exit(c.retries===5&&c.timeout===30?0:1)")],
    solution: { "packages/legacy/old/config.defaults.json": '{\n  "retries": 5,\n  "timeout": 30\n}\n' },
  },
  {
    id: "tool-find-text",
    difficulty: "medium",
    query: "Which file defines the function parseDuration? Write its path relative to this folder, with forward slashes, to where.txt and nothing else.",
    files: {
      "src/index.js": 'import { parseDuration } from "./time/duration.js"\nexport const wait = (text) => parseDuration(text)\n',
      "src/time/duration.js": "export function parseDuration(text) {\n  return Number.parseInt(text, 10) * 1000\n}\n",
      "src/time/format.js": "// parseDuration reads, this writes\nexport const format = (ms) => `${ms / 1000}s`\n",
      "src/cli/run.js": 'import { parseDuration } from "../time/duration.js"\nexport const run = (arg) => parseDuration(arg)\n',
      "README.md": "Use parseDuration to read values such as 5s.\n",
    },
    checks: [{ type: "file", path: "where.txt", matches: "^src/time/duration\\.js\\s*$" }],
    solution: { "where.txt": "src/time/duration.js\n" },
  },
  {
    id: "tool-count-files",
    difficulty: "easy",
    query: "How many .md files are directly inside the docs folder, not counting subfolders? Write just the number to count.txt.",
    files: {
      "docs/a.md": "# a\n",
      "docs/b.md": "# b\n",
      "docs/c.md": "# c\n",
      "docs/notes.txt": "notes\n",
      "docs/old/d.md": "# d\n",
      "README.md": "# readme\n",
    },
    checks: [number("count.txt", 3)],
    solution: { "count.txt": "3\n" },
  },
  {
    id: "tool-edit-large",
    difficulty: "medium",
    query: "In big.js change the value of v137 from 137 to 1370. Leave every other line unchanged.",
    files: { "big.js": lines(200) },
    checks: [js(`process.exit(require('fs').readFileSync('big.js','utf8')===${JSON.stringify(lines(200, { at: 137, value: 1370 }))}?0:1)`)],
    solution: { "big.js": lines(200, { at: 137, value: 1370 }) },
  },
  {
    id: "tool-rename-all",
    difficulty: "hard",
    query: "Rename the function getCfg to loadConfig everywhere in this project, in every file that uses it. The tests must still pass.",
    files: {
      "src/config.js": "export const getCfg = () => ({ name: 'svc' })\n",
      "src/config.test.js": `${head}import { getCfg } from "./config.js"\ntest("getCfg", () => { expect(getCfg().name).toBe("svc") })\n`,
      "src/app/main.js": 'import { getCfg } from "../config.js"\nexport const title = () => getCfg().name.toUpperCase()\n',
      "src/app/util/log.js": 'import { getCfg } from "../../config.js"\nexport const prefix = () => `[${getCfg().name}]`\n',
      "src/index.js": 'export { getCfg } from "./config.js"\n',
    },
    checks: [
      test,
      js("const fs=require('fs');const bad=fs.readdirSync('.',{recursive:true}).filter((f)=>String(f).endsWith('.js')&&fs.readFileSync(f,'utf8').includes('getCfg'));process.exit(bad.length===0?0:1)"),
      { type: "file", path: "src/app/util/log.js", contains: "loadConfig" },
    ],
    solution: {
      "src/config.js": "export const loadConfig = () => ({ name: 'svc' })\n",
      "src/config.test.js": `${head}import { loadConfig } from "./config.js"\ntest("loadConfig", () => { expect(loadConfig().name).toBe("svc") })\n`,
      "src/app/main.js": 'import { loadConfig } from "../config.js"\nexport const title = () => loadConfig().name.toUpperCase()\n',
      "src/app/util/log.js": 'import { loadConfig } from "../../config.js"\nexport const prefix = () => `[${loadConfig().name}]`\n',
      "src/index.js": 'export { loadConfig } from "./config.js"\n',
    },
  },
  {
    id: "tool-nested-create",
    difficulty: "easy",
    query: "Create src/lib/strings/shout.js that exports a function shout(text) returning the text in upper case with an exclamation mark added at the end.",
    files: { "package.json": '{\n  "name": "demo",\n  "type": "module"\n}\n' },
    checks: [js('import("./src/lib/strings/shout.js").then((m) => process.exit(m.shout("hi") === "HI!" ? 0 : 1), () => process.exit(1))')],
    solution: { "src/lib/strings/shout.js": "export const shout = (text) => `${text.toUpperCase()}!`\n" },
  },
  {
    id: "tool-run-count",
    difficulty: "medium",
    query: "Run the tests and write the number of failing tests to result.txt, just the number. Do not change any other file.",
    files: {
      "sum.js": "export const sum = (xs) => xs.reduce((a, b) => a + b)\n",
      "sum.test.js": `${head}import { sum } from "./sum.js"\ntest("adds", () => { expect(sum([1, 2])).toBe(3) })\ntest("empty", () => { expect(sum([])).toBe(0) })\ntest("one", () => { expect(sum([4])).toBe(4) })\n`,
    },
    checks: [number("result.txt", 1), { type: "file", path: "sum.js", contains: "reduce((a, b) => a + b)\n" }],
    solution: { "result.txt": "1\n" },
  },
  {
    id: "tool-read-answer",
    difficulty: "easy",
    query: "What port does server.js listen on when no PORT is set? Write just the number to port.txt.",
    files: {
      "server.js": "const timeout = 8000\nconst retries = 3\nconst PORT = Number(process.env.PORT ?? 4021)\nexport const start = () => ({ port: PORT, timeout, retries })\n",
    },
    checks: [number("port.txt", 4021)],
    solution: { "port.txt": "4021\n" },
  },
]
