"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

function runtimeScripts() {
  return [...html.matchAll(/<script([^>]*)src="([^"]+)"[^>]*><\/script>/g)]
    .map((match) => ({ attributes: match[1], src: match[2] }));
}

test("legacy runtime dependency order is explicit and preserved", () => {
  const scripts = runtimeScripts();
  const index = new Map(scripts.map((script, position) => [script.src, position]));
  const before = (provider, consumer) => {
    assert.ok(index.has(provider), "provider is loaded: " + provider);
    assert.ok(index.has(consumer), "consumer is loaded: " + consumer);
    assert.ok(index.get(provider) < index.get(consumer),
      provider + " must load before " + consumer);
  };

  before("src/core/errors.js", "src/legacy/10-state.js");
  before("src/core/storage.js", "src/legacy/10-state.js");
  before("src/storage/cloud-controller.js", "src/legacy/10-state.js");
  before("src/legacy/00-assets-and-helpers.js", "src/legacy/10-state.js");
  before("src/legacy/10-state.js", "src/ui/20-navigation.js");
  before("src/ui/20-navigation.js", "src/core/30-reference-data.js");
  before("src/core/30-reference-data.js", "src/features/40-predictions.js");
  before("src/features/50-views.js", "src/features/60-weekly.js");
  before("src/features/60-weekly.js", "src/features/70-actions.js");
  before("src/features/70-actions.js", "src/features/80-audio.js");
});

test("global-dependent legacy scripts are not prematurely converted to deferred modules", () => {
  const legacy = new Set([
    "src/legacy/00-assets-and-helpers.js",
    "src/legacy/10-state.js",
    "src/ui/20-navigation.js",
    "src/core/30-reference-data.js",
    "src/features/40-predictions.js",
    "src/features/50-views.js",
    "src/features/60-weekly.js",
    "src/features/70-actions.js",
    "src/features/80-audio.js",
    "src/features/90-breathing.js",
    "src/features/95-games-and-startup.js"
  ]);

  for (const script of runtimeScripts()) {
    if (!legacy.has(script.src)) continue;
    assert.doesNotMatch(script.attributes, /\btype\s*=\s*["']module["']/i,
      "global-dependent script must remain classic until its imports are explicit: " + script.src);
  }
});
