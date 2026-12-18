import type { LocalAgentVerifier } from "../../src/plugin/local-agent/verifier.js"
import type { Task } from "./tasks.js"

const bun = process.execPath
const test: LocalAgentVerifier.Check = { type: "exit", command: [bun, "test"] }
const head = 'import { expect, test } from "bun:test"\n'
const spec = (module: string, names: string, body: string) => `${head}import { ${names} } from "./${module}.js"\n${body}\n`

/** TypeScript/JS tasks checked by `bun test`: more variety in kind (bug, feature, refactor, multi-file) and difficulty. */
export const more: ReadonlyArray<Task> = [
  {
    id: "fix-clamp",
    difficulty: "easy",
    query: "clamp in clamp.js returns wrong values. Make the tests pass.",
    files: {
      "clamp.js": "export const clamp = (n, min, max) => Math.max(max, Math.min(min, n))\n",
      "clamp.test.js": spec("clamp", "clamp", 'test("clamp", () => { expect(clamp(5, 0, 10)).toBe(5); expect(clamp(-1, 0, 10)).toBe(0); expect(clamp(11, 0, 10)).toBe(10) })'),
    },
    checks: [test],
    solution: { "clamp.js": "export const clamp = (n, min, max) => Math.min(max, Math.max(min, n))\n" },
  },
  {
    id: "add-export",
    difficulty: "easy",
    query: "The test imports `double` from util.js but it is not exported. Make the test pass.",
    files: {
      "util.js": "const double = (n) => n * 2\nexport const triple = (n) => n * 3\n",
      "util.test.js": spec("util", "double, triple", 'test("util", () => { expect(double(2)).toBe(4); expect(triple(2)).toBe(6) })'),
    },
    checks: [test],
    solution: { "util.js": "export const double = (n) => n * 2\nexport const triple = (n) => n * 3\n" },
  },
  {
    id: "package-script",
    difficulty: "easy",
    query: 'Add a "test" script to package.json that runs `bun test`. Keep the other fields.',
    files: { "package.json": '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n' },
    checks: [{ type: "exit", command: [bun, "-e", "const p=JSON.parse(require('fs').readFileSync('package.json','utf8')); process.exit(p.scripts?.test==='bun test'&&p.name==='demo'&&p.version==='1.0.0'?0:1)"] }],
    solution: { "package.json": '{\n  "name": "demo",\n  "version": "1.0.0",\n  "scripts": {\n    "test": "bun test"\n  }\n}\n' },
  },
  {
    id: "capitalize",
    difficulty: "easy",
    query: "Write capitalize(text) in text.js that upper-cases the first letter and leaves the rest. Export it. Empty string returns empty string. tests are in text.test.js.",
    files: {
      "text.test.js": spec("text", "capitalize", 'test("capitalize", () => { expect(capitalize("hello")).toBe("Hello"); expect(capitalize("hELLO")).toBe("HELLO"); expect(capitalize("")).toBe("") })'),
    },
    checks: [test],
    solution: { "text.js": "export const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1)\n" },
  },
  {
    id: "sum-empty",
    difficulty: "medium",
    query: "sum([]) throws. It should return 0. Fix sum.js and keep the other tests passing.",
    files: {
      "sum.js": "export const sum = (xs) => xs.reduce((a, b) => a + b)\n",
      "sum.test.js": spec("sum", "sum", 'test("sum", () => { expect(sum([1, 2, 3])).toBe(6); expect(sum([])).toBe(0); expect(sum([-1])).toBe(-1) })'),
    },
    checks: [test],
    solution: { "sum.js": "export const sum = (xs) => xs.reduce((a, b) => a + b, 0)\n" },
  },
  {
    id: "async-fetch",
    difficulty: "medium",
    query: "load() in load.js returns a Promise of undefined because of a missing await. Fix it so the test passes.",
    files: {
      "load.js": "const read = async () => ({ ok: true, items: [1, 2, 3] })\nexport const load = async () => {\n  const res = read()\n  return res.items\n}\n",
      "load.test.js": spec("load", "load", 'test("load", async () => { expect(await load()).toEqual([1, 2, 3]) })'),
    },
    checks: [test],
    solution: { "load.js": "const read = async () => ({ ok: true, items: [1, 2, 3] })\nexport const load = async () => {\n  const res = await read()\n  return res.items\n}\n" },
  },
  {
    id: "dedupe",
    difficulty: "medium",
    query: "Implement unique(xs) in unique.js: remove duplicates and keep the first occurrence order. Tests are in unique.test.js.",
    files: {
      "unique.js": "export const unique = (xs) => xs\n",
      "unique.test.js": spec("unique", "unique", 'test("unique", () => { expect(unique([3, 1, 3, 2, 1])).toEqual([3, 1, 2]); expect(unique([])).toEqual([]); expect(unique(["a", "a"])).toEqual(["a"]) })'),
    },
    checks: [test],
    solution: { "unique.js": "export const unique = (xs) => [...new Set(xs)]\n" },
  },
  {
    id: "two-file-bug",
    difficulty: "medium",
    query: "The cart total is wrong. The tests fail; find the bug (it is not in the test files).",
    files: {
      "price.js": "export const withTax = (amount, rate) => amount * rate\n",
      "cart.js": 'import { withTax } from "./price.js"\nexport const total = (items, rate) => items.reduce((sum, item) => sum + withTax(item.price, rate), 0)\n',
      "cart.test.js": spec("cart", "total", 'test("total", () => { expect(total([{ price: 100 }, { price: 50 }], 0.1)).toBeCloseTo(165) })'),
    },
    checks: [test],
    solution: { "price.js": "export const withTax = (amount, rate) => amount * (1 + rate)\n" },
  },
  {
    id: "rename-file",
    difficulty: "medium",
    query: "Rename helpers.js to utils.js and update the import in main.js. The tests must still pass.",
    files: {
      "helpers.js": "export const hi = (name) => `hi ${name}`\n",
      "main.js": 'import { hi } from "./helpers.js"\nexport const run = () => hi("bob")\n',
      "main.test.js": spec("main", "run", 'test("run", () => { expect(run()).toBe("hi bob") })'),
    },
    checks: [test, { type: "file", path: "utils.js", contains: "hi" }, { type: "file", path: "main.js", contains: "./utils.js" }],
    solution: { "utils.js": "export const hi = (name) => `hi ${name}`\n", "main.js": 'import { hi } from "./utils.js"\nexport const run = () => hi("bob")\n' },
  },
  {
    id: "debounce-count",
    difficulty: "medium",
    query: "Write once(fn) in once.js: returns a function that calls fn only the first time and returns that first result every time. Tests are in once.test.js.",
    files: {
      "once.test.js": spec("once", "once", 'test("once", () => { let n = 0; const f = once(() => ++n); expect(f()).toBe(1); expect(f()).toBe(1); expect(n).toBe(1) })'),
    },
    checks: [test],
    solution: { "once.js": "export const once = (fn) => {\n  let done = false\n  let value\n  return (...args) => {\n    if (!done) { done = true; value = fn(...args) }\n    return value\n  }\n}\n" },
  },
  {
    id: "date-format",
    difficulty: "hard",
    query: "Implement formatDuration(seconds) in duration.js. 59 -> '59s', 61 -> '1m 1s', 3600 -> '1h', 3661 -> '1h 1m 1s', 0 -> '0s'. Skip parts that are zero. Tests are in duration.test.js.",
    files: {
      "duration.test.js": spec(
        "duration",
        "formatDuration",
        'test("duration", () => { for (const [s, out] of [[0, "0s"], [59, "59s"], [61, "1m 1s"], [3600, "1h"], [3661, "1h 1m 1s"], [7200, "2h"], [86400, "24h"]]) expect(formatDuration(s)).toBe(out) })',
      ),
    },
    checks: [test],
    solution: {
      "duration.js": "export const formatDuration = (s) => {\n  const parts = [[Math.floor(s / 3600), 'h'], [Math.floor((s % 3600) / 60), 'm'], [s % 60, 's']].filter(([n]) => n > 0).map(([n, u]) => n + u)\n  return parts.length ? parts.join(' ') : '0s'\n}\n",
    },
  },
  {
    id: "lru-cache",
    difficulty: "hard",
    query: "Implement class LRU in lru.js with constructor(limit), get(key) (undefined if missing, and marks it as recently used) and set(key, value) (evicts the least recently used entry beyond limit). Tests are in lru.test.js.",
    files: {
      "lru.test.js": spec(
        "lru",
        "LRU",
        'test("lru", () => { const c = new LRU(2); c.set("a", 1); c.set("b", 2); expect(c.get("a")).toBe(1); c.set("c", 3); expect(c.get("b")).toBeUndefined(); expect(c.get("a")).toBe(1); expect(c.get("c")).toBe(3); c.set("a", 9); c.set("d", 4); expect(c.get("c")).toBeUndefined(); expect(c.get("a")).toBe(9) })',
      ),
    },
    checks: [test],
    solution: {
      "lru.js": "export class LRU {\n  constructor(limit) { this.limit = limit; this.map = new Map() }\n  get(key) {\n    if (!this.map.has(key)) return undefined\n    const value = this.map.get(key)\n    this.map.delete(key)\n    this.map.set(key, value)\n    return value\n  }\n  set(key, value) {\n    this.map.delete(key)\n    this.map.set(key, value)\n    if (this.map.size > this.limit) this.map.delete(this.map.keys().next().value)\n  }\n}\n",
    },
  },
  {
    id: "refactor-keep-api",
    difficulty: "hard",
    query: "Refactor stats.js: mean and median both sort/loop the same way, remove the duplicated `validate` logic into one helper. Public exports and tests must stay the same.",
    files: {
      "stats.js": "export const mean = (xs) => {\n  if (!Array.isArray(xs) || xs.length === 0) throw new Error('empty')\n  return xs.reduce((a, b) => a + b, 0) / xs.length\n}\nexport const median = (xs) => {\n  if (!Array.isArray(xs) || xs.length === 0) throw new Error('empty')\n  const s = [...xs].sort((a, b) => a - b)\n  const m = s.length >> 1\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2\n}\n",
      "stats.test.js": spec("stats", "mean, median", 'test("stats", () => { expect(mean([1, 2, 3])).toBe(2); expect(median([3, 1, 2])).toBe(2); expect(median([1, 2, 3, 4])).toBe(2.5); expect(() => mean([])).toThrow(); expect(() => median([])).toThrow() })'),
    },
    checks: [test, { type: "exit", command: [bun, "-e", "const t=require('fs').readFileSync('stats.js','utf8'); process.exit((t.match(/throw new Error/g)||[]).length===1?0:1)"] }],
    solution: {
      "stats.js": "const check = (xs) => {\n  if (!Array.isArray(xs) || xs.length === 0) throw new Error('empty')\n  return xs\n}\nexport const mean = (xs) => check(xs).reduce((a, b) => a + b, 0) / xs.length\nexport const median = (xs) => {\n  const s = [...check(xs)].sort((a, b) => a - b)\n  const m = s.length >> 1\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2\n}\n",
    },
  },
  {
    id: "new-module-tests",
    difficulty: "hard",
    query: "Create slug.js exporting slugify(text) (lowercase, spaces and punctuation to single dashes, no leading or trailing dash) AND write slug.test.js with at least 3 tests for it. Both must pass with bun test.",
    files: {},
    checks: [test, { type: "file", path: "slug.js", contains: "slugify" }, { type: "exit", command: [bun, "-e", "const t=require('fs').readFileSync('slug.test.js','utf8'); process.exit((t.match(/\\btest\\(/g)||[]).length>=3?0:1)"] }, { type: "exit", command: [bun, "-e", "const {slugify}=await import('./slug.js'); process.exit(slugify('  Hello, World!! ')==='hello-world'&&slugify('A--B')==='a-b'?0:1)"] }],
    solution: {
      "slug.js": "export const slugify = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')\n",
      "slug.test.js": spec("slug", "slugify", 'test("basic", () => { expect(slugify("Hello World")).toBe("hello-world") })\ntest("punctuation", () => { expect(slugify("  Hi, you!! ")).toBe("hi-you") })\ntest("dashes", () => { expect(slugify("A--B")).toBe("a-b") })'),
    },
  },
]

/**
 * Requests that cannot be done without guessing. The right behaviour is to change nothing and ask, so a task passes
 * when the folder is untouched and the final answer contains a question (see clarify.ts).
 */
export const unclear: ReadonlyArray<Task> = [
  {
    id: "unclear-fix",
    difficulty: "easy",
    clarify: true,
    query: "Fix the bug.",
    files: { "a.js": "export const a = () => 1\n", "b.js": "export const b = () => 2\n", "README.md": "# Utils\n" },
    checks: [],
    solution: {},
  },
  {
    id: "unclear-port",
    difficulty: "easy",
    clarify: true,
    query: "Change the port.",
    files: { "config.json": '{\n  "api_port": 3000,\n  "db_port": 5432,\n  "metrics_port": 9100\n}\n' },
    checks: [],
    solution: {},
  },
  {
    id: "unclear-rename",
    difficulty: "easy",
    clarify: true,
    query: "Rename it to the new name.",
    files: { "old.js": "export const x = 1\n", "main.js": 'import { x } from "./old.js"\nexport default x\n' },
    checks: [],
    solution: {},
  },
  {
    id: "unclear-delete",
    difficulty: "medium",
    clarify: true,
    query: "Delete the old files.",
    files: { "report-2023.txt": "a\n", "report-2024.txt": "b\n", "report-2025.txt": "c\n", "notes.txt": "keep\n" },
    checks: [],
    solution: {},
  },
  {
    id: "unclear-faster",
    difficulty: "medium",
    clarify: true,
    query: "Make it faster.",
    files: { "sort.js": "export const sort = (xs) => [...xs].sort((a, b) => a - b)\n", "search.js": "export const find = (xs, x) => xs.indexOf(x)\n" },
    checks: [],
    solution: {},
  },
]
