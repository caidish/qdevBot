/**
 * NB-URL-* unit tests for JupyterLab URL construction: token preservation,
 * encoding, and loopback validation per the contract's labUrl shape.
 */

import { describe, expect, it } from "vitest";
import {
  buildLabDocumentUrl,
  buildLabFileUrl,
  labRootUrl,
  parseLoopbackLabUrl,
} from "../../desktop/webview/src/transport/laburl";

describe("NB-URL: JupyterLab URL construction", () => {
  it("NB-URL-1 builds /lab/tree/<path> BEFORE the token query, never appending after it", () => {
    const url = buildLabFileUrl("http://127.0.0.1:8888/lab?token=abc123", "experiments/exp1/run.ipynb");
    expect(url).toBe("http://127.0.0.1:8888/lab/tree/experiments/exp1/run.ipynb?token=abc123");
  });

  it("NB-URL-1b gives each embedded Experiment its own single-document workspace", () => {
    const url = buildLabDocumentUrl(
      "http://127.0.0.1:8888/lab?token=abc123",
      "experiments/exp1/run.ipynb",
      "qdevbot-exp1",
    );
    expect(url).toBe(
      "http://127.0.0.1:8888/doc/workspaces/qdevbot-exp1/tree/experiments/exp1/run.ipynb?token=abc123",
    );
  });

  it("NB-URL-1c rejects invalid workspace names instead of sharing the default workspace", () => {
    expect(buildLabDocumentUrl(
      "http://127.0.0.1:8888/lab?token=abc123",
      "experiments/exp1/run.ipynb",
      "../shared",
    )).toBeNull();
  });

  it("NB-URL-2 encodes spaces and unicode per segment", () => {
    const url = buildLabFileUrl("http://127.0.0.1:8888/lab?token=t", "data/扫描 结果/曲线 β.csv");
    expect(url).toBe(
      `http://127.0.0.1:8888/lab/tree/data/${encodeURIComponent("扫描 结果")}/${encodeURIComponent("曲线 β.csv")}?token=t`,
    );
  });

  it("NB-URL-3 keeps the hash and a non-root lab path", () => {
    const url = buildLabFileUrl("http://localhost:8888/lab/workspaces/auto?token=t#hash", "readme.md");
    expect(url).toBe("http://localhost:8888/lab/tree/readme.md?token=t#hash");
  });

  it("NB-URL-4 empty lab path yields the lab root", () => {
    expect(buildLabFileUrl("http://127.0.0.1:8888/lab?token=t", "")).toBe("http://127.0.0.1:8888/lab?token=t");
  });

  it("NB-URL-5 rejects malformed, non-http, and non-loopback URLs", () => {
    expect(parseLoopbackLabUrl("not a url")).toBeNull();
    expect(parseLoopbackLabUrl("ftp://127.0.0.1:8888/lab")).toBeNull();
    expect(parseLoopbackLabUrl("http://192.168.1.20:8888/lab?token=t")).toBeNull();
    expect(parseLoopbackLabUrl("http://evil.example.com/lab")).toBeNull();
    expect(buildLabFileUrl("http://192.168.1.20:8888/lab?token=t", "x.ipynb")).toBeNull();
  });

  it("NB-URL-6 accepts ::1 loopback and https", () => {
    expect(buildLabFileUrl("https://[::1]:8888/lab?token=t", "a.ipynb")).toBe(
      "https://[::1]:8888/lab/tree/a.ipynb?token=t",
    );
  });

  it("NB-URL-7 lab root preserves the original token URL", () => {
    expect(labRootUrl("http://127.0.0.1:8888/lab?token=abc")).toBe("http://127.0.0.1:8888/lab?token=abc");
    expect(labRootUrl("http://10.0.0.5:8888/lab")).toBeNull();
  });
});
