/**
 * Tests for aliasFromName (lib/commands/management.ts), the alias create-filter
 * derives when --alias is omitted: the API rejects a filter preset without one.
 *
 * Run: npm test
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { aliasFromName } from "../lib/commands/management.ts";

test("aliasFromName: lowercases and joins words with dashes", () => {
  assert.equal(aliasFromName("API 4xx"), "api-4xx");
});

test("aliasFromName: collapses punctuation runs and trims edge dashes", () => {
  assert.equal(aliasFromName("  Auth / Login: errors!! "), "auth-login-errors");
});

test("aliasFromName: keeps an alias that is already a slug", () => {
  assert.equal(aliasFromName("api4xx"), "api4xx");
});

test("aliasFromName: falls back to a fixed alias when nothing usable is left", () => {
  assert.equal(aliasFromName("¡¿!?"), "filter");
});
