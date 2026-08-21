import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "../support/native-app.js";

// Temporary probe, not an oracle. Eighteen suites stall looking for
// `tutorial-phase`, and the captured page is sitting on Settings with empty
// model-provider fields. The Tutorial needs a provider to run its Agent turn,
// so the question is whether the release model fixture reaches the packaged
// app. This reports what each side believes without spending a package cycle.
test("PROBE: does the packaged app see the release model provider", async ({ qdevbotWebview, releaseHome, releaseModel }) => {
  const say = (line: string) => console.log(`[probe] ${line}`);

  say(`releaseModel fixture: ${releaseModel ? "started" : "NULL — the fixture did not start"}`);
  const configPath = join(releaseHome, ".qdevbot", "config", "model.json");
  say(`model.json on disk: ${existsSync(configPath)}`);
  if (existsSync(configPath)) {
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    say(`  defaultModel: ${config.defaultModel}`);
    say(`  providers: ${Object.keys(config.providers ?? {}).join(", ") || "(none)"}`);
  }

  // What the app itself believes, read from its own Settings surface.
  const openSettings = qdevbotWebview.getByTestId("action-settings");
  if (await openSettings.isVisible().catch(() => false)) {
    await openSettings.click();
  }
  for (const id of ["settings-default-model", "settings-provider-list", "model-provider-summary"]) {
    const locator = qdevbotWebview.getByTestId(id);
    const count = await locator.count();
    say(`${id}: count=${count}${count ? ` text=${JSON.stringify((await locator.first().innerText()).slice(0, 120))}` : ""}`);
  }
  const body = (await qdevbotWebview.locator("body").innerText()).replace(/\s+/g, " ");
  const provider = /Model providers(.{0,260})/.exec(body);
  say(`Settings copy near "Model providers": ${provider ? provider[1] : "<not on this screen>"}`);

  // And whether the Tutorial itself reports a reason.
  const back = qdevbotWebview.getByTestId("nav-back");
  if (await back.isVisible().catch(() => false)) await back.click();
  const tutorial = qdevbotWebview.getByTestId("action-tutorial");
  if (await tutorial.isVisible().catch(() => false)) {
    await tutorial.click();
    const run = qdevbotWebview.getByTestId("run-tutorial-button");
    if (await run.isVisible().catch(() => false)) {
      await run.click();
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      for (const id of ["tutorial-guide", "tutorial-phase", "tutorial-error", "toast-error"]) {
        const locator = qdevbotWebview.getByTestId(id);
        const count = await locator.count();
        say(`${id}: count=${count}${count ? ` text=${JSON.stringify((await locator.first().innerText()).slice(0, 200))}` : ""}`);
      }
    } else say("run-tutorial-button never became visible");
  } else say("action-tutorial is not visible");
});
