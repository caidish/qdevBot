import { afterAll } from "vitest";
import { createTestHome } from "./test-home.js";
import { cleanupFakeInterpreterArtifacts } from "../desktop/fake-interpreter.js";

// setupFiles run before test imports, including modules with cached state paths.
const isolated = createTestHome(process.env.QDEVBOT_TEST_HOME_ROOT);
afterAll(() => {
  try { isolated.dispose(); } finally { cleanupFakeInterpreterArtifacts(); }
});
