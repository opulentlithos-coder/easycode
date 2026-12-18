export * as LocalAgentTools from "./tools.js"

/**
 * The tool a name means when a small model adds text to it. gpt-oss leaks its output channel into the name, so
 * `read<|channel|>commentary`, `read__channel__commentary` and `readjson` all mean `read`. A name that is already a tool, or that does not lead to
 * one, comes back unchanged.
 */
export function clean(name: string, known: ReadonlySet<string>) {
  if (known.has(name)) return name
  const stripped = name.replace(/(<\||__channel__|[?<>]).*$/s, "")
  return [stripped, stripped.replace(/(json|commentary)$/, "")].find((candidate) => known.has(candidate)) ?? name
}

// Names models call that are not tools, with where the work is really done. A session offers no file search tool, so
// a model that calls `search` is told to list files with the shell or to read a directory.
const missing = new Set(["search"])

/** What to tell the model when it called a tool that does not exist, if this is a mistake it makes often. */
export function advice(name: string, platform: string) {
  if (!missing.has(name)) return undefined
  const listing = platform === "win32" ? "`Get-ChildItem -Recurse -Name`" : "`find . -name \"*.js\"`"
  return `There is no \`search\` tool, and no glob or grep tool. To find files, run a listing command with \`shell\` (for example ${listing}), or \`read\` a directory path. To look for text in files, run a search command with \`shell\`.`
}

// What each tool is for, in the words a small model needs. Only tools the session has get a line, so a build without
// one does not advertise it.
const purpose = new Map([
  ["shell", "run tests and builds, list files, search text in files"],
  ["read", "read a file, or list a directory"],
  ["edit", "change part of an existing file; use it instead of rewriting the whole file"],
  ["write", "create a file, or replace one completely"],
  ["websearch", "look up something that is not in the project"],
])

/**
 * A short guide to the tools, written from what this session really has. `offered` is what the model is shown at the top
 * level; `available` is every registered tool. The work tools live inside `execute`, so with no `execute` the model's own
 * tool list is enough and there is no guide.
 */
export function guide(offered: ReadonlySet<string>, available: ReadonlySet<string>) {
  if (!offered.has("execute")) return undefined
  const lines = [...purpose].filter(([name]) => available.has(name)).map(([name, text]) => `- tools.${name}(...): ${text}.`)
  const missing = ["search", "glob", "grep"].filter((name) => !offered.has(name))
  return [
    "<local-agent-tools>",
    "Do all file and command work by calling `execute` with JavaScript. Inside it, call a tool as `await tools.<name>(input)` with its exact name, and add nothing after the name.",
    ...lines,
    ...(missing.length === 0 ? [] : [`There is no ${missing.join(", ")} tool. To find files or text, run a command with tools.shell.`]),
    "</local-agent-tools>",
  ].join("\n")
}
