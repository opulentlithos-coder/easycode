import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { ClaudeIO } from "@opencode/core/plugin/provider/claude-agent/claude/io"

describe("ClaudeIO.executable", () => {
  test("returns nothing when claude was not found, and a plain executable unchanged", () => {
    expect(ClaudeIO.executable(undefined)).toBeUndefined()
    expect(ClaudeIO.executable(null)).toBeUndefined()
    expect(ClaudeIO.executable("/usr/bin/claude")).toBe("/usr/bin/claude")
  })

  test("swaps npm's claude.cmd shim for the claude.exe beside it, and keeps the shim when there is none", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "claude-shim-"))
    try {
      const shim = path.join(dir, "claude.CMD")
      expect(ClaudeIO.executable(shim)).toBe(shim)
      const bin = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin")
      await fs.mkdir(bin, { recursive: true })
      await fs.writeFile(path.join(bin, "claude.exe"), "")
      expect(ClaudeIO.executable(shim)).toBe(path.join(bin, "claude.exe"))
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
