export * as HybridAdmin from "./admin.js"

import path from "path"

export interface Result {
  /** "declined": the user refused the Windows prompt, or the elevated script never finished. */
  readonly status: "done" | "failed" | "declined"
  readonly output: string
  readonly exitCode: number
  /** Where the script, its output and the PATH backups are. */
  readonly directory: string
}

const TIMEOUT = 5 * 60 * 1000
const BOM = "﻿"

const quote = (text: string) => `'${text.replaceAll("'", "''")}'`
// PowerShell takes forward slashes, and they survive every layer of quoting.
const slash = (text: string) => text.replaceAll("\\", "/")

/**
 * The script that runs elevated around the model's command. It saves the machine and user PATH first, runs the command,
 * and puts a saved PATH back when it came out empty or much shorter, so a bad value can't wipe it.
 */
export function wrapper(directory: string) {
  const dir = quote(slash(directory))
  const guard = (scope: string, old: string, label: string) =>
    `$new${scope} = [Environment]::GetEnvironmentVariable('Path','${scope}'); if ($${old} -and (-not $new${scope} -or $new${scope}.Length -lt $${old}.Length / 2)) { [Environment]::SetEnvironmentVariable('Path',$${old},'${scope}'); Add-Content -LiteralPath "$dir/output.txt" '${label}' }`
  return (
    BOM +
    [
      `$dir = ${dir}`,
      `$oldMachine = [Environment]::GetEnvironmentVariable('Path','Machine')`,
      `$oldUser = [Environment]::GetEnvironmentVariable('Path','User')`,
      `Set-Content -LiteralPath "$dir/machine-path-backup.txt" -Value $oldMachine`,
      `Set-Content -LiteralPath "$dir/user-path-backup.txt" -Value $oldUser`,
      `$exit = 0`,
      `try { & "$dir/command.ps1" *>&1 | Out-String -Width 200 | Set-Content -LiteralPath "$dir/output.txt"; if ($LASTEXITCODE) { $exit = $LASTEXITCODE } } catch { $exit = 1; ($_ | Out-String) | Set-Content -LiteralPath "$dir/output.txt" }`,
      `if (-not (Test-Path -LiteralPath "$dir/output.txt")) { Set-Content -LiteralPath "$dir/output.txt" '' }`,
      guard("Machine", "oldMachine", "NOTE: the machine PATH came out empty or much shorter, so the backup was restored."),
      guard("User", "oldUser", "NOTE: the user PATH came out empty or much shorter, so the backup was restored."),
      `Set-Content -LiteralPath "$dir/exit.txt" $exit`,
    ].join("\n")
  )
}

/** Runs `command` (PowerShell) with administrator rights; Windows shows its own prompt, which the user can refuse. */
export async function run(command: string, directory: string): Promise<Result> {
  await Bun.write(path.join(directory, "command.ps1"), BOM + command)
  await Bun.write(path.join(directory, "wrapper.ps1"), wrapper(directory))
  const launch = `Start-Process powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${quote(slash(path.join(directory, "wrapper.ps1")))}`
  const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", launch], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), TIMEOUT)
  const [, error] = await Promise.all([child.exited, new Response(child.stderr).text()])
  clearTimeout(timer)
  const exit = Bun.file(path.join(directory, "exit.txt"))
  if (!(await exit.exists())) return { status: "declined", output: error.trim(), exitCode: 1, directory }
  const exitCode = Number.parseInt((await exit.text()).trim(), 10)
  const output = await Bun.file(path.join(directory, "output.txt")).text()
  return { status: exitCode === 0 ? "done" : "failed", output: output.replace(/^﻿/, "").trim(), exitCode, directory }
}
