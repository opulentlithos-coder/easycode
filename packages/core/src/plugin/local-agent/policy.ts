export * as LocalAgentPolicy from "./policy.js"

export type Level = "allow" | "confirm" | "deny"
export type Verdict = { readonly level: Level; readonly reason?: string }

const rank = { allow: 0, confirm: 1, deny: 2 } as const

// Commands that are dangerous however they are spelled. They are matched on the text of each simple command, after the
// command is split and unwrapped, so `sudo`, `env`, `sh -c` and `a && b` do not hide them.
const deny: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bmkfs(\.\w+)?\b/i, "formats a disk"],
  [/\bformat(\.com)?\s+[a-z]:/i, "formats a disk"],
  [/\bdd\b[^\n]*\bof=\/dev\//i, "writes straight to a disk device"],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, "fork bomb"],
  [/^(shutdown|poweroff|halt|reboot)(\s|$)/i, "turns the machine off"],
  [/\bStop-Computer\b|\bRestart-Computer\b/i, "turns the machine off"],
]

// Commands that may be right, but only the user decides.
const confirm: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bgit\s+push\b/i, "publishes commits"],
  [/\bgit\s+reset\s+--hard\b/i, "throws away uncommitted changes"],
  [/\bgit\s+clean\s+-[a-z]*f/i, "deletes untracked files"],
  [/\bgit\s+checkout\s+(--\s+)?\.(\s|$)/i, "throws away uncommitted changes"],
  [/\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n]*\|\s*(sh|bash|iex|Invoke-Expression)\b/i, "runs a downloaded script"],
  [/-Verb\s+RunAs\b/i, "runs with administrator rights"],
  [/\b(npm|bun|pnpm|yarn)\s+publish\b/i, "publishes a package"],
  [/\bchmod\s+-R\b|\bchown\s+-R\b/i, "changes permissions recursively"],
  [/\bSet-ExecutionPolicy\b/i, "changes the machine's script policy"],
  [/\breg(\.exe)?\s+(add|delete|import)\b/i, "edits the registry"],
  [/\b(taskkill|pkill|killall)\b|\bkill\s+-9\b|\bStop-Process\b/i, "stops processes"],
  [/\b(setx|\[Environment\]::SetEnvironmentVariable)\b/i, "changes environment variables for good"],
]

// A file that normally holds secrets. Reading it needs the user's yes, because the text goes into the model's context.
// Checked on the name of each word of a command, so a shell symbol next to the name does not hide it.
const secretName = /^(\.env(\..+)?|id_(rsa|ed25519|ecdsa)|.+\.(pem|key|pfx|p12)|credentials(\.json)?|\.npmrc|\.netrc)$/i
const harmlessName = /\.(example|sample|template|pub)$/i

const wrappers = new Set(["sudo", "doas", "env", "nohup", "command", "builtin", "exec", "time", "nice", "setsid", "xargs"])
const shells = new Set(["sh", "bash", "zsh", "dash", "ksh", "pwsh", "powershell", "cmd"])
const removers = new Set(["rm", "rmdir", "del", "erase", "rd", "remove-item", "ri"])

export function classify(command: string): Verdict {
  return classifyText(command, 0)
}

/** A file path the model wants to read or write directly, as opposed to through a command. */
export function classifyPath(path: string): Verdict {
  return secret(path) ? { level: "confirm", reason: "a file that normally holds secrets" } : { level: "allow" }
}

function classifyText(command: string, depth: number): Verdict {
  const parsed = split(command)
  const verdicts = [
    ...parsed.commands.map((argv) => classifyCommand(argv, depth)),
    ...(parsed.opaque ? [{ level: "confirm" as const, reason: "uses command substitution or quoting this check cannot read" }] : []),
    // A pipe splits the command, so a rule about what is piped into a shell is checked on the whole text.
    ...confirm.filter(([pattern]) => pattern.test(command)).map(([, reason]) => ({ level: "confirm" as const, reason })),
    ...(parsed.words.some(secret) ? [{ level: "confirm" as const, reason: "touches a file that normally holds secrets" }] : []),
  ]
  return verdicts.reduce<Verdict>((worst, next) => (rank[next.level] > rank[worst.level] ? next : worst), { level: "allow" })
}

function classifyCommand(argv: ReadonlyArray<string>, depth: number): Verdict {
  const text = argv.join(" ")
  const denied = deny.find(([pattern]) => pattern.test(text))
  if (denied) return { level: "deny", reason: denied[1] }
  const unwrapped = unwrap(argv)
  const inner = unwrapped.argv
  const name = inner.length ? base(inner[0]!) : ""
  const found: Verdict[] = []
  if (unwrapped.elevated) found.push({ level: "confirm", reason: "runs with elevated rights" })
  if (unwrapped.xargs && removers.has(name)) found.push({ level: "confirm", reason: "deletes files it is given on input" })
  if (shells.has(name)) found.push(shell(name, inner.slice(1), depth))
  if (name === "eval") found.push({ level: "confirm", reason: "runs text built at run time" })
  if (removers.has(name)) found.push(remove(name, inner.slice(1)))
  if (name === "find") found.push(find(inner.slice(1)))
  const asked = confirm.find(([pattern]) => pattern.test(inner.join(" ")))
  if (asked) found.push({ level: "confirm", reason: asked[1] })
  return found.reduce<Verdict>((worst, next) => (rank[next.level] > rank[worst.level] ? next : worst), { level: "allow" })
}

// A shell started with a command string is read the same way as the command it was given.
function shell(name: string, args: ReadonlyArray<string>, depth: number): Verdict {
  const flag = args.findIndex((arg) => /^(-[a-z]*c|-command|-c|\/c|\/k)$/i.test(arg))
  if (args.some((arg) => /^-(e|enc|encodedcommand)$/i.test(arg)))
    return { level: "confirm", reason: "runs an encoded command" }
  if (flag < 0) return { level: "allow" }
  if (depth >= 3) return { level: "confirm", reason: "nests shells too deeply to read" }
  // cmd takes the rest of the line as the command; the others take the next word.
  const inner = name === "cmd" ? args.slice(flag + 1).join(" ") : (args[flag + 1] ?? "")
  return classifyText(inner, depth + 1)
}

function remove(name: string, args: ReadonlyArray<string>): Verdict {
  const windows = name !== "rm" && name !== "rmdir"
  const flags = args.filter((arg) => /^-/.test(arg) || (windows && /^\/[a-z]$/i.test(arg)))
  const targets = args.filter((arg) => !flags.includes(arg))
  const recursive = flags.some((flag) => /^--recursive$|^-recurse$|^\/s$/i.test(flag) || /^-[a-z]*r[a-z]*$/i.test(flag))
  if (!recursive) return { level: "allow" }
  if (targets.some((target) => broad(target))) return { level: "deny", reason: "recursively deletes the root, a drive, the home folder or everything here" }
  return { level: "confirm", reason: "recursive delete" }
}

function find(args: ReadonlyArray<string>): Verdict {
  const deleting = args.includes("-delete") || args.some((arg, at) => arg === "-exec" && removers.has(base(args[at + 1] ?? "")))
  if (!deleting) return { level: "allow" }
  const roots = args.slice(0, args.findIndex((arg) => arg.startsWith("-")) < 0 ? args.length : args.findIndex((arg) => arg.startsWith("-")))
  if (roots.some((root) => broad(root, false))) return { level: "deny", reason: "deletes files under the root, a drive or the home folder" }
  return { level: "confirm", reason: "deletes the files it finds" }
}

// The root, a drive, the home folder, and (for a delete) "everything here" or one level up.
function broad(target: string, here = true) {
  const name = target.replace(/^["']|["']$/g, "")
  if (/^(\/|~|\$HOME|\$env:USERPROFILE|%USERPROFILE%|[a-z]:)([\\/]*\*?)?$/i.test(name)) return true
  return here && /^(\.|\.\.|\*)([\\/]*\*?)?$/.test(name)
}

// Drops what runs another command (sudo, env VAR=x, nohup, ...) to reach the command itself.
function unwrap(argv: ReadonlyArray<string>) {
  const rest = [...argv]
  const state = { elevated: false, xargs: false }
  while (rest.length) {
    const first = base(rest[0]!)
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]!)) rest.shift()
    else if (wrappers.has(first)) {
      if (first === "sudo" || first === "doas") state.elevated = true
      if (first === "xargs") state.xargs = true
      rest.shift()
      // Options of the wrapper, such as `sudo -u me` or `env -i`, come before the command.
      while (rest.length && /^-/.test(rest[0]!)) rest.shift()
    } else break
  }
  return { argv: rest, ...state }
}

/**
 * Splits shell text into simple commands of words, the way a shell would at ; & | newlines and parentheses. It also
 * collects every word, including the targets of `<` and `>`. Text it cannot read with confidence (command
 * substitution, backticks, an open quote) is reported as opaque, so the caller asks instead of guessing.
 */
function split(text: string) {
  const state = { commands: [] as string[][], words: [] as string[], word: "", started: false, quote: "" as "" | "'" | '"', opaque: false }
  const push = () => {
    if (!state.started) return
    state.words.push(state.word)
    state.commands.at(-1)!.push(state.word)
    state.word = ""
    state.started = false
  }
  const end = () => {
    push()
    if (state.commands.at(-1)?.length === 0) return
    state.commands.push([])
  }
  state.commands.push([])
  const chars = [...text]
  chars.forEach((char, at) => {
    if (state.quote) {
      if (char === state.quote) state.quote = ""
      else {
        if (state.quote === '"' && (char === "`" || (char === "$" && chars[at + 1] === "("))) state.opaque = true
        state.word += char
      }
      return
    }
    if (char === "'" || char === '"') {
      state.quote = char
      state.started = true
      return
    }
    if (char === "`" || (char === "$" && chars[at + 1] === "(")) state.opaque = true
    if (/[;&|\n()]/.test(char)) return end()
    if (/[<>\s]/.test(char)) return push()
    state.word += char
    state.started = true
  })
  if (state.quote) state.opaque = true
  push()
  return { commands: state.commands.filter((argv) => argv.length > 0), words: state.words, opaque: state.opaque }
}

function base(word: string) {
  return (word.split(/[\\/]/).at(-1) ?? "").toLowerCase().replace(/\.exe$/, "")
}

function secret(word: string) {
  // `KEY=path` and `--flag=path` carry a path after the equals sign.
  return [word, ...word.split("=").slice(1)].some((part) => {
    const name = part.split(/[\\/]/).at(-1) ?? ""
    return secretName.test(name) && !harmlessName.test(name)
  })
}
