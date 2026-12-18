export * as LocalAgentGuard from "./guard.js"

/** Stops the same failing command from being run again and again. */
export function create(limit = 3) {
  const failures = new Map<string, number>()
  const key = (command: string) => command.trim().replace(/\s+/g, " ")
  return {
    /** True when this exact command already failed `limit` times in a row. */
    blocked: (command: string) => (failures.get(key(command)) ?? 0) >= limit,
    /** A success clears the count, so the same command may be used again after the cause was fixed. */
    record: (command: string, ok: boolean) => {
      if (ok) return failures.delete(key(command))
      return failures.set(key(command), (failures.get(key(command)) ?? 0) + 1)
    },
    failures: (command: string) => failures.get(key(command)) ?? 0,
    reset: () => failures.clear(),
  }
}
export type Guard = ReturnType<typeof create>
