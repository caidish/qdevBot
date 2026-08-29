import { afterEach, describe, expect, it } from "vitest";
import { dirname, join, resolve } from "node:path";
import { qdevbotHome, qdevbotUserHome } from "../src/qdevbot-home.js";

const originalQdevbotHome = process.env.QDEVBOT_HOME;

afterEach(() => {
  if (originalQdevbotHome === undefined) delete process.env.QDEVBOT_HOME;
  else process.env.QDEVBOT_HOME = originalQdevbotHome;
});

describe("qdevBot product home", () => {
  it("uses one absolute override for product state and default Projects", () => {
    process.env.QDEVBOT_HOME = join(".", ".tmp", "isolated-qdevbot");

    expect(qdevbotHome()).toBe(resolve(".tmp", "isolated-qdevbot"));
    expect(qdevbotUserHome()).toBe(dirname(resolve(".tmp", "isolated-qdevbot")));
  });
});
