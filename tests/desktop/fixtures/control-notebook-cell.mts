import assert from "node:assert/strict";
import type { Page } from "playwright";

export async function selectControlNotebookCell(page: Page): Promise<() => Promise<void>> {
  const cells = page.locator(".jp-Notebook .jp-Cell");
  const firstCell = cells.first();
  await firstCell.waitFor({ state: "visible", timeout: 60_000 });
  await page.locator('.jp-Notebook-ExecutionIndicator[data-status="idle"]').first()
    .waitFor({ state: "attached", timeout: 60_000 });
  await firstCell.click();

  const originalCellCount = await cells.count();
  assert.ok(originalCellCount > 0, "the control notebook must contain a selectable cell");
  await page.locator('.jp-NotebookPanel-toolbar [data-jp-item-name="insert"]').click();
  await page.waitForFunction(
    (expected) => document.querySelectorAll(".jp-Notebook .jp-Cell").length === expected,
    originalCellCount + 1,
    { timeout: 15_000 },
  );

  const marker = "# qdevbot exact frontend readiness marker";
  const activeCellSnapshot = page.waitForEvent("console", {
    predicate: (message) => message.text().includes(`MCP Active Cell Bridge: Sent snapshot (${marker.length} chars)`),
    timeout: 30_000,
  });
  const insertedCell = cells.nth(originalCellCount);
  const insertedEditor = insertedCell.locator(".cm-content");
  await insertedEditor.click();
  await insertedEditor.fill(marker);
  await activeCellSnapshot;

  return async () => {
    const fileChangedDialog = page.getByRole("dialog", { name: /^File Changed / });
    let reverted = false;
    await page.addLocatorHandler(fileChangedDialog, async (dialog) => {
      await dialog.getByRole("button", { name: "Revert", exact: true }).click();
      reverted = true;
    });
    const markerCell = cells.filter({ hasText: marker });
    const restoreOriginalSelection = async (): Promise<void> => {
      // After a Revert the notebook shows the disk copy, and JupyterLab
      // autosaves every second, so that copy can already hold the marker
      // (#88). A Revert reload can also still be in flight, and deleting the
      // marker can raise another File Changed dialog. Act only on a page that
      // has stopped changing; hover so the dialog handler runs (waitForFunction
      // never runs it); exit only when the original cells remain and the
      // marker is gone, so a wrong-cell delete fails loudly.
      const deadline = Date.now() + 60_000;
      let last = "";
      for (;;) {
        await cells.first().hover({ timeout: 15_000 });
        const state = `${await cells.count()}/${await markerCell.count()}`;
        assert.ok(Date.now() < deadline, `control notebook did not settle to ${originalCellCount}/0 (cells/markers): ${state}`);
        if (state !== last) {
          last = state;
          await page.waitForTimeout(1_000);
          continue;
        }
        if (state === `${originalCellCount}/0`) break;
        if (state === `${originalCellCount + 1}/1`) {
          await markerCell.click({ timeout: 15_000 });
          await page.keyboard.press("Escape");
          await page.waitForFunction(
            (text) => Array.from(document.querySelectorAll(".jp-Notebook .jp-Cell")).some((cell) =>
              Boolean(cell.textContent?.includes(text)) &&
              (cell.classList.contains("jp-mod-active") || cell.classList.contains("jp-mod-selected"))),
            marker,
            { timeout: 15_000 },
          );
          await page.keyboard.press("d");
          await page.keyboard.press("d");
          last = "";
        } else {
          await page.waitForTimeout(1_000);
        }
      }
      await cells.first().click();
    };
    try {
      // Keep the marker active until the kernel receives its Comm snapshot.
      await cells.first().hover({ timeout: 15_000 });
      if (reverted) {
        await restoreOriginalSelection();
        return;
      }
      if (await cells.count() !== originalCellCount) {
        try {
          await insertedCell.click({ timeout: 15_000 });
        } catch (error) {
          // Revert removes the marker while Playwright is retrying its click.
          if (!reverted) throw error;
        }
      }
      if (reverted) {
        await restoreOriginalSelection();
        return;
      }
      // Let a newly arrived dialog run its handler before sending shortcuts.
      await cells.first().hover({ timeout: 15_000 });
      if (reverted) {
        await restoreOriginalSelection();
        return;
      }
      if (await cells.count() !== originalCellCount) {
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          (index) => {
            const cell = document.querySelectorAll(".jp-Notebook .jp-Cell")[index];
            return Boolean(cell?.classList.contains("jp-mod-active") || cell?.classList.contains("jp-mod-selected"));
          },
          originalCellCount,
          { timeout: 15_000 },
        );
        await page.keyboard.press("d");
        await page.keyboard.press("d");
      }
      await cells.first().click({ timeout: 15_000 });
      await restoreOriginalSelection();
    } finally {
      await page.removeLocatorHandler(fileChangedDialog);
    }
  };
}
