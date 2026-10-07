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
    const restoreOriginalSelection = async (): Promise<void> => {
      // After a Revert the notebook reloads from disk; on a slow runner that
      // reload can outlast 15 s. If this still times out, see issue #88.
      await page.waitForFunction(
        (expected) => document.querySelectorAll(".jp-Notebook .jp-Cell").length === expected,
        originalCellCount,
        { timeout: 60_000 },
      );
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
