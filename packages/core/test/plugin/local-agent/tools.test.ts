import { describe, expect, test } from "bun:test"
import { LocalAgentTools } from "@opencode/core/plugin/local-agent/tools"

const known = new Set(["read", "edit", "write", "shell", "execute", "glob"])

describe("tool names", () => {
  test("leaked channel text is cut off the name", () => {
    expect(LocalAgentTools.clean("read<|channel|>commentary", known)).toBe("read")
    expect(LocalAgentTools.clean("execute<|channel|>commentary", known)).toBe("execute")
    expect(LocalAgentTools.clean("shell<|channel|>json", known)).toBe("shell")
    expect(LocalAgentTools.clean("write<|channel|>commentary=json", known)).toBe("write")
    expect(LocalAgentTools.clean("shell__channel__commentary", known)).toBe("shell")
    expect(LocalAgentTools.clean("shell?><commentary", known)).toBe("shell")
    expect(LocalAgentTools.clean("edit__channel__commentary<|channel|>commentary", known)).toBe("edit")
  })

  test("a trailing json or commentary is cut only when it leaves a real tool", () => {
    expect(LocalAgentTools.clean("readjson", known)).toBe("read")
    expect(LocalAgentTools.clean("editcommentary", known)).toBe("edit")
    expect(LocalAgentTools.clean("searchjson", known)).toBe("searchjson")
  })

  test("a real tool and a name that leads nowhere come back unchanged", () => {
    expect(LocalAgentTools.clean("glob", known)).toBe("glob")
    expect(LocalAgentTools.clean("nothing<|channel|>commentary", known)).toBe("nothing<|channel|>commentary")
    expect(LocalAgentTools.clean("", known)).toBe("")
  })

  test("a tool that really ends in json is not cut", () => {
    expect(LocalAgentTools.clean("tojson", new Set(["tojson", "to"]))).toBe("tojson")
  })

  test("advice for search points to the shell and read, not to tools that are not offered", () => {
    expect(LocalAgentTools.advice("search", "win32")).toContain("Get-ChildItem")
    expect(LocalAgentTools.advice("search", "linux")).toContain("find .")
    expect(LocalAgentTools.advice("search", "linux")).not.toContain("glob\`")
    expect(LocalAgentTools.advice("read", "linux")).toBeUndefined()
    expect(LocalAgentTools.advice("constructor", "linux")).toBeUndefined()
  })

  test("the guide names the tools the session has, and says search, glob and grep are missing when they are not offered", () => {
    const text = LocalAgentTools.guide(new Set(["execute", "question"]), new Set(["shell", "read", "edit", "write", "glob"]))
    expect(text).toContain("tools.shell(")
    expect(text).toContain("tools.edit(")
    expect(text).not.toContain("tools.websearch(")
    expect(text).toContain("There is no search, glob, grep tool")
  })

  test("a tool that is offered at the top level is not called missing, and with no execute there is no guide", () => {
    expect(LocalAgentTools.guide(new Set(["execute", "glob", "grep", "search"]), new Set(["shell"]))).not.toContain("There is no")
    expect(LocalAgentTools.guide(new Set(["read", "shell"]), new Set(["read", "shell"]))).toBeUndefined()
  })
})
