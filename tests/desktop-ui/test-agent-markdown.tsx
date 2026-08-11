// @vitest-environment jsdom

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MarkdownText } from "../../desktop/webview/src/features/agent/MarkdownText";

afterEach(() => cleanup());

describe("Agent Markdown and LaTeX", () => {
  it("renders physics prose, tables, code, and inline/display equations", () => {
    const { container } = render(
      <MarkdownText text={[
        "**Result:** $I = V/R$",
        "",
        "| Gate | Current |",
        "| --- | --- |",
        "| 10 mV | `2 nA` |",
        "",
        "$$\\Delta E = g \\mu_B B$$",
      ].join("\n")} />,
    );

    expect(screen.getByText("Result:").tagName).toBe("STRONG");
    expect(screen.getByRole("table").textContent).toContain("10 mV");
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(container.querySelector("code")?.textContent).toBe("2 nA");
  });

  it("escapes raw HTML and refuses active or embedded content", () => {
    const { container } = render(
      <MarkdownText text={'<img src=x onerror="alert(1)"> [bad](javascript:alert(1)) ![tracker](https://example.test/a.png)'} />,
    );

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("<img src=x");
    expect(container.textContent).toContain("bad");
    expect(container.textContent).toContain("tracker");
  });
});
