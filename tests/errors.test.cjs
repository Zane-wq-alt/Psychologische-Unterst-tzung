"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const errors = require("../src/core/errors.js");

test("error journal keeps a bounded local-only diagnostic list", () => {
  errors.clear();
  for (let index = 0; index < errors.MAX_ENTRIES + 3; index += 1) {
    errors.report(new Error("failure-" + index), "unit-test");
  }

  const entries = errors.list();
  assert.equal(entries.length, errors.MAX_ENTRIES);
  assert.equal(entries[0].message, "failure-3");
  assert.equal(entries.at(-1).message, "failure-" + (errors.MAX_ENTRIES + 2));
  assert.ok(entries.every((entry) => entry.context === "unit-test"));
  assert.ok(entries.every((entry) => typeof entry.at === "string"));
  errors.clear();
  assert.equal(errors.count(), 0);
});

test("known noisy browser errors are ignored", () => {
  errors.clear();
  assert.equal(errors.report(new Error("ResizeObserver loop completed with undelivered notifications")), null);
  assert.equal(errors.report(new Error("Script error.")), null);
  assert.equal(errors.count(), 0);
});

test("diagnostic text is bounded and primitive failures are supported", () => {
  errors.clear();
  const entry = errors.report("x".repeat(500), "context-" + "y".repeat(500));
  assert.ok(entry);
  assert.equal(entry.message.length, 301);
  assert.equal(entry.context.length, 301);
  assert.equal(entry.name, "Error");
  errors.clear();
});

test("guard returns successful values and records thrown failures", () => {
  errors.clear();
  const safe = errors.guard((value) => value * 2, "guard-success");
  assert.equal(safe(21), 42);

  const failing = errors.guard(() => { throw new Error("guarded-failure"); }, "guard-failure");
  assert.equal(failing(), undefined);
  assert.equal(errors.count(), 1);
  assert.equal(errors.list()[0].message, "guarded-failure");
  assert.equal(errors.list()[0].context, "guard-failure");
  errors.clear();
});

test("exportText contains diagnostic summaries without changing the journal", () => {
  errors.clear();
  errors.report(new Error("export-check"), "export-test");
  const exported = errors.exportText();
  assert.match(exported, /export-test/);
  assert.match(exported, /Error: export-check/);
  assert.equal(errors.count(), 1);
  errors.clear();
});
