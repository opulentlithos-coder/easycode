export * as LocalAgentPolicy from "./policy.js"

export type Level = "allow" | "confirm" | "deny"
export type Verdict = { readonly level: Level; readonly reason?: string }

// Commands no model should run. They destroy the machine or the whole home folder.
const deny: ReadonlyArray<readonly [RegExp, string]> = [
  [/\brm\s+-[a-z]*[rf][a-z]*\s+(-[a-z]+\s+)*(--no-preserve-root\s+)?(\/|~|\$HOME|\*)(\s|$)/i, "recursive delete of the root, home or everything"],
  [/\bRemove-Item\b[^\n]*-Recurse[^\n]*\s(['"]?[a-z]:\\?['"]?|~|\$HOME|\$env:USERPROFILE)(\s|$)/i, "recursive delete of a drive or home folder"],
  [/\b(del|rd|rmdir)\b[^\n]*\/s[^\n]*\s['"]?[a-z]:\\?['"]?(\s|$)/i, "recursive delete of a drive"],
  [/\bmkfs(\.\w+)?\b/i, "formats a disk"],
  [/\bformat(\.com)?\s+[a-z]:/i, "formats a disk"],
  [/\bdd\b[^\n]*\bof=\/dev\//i, "writes straight to a disk device"],
  [/:\(\)\s*\{\s*:\|:&\s*\};:/, "fork bomb"],
  [/\b(shutdown|poweroff|halt)\b(\s|$)/i, "turns the machine off"],
  [/\bStop-Computer\b|\bRestart-Computer\b/i, "turns the machine off"],
]

// Commands that may be right, but only the user decides.
const confirm: ReadonlyArray<readonly [RegExp, string]> = [
  [/\brm\s+-[a-z]*[rf]/i, "recursive or forced delete"],
  [/\bRemove-Item\b[^\n]*-Recurse/i, "recursive delete"],
  [/\b(del|erase)\b[^\n]*\/[sq]/i, "recursive or quiet delete"],
  [/\bgit\s+push\b/i, "publishes commits"],
  [/\bgit\s+reset\s+--hard\b/i, "throws away uncommitted changes"],
  [/\bgit\s+clean\s+-[a-z]*f/i, "deletes untracked files"],
  [/\bgit\s+checkout\s+(--\s+)?\.(\s|$)/i, "throws away uncommitted changes"],
  [/\b(curl|wget|iwr|Invoke-WebRequest)\b[^\n]*\|\s*(sh|bash|iex|Invoke-Expression)\b/i, "runs a downloaded script"],
  [/\bsudo\b/i, "runs with elevated rights"],
  [/-Verb\s+RunAs\b/i, "runs with administrator rights"],
  [/\b(npm|bun|pnpm|yarn)\s+publish\b/i, "publishes a package"],
  [/\bchmod\s+-R\b|\bchown\s+-R\b/i, "changes permissions recursively"],
  [/\bSet-ExecutionPolicy\b/i, "changes the machine's script policy"],
  [/\breg(\.exe)?\s+(add|delete|import)\b/i, "edits the registry"],
  [/\b(taskkill|pkill|killall)\b|\bkill\s+-9\b|\bStop-Process\b/i, "stops processes"],
  [/\b(setx|\[Environment\]::SetEnvironmentVariable)\b/i, "changes environment variables for good"],
]

// A file that normally holds secrets. Reading it needs the user's yes, because the text goes into the model's context.
const secretFile = /(^|[\\/\s'"=])(\.env(\.[\w-]+)?|id_(rsa|ed25519|ecdsa)|[\w.-]+\.(pem|key|pfx|p12)|credentials(\.json)?|\.npmrc|\.netrc)(['"\s]|$)/i

export function classify(command: string): Verdict {
  const hit = (list: ReadonlyArray<readonly [RegExp, string]>) => list.find(([pattern]) => pattern.test(command))
  const denied = hit(deny)
  if (denied) return { level: "deny", reason: denied[1] }
  const asked = hit(confirm)
  if (asked) return { level: "confirm", reason: asked[1] }
  if (secretFile.test(command)) return { level: "confirm", reason: "touches a file that normally holds secrets" }
  return { level: "allow" }
}

/** A file path the model wants to read or write directly, as opposed to through a command. */
export function classifyPath(path: string): Verdict {
  return secretFile.test(` ${path} `) ? { level: "confirm", reason: "a file that normally holds secrets" } : { level: "allow" }
}
