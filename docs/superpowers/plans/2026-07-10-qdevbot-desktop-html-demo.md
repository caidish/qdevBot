# QDevBot Desktop HTML Demo Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a self-contained interactive HTML prototype that demonstrates the approved QDevBot Desktop active-Experiment workspace.

**Architecture:** One static HTML file contains the visual system, semantic markup, and small vanilla-JavaScript interactions. One Node test reads the file and verifies the required product surfaces and interaction hooks without adding runtime dependencies.

**Tech Stack:** HTML5, CSS, vanilla JavaScript, Node.js built-in `node:test` and `node:fs`.

## Global Constraints

- Create the demo on the `qdevbot-desktop` branch only.
- Do not modify QDevBot harness, Agent, InstrMCP, or production TypeScript code.
- Use the approved Agent-left / Notebook-right workspace model.
- Include Project -> Experiment -> Session navigation, compact notebook cards, Instrument List, Real-time Measurement Dashboard, and explicit runtime status.
- Keep the demo dependency-free and directly openable in a browser.

---

### Task 1: Create the interactive prototype and structural test

**Files:**
- Create: `demo/qdevbot-desktop/index.html`
- Create: `tests/demo/test-qdevbot-desktop-demo.mjs`

**Interfaces:**
- Consumes: no runtime services or imported files.
- Produces: an interactive local document at `demo/qdevbot-desktop/index.html`.
- Produces: a Node test runnable with `node --test tests/demo/test-qdevbot-desktop-demo.mjs`.

- [x] **Step 1: Write the failing structural test**

```js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../../demo/qdevbot-desktop/index.html", import.meta.url), "utf8");

test("desktop demo exposes the approved experiment surfaces", () => {
  for (const marker of [
    'id="project-manager"',
    'id="agent-pane"',
    'id="notebook-pane"',
    'id="instrument-window"',
    'id="dashboard-window"',
    'Project',
    'Experiment',
    'Session',
  ]) {
    assert.match(html, new RegExp(marker));
  }
});
```

- [x] **Step 2: Run the test to verify it fails**

Run: `node --test tests/demo/test-qdevbot-desktop-demo.mjs`

Expected: FAIL because `demo/qdevbot-desktop/index.html` does not exist.

- [x] **Step 3: Implement the prototype**

Create `demo/qdevbot-desktop/index.html` with:

```html
<main class="app-shell">
  <aside id="project-manager"></aside>
  <section id="agent-pane"></section>
  <section id="notebook-pane"></section>
  <aside id="instrument-window" hidden></aside>
  <aside id="dashboard-window" hidden></aside>
</main>
```

Use CSS variables, responsive grid layout, compact notebook cards, a working notebook-focus toggle, Session selection, a floating Instrument List toggle, a floating live dashboard toggle, and mock live metric updates. Keep the page self-contained and load no remote assets.

- [x] **Step 4: Run the structural test to verify it passes**

Run: `node --test tests/demo/test-qdevbot-desktop-demo.mjs`

Expected: PASS with one passing test.

- [x] **Step 5: Run static checks and visual QA**

Run: `node --check <(sed -n '/<script>/,/<\\/script>/p' demo/qdevbot-desktop/index.html | sed '1d;$d')`

Expected: exit code 0.

Open `demo/qdevbot-desktop/index.html` in a browser and verify that the panels, floating windows, notebook-focus toggle, Session selection, and status updates render without clipping.

- [x] **Step 6: Commit**

```bash
git add demo/qdevbot-desktop/index.html tests/demo/test-qdevbot-desktop-demo.mjs docs/superpowers/plans/2026-07-10-qdevbot-desktop-html-demo.md
git commit -m "feat: add qdevbot desktop html demo"
```
