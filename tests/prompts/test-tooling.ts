import { describe, expect, it } from "vitest";
import { buildToolingSection } from "../../src/prompts/sections/tooling.js";
import { PromptMode } from "../../src/prompts/types.js";

describe("buildToolingSection measurement ergonomics", () => {
  it("directs short bounded measurements to execute without delegation ceremony", () => {
    const section = buildToolingSection({
      mode: PromptMode.Full,
      workspaceDir: "/tmp/workspace",
      activeTools: ["read"],
      mcpToolNames: [],
      hasDelegate: true,
    });

    expect(section).toContain("Execute short bounded measurements directly");
    expect(section).toContain("do not delegate or create a durable plan");
    expect(section).toContain("Do not create a todo list for a short bounded measurement");
  });
});
