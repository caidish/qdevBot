import { afterAll } from "vitest";
import { createTestHome } from "./test-home.js";

// setupFiles run before test imports, including modules with cached state paths.
const isolated = createTestHome(process.env.QDEVBOT_TEST_HOME_ROOT);
afterAll(() => isolated.dispose());
