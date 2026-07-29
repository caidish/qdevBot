#!/usr/bin/env node

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readReleaseRegistry } from "./release/registry-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../..");
const registryPath = resolve(repoRoot, "tests/desktop/release-test-registry.json");
const result = readReleaseRegistry(registryPath, repoRoot);
const summary = { schemaVersion: 2, ...result.counts, errors: result.errors.length };
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
for (const error of result.errors) process.stderr.write(`- ${error}\n`);
if (result.errors.length > 0) process.exitCode = 1;
