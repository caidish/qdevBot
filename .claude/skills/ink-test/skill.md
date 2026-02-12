---
name: ink-test
description: Use when writing or debugging TUI component tests using ink-testing-library. Provides patterns for rendering components, simulating keyboard input (stdin.write), and verifying terminal output.
---

# Ink Testing — Interactive TUI Test Patterns

## Overview

Write automated tests for Ink (React TUI) components using `ink-testing-library`. Covers:
- Static rendering and output assertion
- Interactive keyboard input simulation via `stdin.write()`
- Keybinding tests (Ctrl+key, arrow keys, Tab, Escape)
- Streaming/debounced content verification

## Core API

```typescript
import { render, cleanup } from "ink-testing-library";
import stripAnsi from "strip-ansi";

const { lastFrame, frames, stdin, rerender, unmount } = render(<MyComponent />);
```

| Method | Purpose |
|--------|---------|
| `lastFrame()` | Get last rendered terminal output as string |
| `frames` | Array of all rendered frames |
| `stdin.write(data)` | Simulate keyboard input |
| `rerender(<New />)` | Re-render with different props |
| `unmount()` | Clean up component |

Always call `cleanup()` in `afterEach`.

## Pattern 1: Static Rendering

Render a component with props and assert on the stripped ANSI output.

```typescript
it("renders text content", () => {
  const { lastFrame } = render(
    React.createElement(MyComponent, { text: "Hello" })
  );
  const output = stripAnsi(lastFrame()!);
  expect(output).toContain("Hello");
});
```

## Pattern 2: Reducer → Render Pipeline

Build state via reducer, then render the component with that state.

```typescript
it("renders interleaved segments", () => {
  let state = tuiReducer(initialState, { type: "STREAM_START" });
  state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Before tool" });
  state = tuiReducer(state, { type: "TOOL_START", toolCallId: "t1", toolName: "bash", args: {} });
  state = tuiReducer(state, { type: "TOOL_END", toolCallId: "t1", result: "ok", isError: false });
  state = tuiReducer(state, { type: "TEXT_DELTA", delta: "After tool" });
  state = tuiReducer(state, { type: "AGENT_END" });

  const msg = state.messages[0] as AssistantMessageData;
  const { lastFrame } = render(
    React.createElement(AssistantMessage, { message: msg })
  );
  const output = stripAnsi(lastFrame()!);

  // Verify chronological order via string positions
  const pos1 = output.indexOf("Before tool");
  const pos2 = output.indexOf("bash");
  const pos3 = output.indexOf("After tool");
  expect(pos1).toBeLessThan(pos2);
  expect(pos2).toBeLessThan(pos3);
});
```

## Pattern 3: Interactive Keyboard Input (stdin.write)

Simulate keyboard input with raw control characters. Create a test harness component that uses `useInput` to handle the keybinding, then use `stdin.write()` to trigger it.

### Control Character Reference

| Key | stdin.write() | Hex |
|-----|--------------|-----|
| Ctrl+A | `'\x01'` | 0x01 |
| Ctrl+C | `'\x03'` | 0x03 |
| Ctrl+D | `'\x04'` | 0x04 |
| Ctrl+I (Tab) | `'\x09'` or `'\t'` | 0x09 |
| Ctrl+L | `'\x0C'` | 0x0C |
| Ctrl+Q | `'\x11'` | 0x11 |
| Ctrl+S | `'\x13'` | 0x13 |
| Ctrl+T | `'\x14'` | 0x14 |
| Ctrl+W | `'\x17'` | 0x17 |
| Enter | `'\r'` | 0x0D |
| Escape | `'\x1B'` | 0x1B |
| Tab | `'\t'` | 0x09 |
| Backspace | `'\x7F'` | 0x7F |
| Arrow Up | `'\x1B[A'` | ESC [ A |
| Arrow Down | `'\x1B[B'` | ESC [ B |
| Arrow Right | `'\x1B[C'` | ESC [ C |
| Arrow Left | `'\x1B[D'` | ESC [ D |
| Delete | `'\x1B[3~'` | ESC [ 3 ~ |
| Home | `'\x1B[H'` | ESC [ H |
| End | `'\x1B[F'` | ESC [ F |
| Page Up | `'\x1B[5~'` | ESC [ 5 ~ |
| Page Down | `'\x1B[6~'` | ESC [ 6 ~ |
| Shift+Tab | `'\x1B[Z'` | ESC [ Z |

**Formula**: Ctrl+letter = `String.fromCharCode(letter.charCodeAt(0) - 64)` (A=1, B=2, ..., Z=26)

### Harness Pattern

When testing a keybinding handled by `App.tsx`, create a minimal harness component that mimics just the `useInput` handler:

```typescript
import { useInput } from "ink";

function MyHarness({ message }: { message: AssistantMessageData }) {
  const [expanded, setExpanded] = useState(false);
  useInput((_input, key) => {
    if (key.ctrl && _input === "t") {
      setExpanded((prev) => !prev);
    }
  });
  return (
    <Box flexDirection="column">
      <Text>{expanded ? "EXPANDED" : "COMPACT"}</Text>
      <AssistantMessage message={message} toolDetailExpanded={expanded} />
    </Box>
  );
}
```

### Interactive Test

```typescript
it("Ctrl+T toggles tool detail", async () => {
  const msg = buildMessageWithTool(); // via reducer
  const { lastFrame, stdin } = render(
    React.createElement(MyHarness, { message: msg })
  );

  // Initial: compact
  expect(stripAnsi(lastFrame()!)).toContain("COMPACT");
  expect(stripAnsi(lastFrame()!)).not.toContain("file1"); // result hidden

  // Simulate Ctrl+T
  stdin.write("\x14");
  await new Promise((r) => setTimeout(r, 50));

  // After toggle: expanded
  expect(stripAnsi(lastFrame()!)).toContain("EXPANDED");
  expect(stripAnsi(lastFrame()!)).toContain("file1"); // result shown

  // Toggle back
  stdin.write("\x14");
  await new Promise((r) => setTimeout(r, 50));
  expect(stripAnsi(lastFrame()!)).toContain("COMPACT");
});
```

**Important**: Add `await new Promise((r) => setTimeout(r, 50))` after `stdin.write()` to allow React to process the state update before reading `lastFrame()`.

## Pattern 4: Verifying Output Order

Check that content blocks appear in the correct position in the rendered output:

```typescript
const output = stripAnsi(lastFrame()!);
const positions = [
  output.indexOf("First block"),
  output.indexOf("Second block"),
  output.indexOf("Third block"),
];
// All found
for (const p of positions) expect(p).toBeGreaterThan(-1);
// Strictly ascending
for (let i = 1; i < positions.length; i++) {
  expect(positions[i]).toBeGreaterThan(positions[i - 1]);
}
```

## Pattern 5: Testing Streaming States

For debounced/streaming content, use `isStreaming` flags and check placeholder behavior:

```typescript
it("shows placeholder when empty and streaming", () => {
  const msg: AssistantMessageData = {
    id: "s1", role: "assistant",
    segments: [], textChunks: [], thinkingChunks: [], tools: [],
    isStreaming: true,
  };
  const { lastFrame } = render(
    React.createElement(AssistantMessage, { message: msg })
  );
  expect(stripAnsi(lastFrame()!)).toContain("...");
});
```

## Rules

- Always `stripAnsi()` before string assertions — rendered output contains ANSI escape codes
- Always `cleanup()` in `afterEach` to prevent Ink instance leaks
- Use `React.createElement()` (not JSX) in `.ts` test files; JSX requires `.tsx`
- For `useInput` tests, the test file MUST be `.tsx` and import `useInput` from `ink`
- After `stdin.write()`, always `await` a small delay (50ms) before asserting
- Build state via the reducer when possible — don't manually construct `AssistantMessageData` unless testing a specific static scenario
