import { describe, expect, it } from "vitest";
import {
  DESKTOP_REQUEST_METHODS,
  DESKTOP_SCHEMA_VERSION,
  isDesktopRequest,
  type DesktopEvent,
  type DesktopRequest,
} from "../../src/desktop/contract.js";

describe("Desktop contract", () => {
  it("accepts a versioned typed request", () => {
    const request: DesktopRequest<"complete"> = {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "request-1",
      sessionId: "session-1",
      method: "complete",
      payload: { text: "/go", cursor: 3 },
    };

    expect(isDesktopRequest(request)).toBe(true);
  });

  it("rejects unknown versions and methods", () => {
    expect(isDesktopRequest({
      schemaVersion: "0.0.1",
      requestId: "request-1",
      sessionId: null,
      method: "complete",
      payload: {},
    })).toBe(false);
    expect(isDesktopRequest({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "request-1",
      sessionId: null,
      method: "desktop.driftedMethod",
      payload: {},
    })).toBe(false);
  });

  it("contains every request family required by the delivery protocol", () => {
    expect(Object.keys(DESKTOP_REQUEST_METHODS)).toEqual(expect.arrayContaining([
      "initialize",
      "prompt",
      "complete",
      "abort",
      "dispose",
      "session.resume",
      "session.stop",
      "experiment.start",
      "experiment.stop",
      "experiment.stop.preview",
      "experiment.emergencyStop",
      "station.list",
      "station.detail.get",
      "station.health",
      "station.assistant.draft.list",
      "station.assistant.driver.capability.list",
      "station.assistant.driver.capability.get",
      "notebook.flush",
      "notebook.summary",
      "dashboard.layout.get",
      "dashboard.layout.save",
      "config.get",
      "config.saveProvider",
      "model.list",
    ]));
  });

  it("requires the lifecycle event envelope identifiers", () => {
    const event: DesktopEvent<"project.server.ready"> = {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: "event-1",
      requestId: "request-1",
      sessionId: null,
      projectId: "project-1",
      experimentId: null,
      eventType: "project.server.ready",
      occurredAt: "2026-07-29T00:00:00.000Z",
      payload: {
        projectId: "project-1",
        jupyterLabUrl: "http://127.0.0.1:8888/lab",
        processState: "ready",
      },
    };

    expect(event.schemaVersion).toBe("1.0.0");
    expect(event.eventType).toBe("project.server.ready");
  });
});
