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


function withLocalStorage(storage, run) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage
  });
  try { run(); }
  finally {
    errors.clear();
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  }
}

function createMemoryStorage(seed) {
  const values = new Map(Object.entries(seed || {}));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(String(key), String(value)); },
    removeItem(key) { values.delete(key); }
  };
}

test("journal persists only its bounded diagnostic entries in local storage", () => {
  const storage = createMemoryStorage();
  withLocalStorage(storage, () => {
    errors.clear();
    errors.report(new Error("persisted-error"), "persistence-test");
    const saved = JSON.parse(storage.getItem(errors.LOG_KEY));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].message, "persisted-error");
    assert.equal(saved[0].context, "persistence-test");
    assert.equal(errors.list().length, 1);
    errors.clear();
    assert.equal(storage.getItem(errors.LOG_KEY), null);
  });
});

test("malformed stored journal is ignored and replaced safely on next report", () => {
  const storage = createMemoryStorage({ [errors.LOG_KEY]: "{invalid-json" });
  withLocalStorage(storage, () => {
    assert.deepEqual(errors.list(), []);
    errors.report(new Error("fresh-entry"), "recovery-test");
    const saved = JSON.parse(storage.getItem(errors.LOG_KEY));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].message, "fresh-entry");
  });
});

test("unavailable or failing local storage never breaks error reporting", () => {
  const throwingStorage = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("blocked"); },
    removeItem() { throw new Error("blocked"); }
  };
  withLocalStorage(throwingStorage, () => {
    errors.clear();
    const entry = errors.report(new Error("memory-fallback"), "fallback-test");
    assert.equal(entry.message, "memory-fallback");
    assert.equal(errors.count(), 1);
    assert.equal(errors.list()[0].context, "fallback-test");
    errors.clear();
    assert.equal(errors.count(), 0);
  });
});


test("install registers global error handlers once and ignores resource-load failures", () => {
  const handlers = new Map();
  const target = {
    addEventListener(name, callback) {
      handlers.set(name, (handlers.get(name) || []).concat(callback));
    }
  };
  errors.clear();
  errors.install(target);
  errors.install(target);
  assert.equal(handlers.get("error").length, 1);
  assert.equal(handlers.get("unhandledrejection").length, 1);

  handlers.get("error")[0]({
    target: { tagName: "SCRIPT" },
    message: "resource failed"
  });
  assert.equal(errors.count(), 0);

  handlers.get("error")[0]({
    message: "application failed",
    filename: "https://example.test/src/app.js",
    lineno: 42,
    error: new Error("application-failure")
  });
  assert.equal(errors.count(), 1);
  assert.match(errors.list()[0].context, /window\.error app\.js:42/);

  handlers.get("unhandledrejection")[0]({ reason: new Error("rejection-failure") });
  assert.equal(errors.count(), 2);
  assert.equal(errors.list()[1].message, "rejection-failure");
  errors.clear();
});
