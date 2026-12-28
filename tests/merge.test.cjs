"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const OporaMerge = require("../src/storage/merge.js");

const empty = () => ({
  schemaVersion: 1,
  ci: [], ep: [], ev: [], chat: [], notes: [], cc: [], cp: [], hlp: {}, md: {}, plan: {},
  sp: { d: "", total: 12, tasks: [], fav: [], hist: {}, log: {} },
  rt: { morning: ["Вода"], evening: ["Ужин"], done: {} },
  st: { task: "", steps: [] },
  ui: { fs: 1, th: "auto", fav: [] },
  p: { name: "", sens: [], trig: [], spoons: 12 }
});
const D = empty();
const clone = (v) => JSON.parse(JSON.stringify(v));
const run = (base, local, remote) => OporaMerge.merge({ base, local, remote, defaults: D });
const canon = (state) => {
  const copy = clone(state);
  for (const key of OporaMerge.KEYED) copy[key] = (copy[key] || []).map((x) => JSON.stringify(x)).sort();
  delete copy.cloudRevision; delete copy.cloudBase; delete copy.cloudConsent;
  const sorted = (v) => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object"
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
  return JSON.stringify(sorted(copy));
};

test("a fresh device adopts the cloud copy instead of overwriting it with defaults", () => {
  const remote = empty();
  remote.p.name = "Аня"; remote.p.spoons = 8; remote.ui.th = "dark"; remote.ci.push({ d: "2026-11-17", mood: 2 });
  const result = run(null, empty(), remote);
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.p, remote.p);
  assert.equal(result.state.ui.th, "dark");
  assert.equal(result.state.ci.length, 1);
  assert.deepEqual(result.stats.conflicts, []);
});

test("records added on both devices are united, local order first", () => {
  const base = OporaMerge.fingerprint(empty());
  const local = empty(); local.ci.push({ d: "2026-11-17", note: "A" });
  const remote = empty(); remote.ci.push({ d: "2026-11-17", note: "B" });
  const result = run(base, local, remote);
  assert.deepEqual(result.state.ci.map((x) => x.note), ["A", "B"]);
  assert.equal(result.changedLocal, true);
  assert.equal(result.changedRemote, true);
});

test("deletion propagates only when the record was in the base and unchanged on the other side", () => {
  const start = empty(); start.notes.push({ t: "keep" }, { t: "remove" });
  const base = OporaMerge.fingerprint(start);

  const local = clone(start); local.notes = [{ t: "keep" }];          // удалили здесь
  const remote = clone(start);                                          // в облаке без изменений
  assert.deepEqual(run(base, local, remote).state.notes, [{ t: "keep" }]);

  const local2 = clone(start);                                          // здесь без изменений
  const remote2 = clone(start); remote2.notes = [{ t: "keep" }];       // удалили в облаке
  assert.deepEqual(run(base, local2, remote2).state.notes, [{ t: "keep" }]);

  // без базы запись, которой нет на одной стороне, не удаляется
  assert.equal(run(null, local, remote).state.notes.length, 2);
});

test("an edit on one device and a new record on the other both survive; the old version disappears", () => {
  const start = empty(); start.ci.push({ d: "2026-11-16", mood: 3, note: "old" });
  const base = OporaMerge.fingerprint(start);
  const local = clone(start); local.ci[0].note = "edited";
  const remote = clone(start); remote.ci.push({ d: "2026-11-17", mood: 1 });
  const result = run(base, local, remote);
  assert.deepEqual(result.state.ci.map((x) => x.note || x.mood), ["edited", 1]);
});


test("check-ins and episodes use their existing timestamps to merge edits as one record", () => {
  for (const collection of ["ci", "ep"]) {
    const start = empty();
    start[collection].push(collection === "ci"
      ? { t: 1700000000000, d: "2026-11-17", mood: 2, n: "Исходное" }
      : { t: 1700000000001, d: "2026-11-17", ty: "Тревога", tr: "Шум", sg: "Исходное" });
    const base = OporaMerge.fingerprint(start);
    const local = clone(start);
    const remote = clone(start);
    if (collection === "ci") {
      local[collection][0].n = "Локальная правка";
      remote[collection][0].n = "Облачная правка";
    } else {
      local[collection][0].sg = "Локальная правка";
      remote[collection][0].sg = "Облачная правка";
    }
    const result = run(base, local, remote);
    assert.equal(result.state[collection].length, 1, collection + " must not duplicate the edited record");
    assert.equal(result.stats.conflicts.length, 1);
    assert.equal(result.stats.conflicts[0].kind, "both-edited");
    assert.match(JSON.stringify(result.state[collection][0]), /Локальная правка/);
  }
});

test("timestamp-keyed records remain compatible with legacy content-hash cloudBase", () => {
  for (const collection of ["ci", "ep"]) {
    const start = empty();
    start[collection].push(collection === "ci"
      ? { t: 1700000000000, d: "2026-11-17", mood: 2, n: "Исходное" }
      : { t: 1700000000001, d: "2026-11-17", ty: "Тревога", tr: "Шум", sg: "Исходное" });
    const record = start[collection][0];
    const oldHash = legacyHash(legacyStable(record));
    const oldBase = { [JSON.stringify([collection, "hash:" + oldHash + "#0"])]: oldHash };
    const local = clone(start);
    if (collection === "ci") local[collection][0].n = "Локальная правка";
    else local[collection][0].sg = "Локальная правка";
    const result = OporaMerge.merge({ base: oldBase, local, remote: clone(start), defaults: D });
    assert.equal(result.state[collection].length, 1);
    assert.match(JSON.stringify(result.state[collection][0]), /Локальная правка/);
    assert.deepEqual(result.stats.conflicts, []);

    const remoteEdit = clone(start);
    if (collection === "ci") remoteEdit[collection][0].n = "Облачная правка";
    else remoteEdit[collection][0].sg = "Облачная правка";
    const takeRemote = OporaMerge.merge({ base: oldBase, local: clone(start), remote: remoteEdit, defaults: D });
    assert.equal(takeRemote.state[collection].length, 1);
    assert.match(JSON.stringify(takeRemote.state[collection][0]), /Облачная правка/);
    assert.deepEqual(takeRemote.stats.conflicts, []);

    const localDeleted = clone(start);
    localDeleted[collection] = [];
    const remoteChanged = OporaMerge.merge({ base: oldBase, local: localDeleted, remote: remoteEdit, defaults: D });
    assert.equal(remoteChanged.state[collection].length, 1, "an edit must survive a deletion even with an old fingerprint");
    assert.match(JSON.stringify(remoteChanged.state[collection][0]), /Облачная правка/);
  }
});

test("events with the same stable id merge as one record and report concurrent edits", () => {
  const start = empty();
  start.ev.push({ id: "e1", d: "2026-11-17", n: "Исходное", c: 1 });
  const base = OporaMerge.fingerprint(start);

  const local = clone(start); local.ev[0].n = "Локальная правка";
  const remote = clone(start); remote.ev[0].n = "Облачная правка";
  const conflict = run(base, local, remote);
  assert.equal(conflict.state.ev.length, 1, "same event id must not become two events");
  assert.equal(conflict.state.ev[0].n, "Локальная правка", "local wins the explicit both-edited conflict");
  assert.deepEqual(conflict.stats.conflicts.map((item) => item.kind), ["both-edited"]);

  const deletedRemote = clone(start); deletedRemote.ev = [];
  const editWins = run(base, local, deletedRemote);
  assert.deepEqual(editWins.state.ev, local.ev, "a real edit must survive deletion on the other device");
  assert.deepEqual(editWins.stats.conflicts.map((item) => item.kind), ["edit-vs-delete"]);

  const deletedLocal = clone(start); deletedLocal.ev = [];
  const remoteEdit = clone(start); remoteEdit.ev[0].n = "Облачная правка";
  const remoteEditWins = run(base, deletedLocal, remoteEdit);
  assert.deepEqual(remoteEditWins.state.ev, remoteEdit.ev, "a remote edit must survive local deletion");
  assert.deepEqual(remoteEditWins.stats.conflicts.map((item) => item.kind), ["edit-vs-delete"]);
});

function legacyStable(value) {
  if (Array.isArray(value)) return "[" + value.map(legacyStable).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + legacyStable(value[key])).join(",") + "}";
  return JSON.stringify(value === undefined ? null : value);
}
function legacyHash(value) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

test("event edits remain compatible with cloudBase fingerprints from the previous format", () => {
  const start = empty();
  start.ev.push({ id: "legacy-1", d: "2026-11-17", n: "Исходное", c: 1 });
  const oldHash = legacyHash(legacyStable(start.ev[0]));
  const oldBase = { [JSON.stringify(["ev", "hash:" + oldHash + "#0"])]: oldHash };

  const localEdit = clone(start); localEdit.ev[0].n = "Локальная правка";
  const keepLocal = OporaMerge.merge({ base: oldBase, local: localEdit, remote: clone(start), defaults: D });
  assert.equal(keepLocal.state.ev.length, 1);
  assert.equal(keepLocal.state.ev[0].n, "Локальная правка");
  assert.deepEqual(keepLocal.stats.conflicts, []);

  const remoteEdit = clone(start); remoteEdit.ev[0].n = "Облачная правка";
  const takeRemote = OporaMerge.merge({ base: oldBase, local: clone(start), remote: remoteEdit, defaults: D });
  assert.equal(takeRemote.state.ev.length, 1);
  assert.equal(takeRemote.state.ev[0].n, "Облачная правка");
  assert.deepEqual(takeRemote.stats.conflicts, []);
});

test("identical duplicate records are counted, not collapsed", () => {
  const start = empty(); start.cp = ["фраза", "фраза"];
  const base = OporaMerge.fingerprint(start);
  const remote = clone(start); remote.cp = ["фраза", "фраза", "фраза"];
  assert.equal(run(base, clone(start), remote).state.cp.length, 3);
  const local = clone(start); local.cp = ["фраза"];
  assert.equal(run(base, local, clone(start)).state.cp.length, 1);
});

test("leaves: untouched side yields, both-edited keeps local and reports it, edit beats delete", () => {
  const start = empty(); start.p.name = "Аня"; start.hlp = { вода: 1 }; start.md = { "2026-11-16": [0] };
  const base = OporaMerge.fingerprint(start);

  const local = clone(start); local.p.name = "Анна"; local.hlp.вода = 5;
  const remote = clone(start); remote.p.spoons = 7; remote.hlp.вода = 9; delete remote.md["2026-11-16"];
  const result = run(base, local, remote);
  assert.equal(result.state.p.name, "Анна");
  assert.equal(result.state.p.spoons, 7, "remote-only change is taken");
  assert.equal(result.state.hlp.вода, 5, "both edited: local wins");
  assert.deepEqual(result.state.md, {}, "remote deletion of an unchanged local value is taken");
  assert.deepEqual(result.stats.conflicts.map((c) => c.kind), ["both-edited"]);

  const local2 = clone(start); local2.md = {};
  const remote2 = clone(start); remote2.md["2026-11-16"] = [0, 1];
  const kept = run(base, local2, remote2);
  assert.deepEqual(kept.state.md, { "2026-11-16": [0, 1] });
  assert.equal(kept.stats.conflicts[0].kind, "edit-vs-delete");
});

test("cloud bookkeeping fields stay local and never count as changes", () => {
  const local = empty(); local.cloudRevision = 4; local.cloudBase = { x: "y" };
  const remote = empty(); remote.cloudRevision = 9;
  const result = run(OporaMerge.fingerprint(local), local, remote);
  assert.equal(result.state.cloudRevision, 4);
  assert.equal(result.changedLocal, false);
  assert.equal(result.changedRemote, false);
  assert.equal(Object.keys(OporaMerge.fingerprint(local)).some((k) => /cloud/.test(k)), false);
});

test("merging is idempotent: after a merge with its own fingerprint nothing changes", () => {
  const local = empty(); local.ci.push({ a: 1 }); local.p.name = "x";
  const remote = empty(); remote.ci.push({ a: 2 }); remote.hlp = { k: 1 };
  const first = run(null, local, remote);
  const again = run(OporaMerge.fingerprint(first.state), first.state, first.state);
  assert.equal(again.changedLocal, false);
  assert.equal(again.changedRemote, false);
});

test("invalid input is rejected without throwing", () => {
  assert.equal(OporaMerge.merge({ local: null, remote: {} }).ok, false);
  assert.equal(OporaMerge.merge({ local: {}, remote: [] }).ok, false);
});

// --- Моделирование: два устройства и «сервер», случайные правки, потом сходимость и отсутствие потерь ---
function prng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

for (const seed of [1, 2, 3, 7, 42, 99, 2026]) {
  test("two devices with random adds/deletes/edits converge without losing surviving records (seed " + seed + ")", () => {
    const rnd = prng(seed);
    const server = { state: null };
    const devices = ["A", "B"].map((name) => ({ name, state: empty(), base: null }));
    const expected = new Set();
    let uid = 0;

    const sync = (dev) => {
      const remote = server.state ? clone(server.state) : empty();
      const result = OporaMerge.merge({ base: dev.base, local: dev.state, remote, defaults: D });
      assert.equal(result.ok, true);
      dev.state = result.state;
      server.state = clone(dev.state);
      dev.base = OporaMerge.fingerprint(dev.state);
    };

    for (let step = 0; step < 120; step += 1) {
      const dev = devices[Math.floor(rnd() * 2)];
      const roll = rnd();
      if (roll < 0.45) {
        const coll = ["ci", "ep", "notes", "cp"][Math.floor(rnd() * 4)];
        const id = "r" + (uid += 1);
        dev.state[coll].push(coll === "cp" ? id : { id, d: "2026-11-17" });
        expected.add(id);
      } else if (roll < 0.6) {
        const coll = ["ci", "ep", "notes", "cp"][Math.floor(rnd() * 4)];
        if (dev.state[coll].length) {
          const index = Math.floor(rnd() * dev.state[coll].length);
          const item = dev.state[coll].splice(index, 1)[0];
          expected.delete(typeof item === "string" ? item : item.id);
        }
      } else if (roll < 0.7) {
        dev.state.p[dev.name === "A" ? "goal" : "media"] = "v" + step; // разные поля на разных устройствах
      } else {
        sync(dev);
      }
    }
    for (let i = 0; i < 3; i += 1) devices.forEach(sync);

    assert.equal(canon(devices[0].state), canon(devices[1].state), "devices converge");
    const survivors = new Set();
    for (const coll of ["ci", "ep", "notes", "cp"]) {
      for (const item of devices[0].state[coll]) survivors.add(typeof item === "string" ? item : item.id);
    }
    assert.deepEqual([...survivors].sort(), [...expected].sort(), "exactly the records added and not deleted remain");
    assert.equal(devices[0].state.p.goal, devices[1].state.p.goal);
    assert.equal(devices[0].state.p.media, devices[1].state.p.media);
  });
}
