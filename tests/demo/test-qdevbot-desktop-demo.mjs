import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(
  new URL("../../demo/qdevbot-desktop/index.html", import.meta.url),
  "utf8",
);

test("desktop demo exposes the approved experiment surfaces", () => {
  for (const marker of [
    'id="project-manager"',
    'id="agent-pane"',
    'id="notebook-pane"',
    'id="instrument-window"',
    'id="dashboard-window"',
    "Project",
    "Experiment",
    "Session",
  ]) {
    assert.match(html, new RegExp(marker, "i"));
  }
});

test("instrument window leaves the notebook expansion header unobstructed", () => {
  assert.match(html, /#instrument-window\s*\{[\s\S]*?top:\s*140px;/);
});

test("floating instrument and dashboard windows expose drag handles", () => {
  assert.match(html, /id="instrument-window"[^>]*data-draggable/);
  assert.match(html, /id="dashboard-window"[^>]*data-draggable/);
  assert.match(html, /windowElement\.addEventListener\("pointerdown"/);
});

test("desktop shell keeps controls inside the viewport", () => {
  assert.match(html, /body\s*\{[\s\S]*?(?:^|[;{])\s*height:\s*100vh;[\s\S]*?overflow:\s*hidden;/m);
  assert.match(html, /\.app-shell\s*\{\s*height:\s*100vh;/);
  assert.match(html, /#agent-pane\s*\{[\s\S]*?min-height:\s*0;/);
});
