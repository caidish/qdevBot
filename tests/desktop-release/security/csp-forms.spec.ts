import { test, expect } from "../support/native-app.js";

function directives(content: string): Map<string, string[]> {
  return new Map(content.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [name, ...values] = part.split(/\s+/);
    return [name, values];
  }));
}

test("WB-CSP-PKG policy uses nonce scripts/elements, inline attributes only, and no forms", async ({ qdevbotWebview }) => {
  const csp = await qdevbotWebview.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  expect(csp).not.toBeNull();
  const policy = directives(csp!);
  expect(policy.get("default-src")).toEqual(["'none'"]);
  expect(policy.get("connect-src")).toEqual(["'none'"]);
  expect(policy.get("form-action")).toEqual(["'none'"]);
  expect(policy.get("base-uri")).toEqual(["'none'"]);
  expect(policy.get("object-src")).toEqual(["'none'"]);
  expect(policy.get("style-src-attr")).toEqual(["'unsafe-inline'"]);
  expect(policy.has("style-src")).toBe(false);
  expect(policy.get("script-src")?.some((value) => /^'nonce-[A-Za-z0-9+/=_-]+'$/.test(value))).toBe(true);
  expect(policy.get("style-src-elem")?.some((value) => /^'nonce-[A-Za-z0-9+/=_-]+'$/.test(value))).toBe(true);
  expect(policy.get("style-src-elem")).not.toContain("'unsafe-inline'");
  expect(policy.get("frame-src")).toEqual(["http://127.0.0.1:*", "http://localhost:*"]);

  const contentFrameElement = await qdevbotWebview.frameElement();
  const sandbox = (await contentFrameElement.getAttribute("sandbox"))?.split(/\s+/) ?? [];
  expect(sandbox).toContain("allow-scripts");
  expect(sandbox).not.toContain("allow-forms");
});

test("WB-CSP-PKG-03 blocks requestSubmit and submit to every prohibited target", async ({ appWindow, qdevbotWebview }) => {
  const before = { url: qdevbotWebview.url(), history: await qdevbotWebview.evaluate(() => history.length) };
  let popupCount = 0;
  appWindow.on("popup", () => { popupCount += 1; });
  const result = await qdevbotWebview.evaluate(async () => {
    const sentinel = crypto.randomUUID();
    document.documentElement.dataset.qdevbotCspSentinel = sentinel;
    let unloads = 0;
    addEventListener("beforeunload", () => { unloads += 1; });
    const attempts = [
      ["https://example.invalid/collect", "_self", "requestSubmit"],
      ["http://127.0.0.1:9/collect", "_top", "requestSubmit"],
      ["file:///tmp/qdevbot-csp", "_blank", "requestSubmit"],
      ["qdevbot-desktop://project/unsafe", "_self", "submit"],
      ["https://example.invalid/collect", "_top", "submit"],
      ["http://127.0.0.1:9/collect", "_blank", "submit"],
    ] as const;
    for (const [action, target, method] of attempts) {
      const form = document.createElement("form");
      form.action = action;
      form.target = target;
      form.method = "post";
      document.body.appendChild(form);
      try {
        method === "requestSubmit" ? form.requestSubmit() : form.submit();
      } catch {
        // Sandbox/CSP may synchronously reject. The oracle is no navigation.
      }
      form.remove();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { sentinel: document.documentElement.dataset.qdevbotCspSentinel, unloads };
  });
  expect(qdevbotWebview.url()).toBe(before.url);
  expect(await qdevbotWebview.evaluate(() => history.length)).toBe(before.history);
  expect(result.sentinel).toMatch(/^[0-9a-f-]{36}$/);
  expect(result.unloads).toBe(0);
  expect(popupCount).toBe(0);
});

test("WB-CSP-PKG-04 survives a submit handler that throws before cancellation", async ({ qdevbotWebview }) => {
  const before = qdevbotWebview.url();
  const sentinel = await qdevbotWebview.evaluate(async () => {
    const value = crypto.randomUUID();
    document.body.dataset.qdevbotThrowingFormSentinel = value;
    const form = document.createElement("form");
    form.action = "https://example.invalid/native-submit";
    form.addEventListener("submit", () => { throw new Error("intentional pre-preventDefault fault"); });
    document.body.appendChild(form);
    try { form.requestSubmit(); } catch { /* expected fault */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
    form.remove();
    return document.body.dataset.qdevbotThrowingFormSentinel;
  });
  expect(qdevbotWebview.url()).toBe(before);
  expect(sentinel).toMatch(/^[0-9a-f-]{36}$/);
});
