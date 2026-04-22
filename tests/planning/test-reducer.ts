import { describe, it, expect } from "vitest";
import { tuiReducer, initialState } from "../../src/tui/reducer.js";

describe("TUI reducer — planning state", () => {
  it("initial state has empty todos and panel expanded", () => {
    expect(initialState.todos).toEqual([]);
    expect(initialState.panelCollapsed).toBe(false);
  });

  it("TODOS_UPDATED stores the full todos array", () => {
    const state = tuiReducer(initialState, {
      type: "TODOS_UPDATED",
      todos: [
        { content: "A", status: "pending" },
        { content: "B", status: "in_progress" },
        { content: "C", status: "completed" },
      ],
    });
    expect(state.todos).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "in_progress" },
      { content: "C", status: "completed" },
    ]);
  });

  it("PANEL_TOGGLED flips panelCollapsed", () => {
    const a = tuiReducer(initialState, { type: "PANEL_TOGGLED" });
    expect(a.panelCollapsed).toBe(true);
    const b = tuiReducer(a, { type: "PANEL_TOGGLED" });
    expect(b.panelCollapsed).toBe(false);
  });
});
