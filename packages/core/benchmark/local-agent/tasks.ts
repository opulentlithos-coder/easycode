import type { LocalAgentVerifier } from "../../src/plugin/local-agent/verifier.js"
import { more, unclear } from "./more.js"
import { toolUse } from "./tooluse.js"

/**
 * A benchmark task: a starting folder, the request, and checks the machine runs. `solution` is a known-good change,
 * used to prove the task can be solved and that its checks fail before the work is done.
 */
export type Task = {
  readonly id: string
  readonly difficulty: "easy" | "medium" | "hard"
  readonly query: string
  readonly files: Readonly<Record<string, string>>
  readonly checks: ReadonlyArray<LocalAgentVerifier.Check>
  readonly solution: Readonly<Record<string, string>>
  /** The request is unclear on purpose: it passes when nothing changed and the agent asked a question. */
  readonly clarify?: true
}

const bun = process.execPath
const test: LocalAgentVerifier.Check = { type: "exit", command: [bun, "test"] }
const js = (code: string): LocalAgentVerifier.Check => ({ type: "exit", command: [bun, "-e", code] })

const core: ReadonlyArray<Task> = [
  {
    id: "create-file",
    difficulty: "easy",
    query: "Create a file hello.txt that contains exactly: hello world",
    files: {},
    checks: [{ type: "file", path: "hello.txt", matches: "^hello world\\s*$" }],
    solution: { "hello.txt": "hello world\n" },
  },
  {
    id: "fix-typo",
    difficulty: "easy",
    query: "README.md has a spelling mistake. Fix it.",
    files: { "README.md": "# App\n\nYou will recieve an email when it is done.\n" },
    checks: [js("process.exit(require('fs').readFileSync('README.md','utf8').includes('recieve') ? 1 : 0)"), { type: "file", path: "README.md", contains: "receive" }],
    solution: { "README.md": "# App\n\nYou will receive an email when it is done.\n" },
  },
  {
    id: "edit-config",
    difficulty: "easy",
    query: "Change the port in config.json to 8080 and keep every other setting.",
    files: { "config.json": '{\n  "name": "svc",\n  "port": 3000,\n  "debug": true\n}\n' },
    checks: [js("const c=JSON.parse(require('fs').readFileSync('config.json','utf8')); process.exit(c.port===8080&&c.name==='svc'&&c.debug===true?0:1)")],
    solution: { "config.json": '{\n  "name": "svc",\n  "port": 8080,\n  "debug": true\n}\n' },
  },
  {
    id: "fix-add",
    difficulty: "medium",
    query: "The tests fail. Fix the bug in math.js.",
    files: {
      "math.js": "export const add = (a, b) => a - b\n",
      "math.test.js": 'import { expect, test } from "bun:test"\nimport { add } from "./math.js"\ntest("adds", () => { expect(add(2, 3)).toBe(5); expect(add(-1, 1)).toBe(0) })\n',
    },
    checks: [test],
    solution: { "math.js": "export const add = (a, b) => a + b\n" },
  },
  {
    id: "off-by-one",
    difficulty: "medium",
    query: "range(1, 4) should return [1, 2, 3, 4] but the test fails. Fix range in range.js.",
    files: {
      "range.js": "export const range = (from, to) => Array.from({ length: to - from }, (_, i) => from + i)\n",
      "range.test.js": 'import { expect, test } from "bun:test"\nimport { range } from "./range.js"\ntest("range is inclusive", () => { expect(range(1, 4)).toEqual([1, 2, 3, 4]); expect(range(2, 2)).toEqual([2]) })\n',
    },
    checks: [test],
    solution: { "range.js": "export const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)\n" },
  },
  {
    id: "rename-function",
    difficulty: "medium",
    query: "Rename the function getUser to fetchUser everywhere, and keep the tests passing.",
    files: {
      "user.js": "export const getUser = (id) => ({ id, name: `user-${id}` })\n",
      "app.js": 'import { getUser } from "./user.js"\nexport const label = (id) => getUser(id).name.toUpperCase()\n',
      "app.test.js": 'import { expect, test } from "bun:test"\nimport { label } from "./app.js"\nimport { fetchUser } from "./user.js"\ntest("label", () => { expect(label(7)).toBe("USER-7"); expect(fetchUser(1).id).toBe(1) })\n',
    },
    checks: [test, js("process.exit(/getUser/.test(require('fs').readFileSync('user.js','utf8')+require('fs').readFileSync('app.js','utf8')) ? 1 : 0)")],
    solution: {
      "user.js": "export const fetchUser = (id) => ({ id, name: `user-${id}` })\n",
      "app.js": 'import { fetchUser } from "./user.js"\nexport const label = (id) => fetchUser(id).name.toUpperCase()\n',
    },
  },
  {
    id: "write-script",
    difficulty: "medium",
    query: "Write count.js that prints how many lines data.txt has, as a number only.",
    files: { "data.txt": "a\nb\nc\nd\n" },
    checks: [{ type: "output", command: [bun, "count.js"], matches: "^\\s*4\\s*$" }],
    solution: { "count.js": "console.log(require('fs').readFileSync('data.txt', 'utf8').trim().split('\\n').length)\n" },
  },
  {
    id: "implement-slugify",
    difficulty: "medium",
    query: "Implement slugify in slug.js so the tests pass: lowercase, words joined by single dashes, no punctuation.",
    files: {
      "slug.js": "export const slugify = (text) => text\n",
      "slug.test.js": 'import { expect, test } from "bun:test"\nimport { slugify } from "./slug.js"\ntest("slugify", () => { expect(slugify("Hello, World!")).toBe("hello-world"); expect(slugify("  A  b--c ")).toBe("a-b-c"); expect(slugify("")).toBe("") })\n',
    },
    checks: [test],
    solution: { "slug.js": 'export const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")\n' },
  },
  {
    id: "csv-quotes",
    difficulty: "hard",
    query: "parseCsv in csv.js breaks on quoted fields that contain commas or escaped quotes. Make the tests pass without changing them.",
    files: {
      "csv.js": "export const parseCsv = (text) => text.trim().split('\\n').map((line) => line.split(','))\n",
      "csv.test.js": [
        'import { expect, test } from "bun:test"',
        'import { parseCsv } from "./csv.js"',
        'test("plain", () => { expect(parseCsv("a,b\\n1,2")).toEqual([["a", "b"], ["1", "2"]]) })',
        'test("quoted comma", () => { expect(parseCsv(\'x,"y,z"\\n1,2\')).toEqual([["x", "y,z"], ["1", "2"]]) })',
        'test("escaped quote", () => { expect(parseCsv(\'"say ""hi""",ok\')).toEqual([[\'say "hi"\', "ok"]]) })',
        'test("newline in quotes", () => { expect(parseCsv(\'"a\\nb",c\')).toEqual([["a\\nb", "c"]]) })',
        "",
      ].join("\n"),
    },
    checks: [test],
    solution: {
      "csv.js": [
        "export const parseCsv = (text) => {",
        "  const rows = [[]]",
        "  let field = ''",
        "  let quoted = false",
        "  for (let i = 0; i < text.length; i++) {",
        "    const c = text[i]",
        "    if (quoted) {",
        "      if (c === '\"' && text[i + 1] === '\"') { field += '\"'; i++ }",
        "      else if (c === '\"') quoted = false",
        "      else field += c",
        "    } else if (c === '\"') quoted = true",
        "    else if (c === ',') { rows.at(-1).push(field); field = '' }",
        "    else if (c === '\\n') { rows.at(-1).push(field); field = ''; rows.push([]) }",
        "    else field += c",
        "  }",
        "  if (field !== '' || rows.at(-1).length) rows.at(-1).push(field)",
        "  return rows.filter((row) => row.length)",
        "}",
        "",
      ].join("\n"),
    },
  },
  {
    id: "dont-break-tests",
    difficulty: "hard",
    query: "Add a multiply function to calc.js and a test for it in calc.test.js. The existing tests must keep passing.",
    files: {
      "calc.js": "export const add = (a, b) => a + b\n",
      "calc.test.js": 'import { expect, test } from "bun:test"\nimport { add } from "./calc.js"\ntest("add", () => { expect(add(1, 2)).toBe(3) })\n',
    },
    checks: [test, { type: "file", path: "calc.js", contains: "multiply" }, js("process.exit(/multiply/.test(require('fs').readFileSync('calc.test.js','utf8')) && /add/.test(require('fs').readFileSync('calc.test.js','utf8')) ? 0 : 1)")],
    solution: {
      "calc.js": "export const add = (a, b) => a + b\nexport const multiply = (a, b) => a * b\n",
      "calc.test.js": 'import { expect, test } from "bun:test"\nimport { add, multiply } from "./calc.js"\ntest("add", () => { expect(add(1, 2)).toBe(3) })\ntest("multiply", () => { expect(multiply(3, 4)).toBe(12) })\n',
    },
  },
]

export const tasks: ReadonlyArray<Task> = [...core, ...more, ...unclear, ...toolUse]
