"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Crypto = require("../src/storage/e2e-crypto.js");
const E2ETransport = require("../src/storage/e2e-transport.js");
const CloudSync = require("../src/storage/cloud-sync.js");
const Controller = require("../src/storage/cloud-controller.js");

global.OporaE2ECrypto = Crypto;
global.OporaCloudSync = CloudSync;
global.OporaE2ETransport = E2ETransport;

const FAST = { iterations: 100000 };
const PASS = "correct horse battery";

// Имитация сервера: одна строка, сравнение ревизий, ничего не знает о содержимом.
function fakeServer() {
  const row = { revision: 0, payload: null };
  const seen = [];
  return {
    row, seen,
    transport: {
      configured: () => true,
      pull: async () => row.revision === 0 ? { revision: 0, snapshot: {} } : { revision: row.revision, snapshot: JSON.parse(JSON.stringify(row.payload)) },
      push: async ({ snapshot, ifMatch }) => {
        seen.push(JSON.stringify(snapshot));
        if (ifMatch !== row.revision) return { ok: false, conflict: true, revision: row.revision, snapshot: row.payload };
        row.revision += 1; row.payload = JSON.parse(JSON.stringify(snapshot));
        return { ok: true, conflict: false, revision: row.revision, snapshot };
      },
      deleteRemote: async () => { row.revision = 0; row.payload = null; return { ok: true }; }
    }
  };
}

const secret = { ci: [{ d: "2026-11-17", mood: 2, note: "очень личная запись" }], p: { name: "Аня" } };

test("round trip: only ciphertext reaches the server; passphrase and recovery key both unlock", async () => {
  const vault = await Crypto.createVault(PASS, FAST);
  const envelope = await Crypto.encryptSnapshot(vault.dek, vault.wraps, secret);
  const wire = JSON.stringify(envelope);
  assert.doesNotMatch(wire, /личная|Аня|mood|"ci"/); // не искать голое "ci": оно случайно встречается в base64
  assert.equal(envelope.format, "opora-e2e");

  const viaPass = await Crypto.unlockWithPassphrase(envelope.wraps, PASS);
  assert.deepEqual(await Crypto.decryptSnapshot(viaPass, envelope), secret);
  const viaRecovery = await Crypto.unlockWithRecovery(envelope.wraps, vault.recoveryKey.toLowerCase().replace(/-/g, " "));
  assert.deepEqual(await Crypto.decryptSnapshot(viaRecovery, envelope), secret);
});

test("wrong passphrase, wrong recovery key, tampering and short passphrases are rejected", async () => {
  const vault = await Crypto.createVault(PASS, FAST);
  const envelope = await Crypto.encryptSnapshot(vault.dek, vault.wraps, secret);
  await assert.rejects(Crypto.unlockWithPassphrase(envelope.wraps, "another long phrase"), { code: "e2e-wrong-key" });
  await assert.rejects(Crypto.unlockWithRecovery(envelope.wraps, "AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA"), { code: "e2e-wrong-key" });
  await assert.rejects(Crypto.unlockWithRecovery(envelope.wraps, "short"), { code: "e2e-recovery-key-invalid" });
  await assert.rejects(Crypto.createVault("короткая", FAST), { code: "e2e-passphrase-too-short" });

  const tampered = JSON.parse(JSON.stringify(envelope));
  const bytes = Buffer.from(tampered.ct, "base64"); bytes[0] ^= 1; tampered.ct = bytes.toString("base64");
  await assert.rejects(Crypto.decryptSnapshot(vault.dek, tampered), { code: "e2e-wrong-key" });
  await assert.rejects(Crypto.decryptSnapshot(vault.dek, { format: "plain" }), { code: "e2e-not-encrypted" });
  await assert.rejects(Crypto.decryptSnapshot(vault.dek, { ...envelope, v: 2 }), { code: "e2e-unsupported-version" });

  const weak = JSON.parse(JSON.stringify(envelope.wraps));
  weak.find((w) => w.type === "passphrase").iter = 10;
  await assert.rejects(Crypto.unlockWithPassphrase(weak, PASS), { code: "e2e-kdf-out-of-range" });
});

test("each encryption uses a fresh IV, and swapping wraps between types does not unlock", async () => {
  const vault = await Crypto.createVault(PASS, FAST);
  const a = await Crypto.encryptSnapshot(vault.dek, vault.wraps, secret);
  const b = await Crypto.encryptSnapshot(vault.dek, vault.wraps, secret);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
  const swapped = vault.wraps.map((w) => ({ ...w, type: w.type === "passphrase" ? "recovery" : "passphrase" }));
  await assert.rejects(Crypto.unlockWithRecovery(swapped, vault.recoveryKey));
});

test("changing the passphrase re-wraps the key: old phrase stops working, recovery key and data keep working", async () => {
  const vault = await Crypto.createVault(PASS, FAST);
  const wraps = await Crypto.rewrapPassphrase(vault.dek, vault.wraps, "a completely new phrase", FAST);
  const envelope = await Crypto.encryptSnapshot(vault.dek, wraps, secret);
  await assert.rejects(Crypto.unlockWithPassphrase(envelope.wraps, PASS), { code: "e2e-wrong-key" });
  const dek = await Crypto.unlockWithPassphrase(envelope.wraps, "a completely new phrase");
  assert.deepEqual(await Crypto.decryptSnapshot(dek, envelope), secret);
  const viaRecovery = await Crypto.unlockWithRecovery(envelope.wraps, vault.recoveryKey);
  assert.deepEqual(await Crypto.decryptSnapshot(viaRecovery, envelope), secret);
});

test("transport: setup, sync through plain CloudSync, second device unlocks, server never sees plaintext", async () => {
  const server = fakeServer();
  const deviceA = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  const created = await deviceA.e2e.setup(PASS);
  assert.match(created.recoveryKey, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){7}$/);

  const syncA = CloudSync.create({ transport: deviceA });
  syncA.enable(true);
  const first = await syncA.sync(secret, null);
  assert.equal(first.ok, true);
  assert.equal(first.revision, 1);
  assert.ok(server.seen.every((wire) => !/личная|Аня/.test(wire)));

  const deviceB = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  assert.equal(deviceB.e2e.state(), "locked");
  await assert.rejects(deviceB.pull(), { code: "e2e-locked" });
  await assert.rejects(deviceB.e2e.unlock("wrong passphrase!!"), { code: "e2e-wrong-key" });
  await deviceB.e2e.unlock(PASS);
  const syncB = CloudSync.create({ transport: deviceB });
  syncB.enable(true);
  const conflict = await syncB.sync({ ci: [] }, null);
  assert.equal(conflict.error, "revision-conflict");
  assert.deepEqual(conflict.remoteSnapshot, secret, "remote copy is decrypted for the explicit restore step");
  const second = await syncB.sync({ ...secret, ci: [] }, 1);
  assert.equal(second.ok, true);
});

test("a remote key-wrapper change locks an already-unlocked device until it re-verifies the new phrase", async () => {
  const server = fakeServer();
  const deviceA = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  const created = await deviceA.e2e.setup(PASS);
  const syncA = CloudSync.create({ transport: deviceA });
  syncA.enable(true);
  assert.equal((await syncA.sync(secret, null)).ok, true);

  const deviceB = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await deviceB.e2e.unlock(PASS);
  const syncB = CloudSync.create({ transport: deviceB });
  syncB.enable(true);
  assert.equal((await deviceB.e2e.changePassphrase("a completely new phrase")).ok, true);
  assert.equal((await syncB.sync(secret, 1)).ok, true);

  await assert.rejects(deviceA.pull(), { code: "e2e-key-wraps-changed" });
  assert.equal(deviceA.e2e.state(), "locked");
  await deviceA.e2e.unlock("a completely new phrase");
  assert.deepEqual((await deviceA.pull()).snapshot, secret);
  assert.equal(created.recoveryKey.length > 0, true);
});

test("transport refuses plaintext remote data, setup over existing data, and push while locked", async () => {
  const server = fakeServer();
  server.row.revision = 3; server.row.payload = { ci: [{ note: "plain" }] };
  const device = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await assert.rejects(device.e2e.setup(PASS), { code: "e2e-not-encrypted" });
  await assert.rejects(device.e2e.unlock(PASS), { code: "e2e-not-encrypted" });
  await assert.rejects(device.push({ snapshot: secret, ifMatch: 3 }), { code: "e2e-locked" });
  assert.equal(server.seen.length, 0, "nothing was sent");

  const clean = fakeServer();
  const d1 = E2ETransport.create({ transport: clean.transport, cryptoOptions: FAST });
  await d1.e2e.setup(PASS);
  await d1.push({ snapshot: secret, ifMatch: 0 });
  const d2 = E2ETransport.create({ transport: clean.transport, cryptoOptions: FAST });
  await assert.rejects(d2.e2e.setup("another long phrase"), { code: "e2e-already-initialized" });
  assert.equal(d1.e2e.lock().ok, true);
  assert.equal(d1.e2e.state(), "locked");
});

test("a passphrase rotation racing with compare-and-swap locks the stale device", async () => {
  const vault = await Crypto.createVault(PASS, FAST);
  const oldEnvelope = await Crypto.encryptSnapshot(vault.dek, vault.wraps, secret);
  const nextWraps = await Crypto.rewrapPassphrase(vault.dek, vault.wraps, "rotated passphrase", FAST);
  const newEnvelope = await Crypto.encryptSnapshot(vault.dek, nextWraps, secret);
  const inner = {
    configured: () => true,
    pull: async () => ({ revision: 1, snapshot: oldEnvelope }),
    push: async () => ({ ok: false, conflict: true, revision: 2, snapshot: newEnvelope })
  };
  const device = E2ETransport.create({ transport: inner, cryptoOptions: FAST });
  await device.e2e.unlock(PASS);
  const result = await device.push({ snapshot: secret, ifMatch: 1 });
  assert.equal(result.conflict, true);
  assert.equal(result.keyWrapsChanged, true);
  assert.equal(result.snapshot, null);
  assert.equal(device.e2e.state(), "locked");
});

test("conflict response from a foreign key reports no content instead of failing", async () => {
  const server = fakeServer();
  const other = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await other.e2e.setup("someone else entirely");
  await other.push({ snapshot: secret, ifMatch: 0 });
  const mine = E2ETransport.create({ transport: { ...server.transport, pull: async () => ({ revision: 0, snapshot: {} }) }, cryptoOptions: FAST });
  await mine.e2e.setup(PASS);
  const result = await mine.push({ snapshot: { ci: [] }, ifMatch: 0 });
  assert.equal(result.conflict, true);
  assert.equal(result.snapshot, null);
});

test("passphrase change reaches the server on the next push and the new phrase unlocks a fresh device", async () => {
  const server = fakeServer();
  const a = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await a.e2e.setup(PASS);
  await a.push({ snapshot: secret, ifMatch: 0 });
  await a.e2e.changePassphrase("brand new passphrase");
  await a.push({ snapshot: secret, ifMatch: 1 });
  const b = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await assert.rejects(b.e2e.unlock(PASS), { code: "e2e-wrong-key" });
  await b.e2e.unlock("brand new passphrase");
  assert.deepEqual((await b.pull()).snapshot, secret);
});

function fakeAuth() {
  const session = { user: { email: "person@example.com" } };
  return { getSession: () => session, sendMagicLink: async () => ({ ok: true }), signOut: async () => ({ ok: true }), getAccessToken: async () => "t" };
}

test("controller: enabling needs an unlocked vault and a confirmed recovery key; recovery key is shown once", async () => {
  const server = fakeServer();
  const transport = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  const controller = Controller.create({ config: {}, auth: fakeAuth(), transport });

  assert.equal(controller.status().e2e, "locked");
  assert.equal(controller.enable(true).error, "e2e-locked");
  assert.match(controller.render(), /Парольная фраза/);
  assert.doesNotMatch(controller.render(), /Синхронизировать сейчас/);

  assert.equal((await controller.e2eStart(PASS, "different")).error, "e2e-passphrase-mismatch");
  assert.equal((await controller.e2eStart("short", "short")).error, "e2e-passphrase-too-short");
  const started = await controller.e2eStart(PASS, PASS);
  assert.deepEqual(started, { ok: true, created: true });
  assert.equal(controller.status().recoveryKeyPending, true);
  assert.match(controller.render(), new RegExp(controller.recoveryKeyOnce()));
  assert.equal(controller.enable(true).error, "e2e-recovery-key-not-confirmed");

  controller.confirmRecoveryKey();
  assert.equal(controller.recoveryKeyOnce(), null);
  assert.doesNotMatch(controller.render(), /Ключ восстановления<\/b>/);
  assert.equal(controller.enable(true).ok, true);
  const synced = await controller.sync(secret, null);
  assert.equal(synced.ok, true);
  assert.match(controller.render(), /Синхронизировать сейчас/);
  assert.match(controller.render(), /Сменить парольную фразу/);

  controller.lockE2E();
  assert.equal(controller.status().e2e, "locked");
  assert.equal(controller.status().enabled, false);
  const again = await controller.e2eStart("wrong passphrase!!", "");
  assert.equal(again.error, "e2e-wrong-key");
  assert.deepEqual(await controller.e2eStart(PASS, ""), { ok: true, created: false });
});

test("controller: recovery key unlocks, then the passphrase can be replaced", async () => {
  const server = fakeServer();
  const first = Controller.create({ config: {}, auth: fakeAuth(), transport: E2ETransport.create({ transport: server.transport, cryptoOptions: FAST }) });
  await first.e2eStart(PASS, PASS);
  const key = first.recoveryKeyOnce();
  first.confirmRecoveryKey();
  first.enable(true);
  await first.sync(secret, null);

  const second = Controller.create({ config: {}, auth: fakeAuth(), transport: E2ETransport.create({ transport: server.transport, cryptoOptions: FAST }) });
  assert.equal((await second.e2eRecover("AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA")).error, "e2e-wrong-key");
  assert.equal((await second.e2eRecover(key)).ok, true);
  assert.equal((await second.e2eChangePassphrase("new phrase for me", "typo phrase")).error, "e2e-passphrase-mismatch");
  assert.equal((await second.e2eChangePassphrase("new phrase for me", "new phrase for me")).ok, true);
  second.enable(true);
  const pushed = await second.sync(secret, 1); assert.equal(pushed.ok, true, JSON.stringify(pushed, (k, v) => v instanceof Error ? v.message : v));

  const third = Controller.create({ config: {}, auth: fakeAuth(), transport: E2ETransport.create({ transport: server.transport, cryptoOptions: FAST }) });
  assert.equal((await third.e2eStart("new phrase for me", "")).ok, true);
});

test("production default is encrypted: controller without an injected transport wraps Supabase in E2E", () => {
  global.OporaSupabaseTransport = require("../src/storage/supabase-transport.js");
  global.OporaSupabaseAuth = { create: () => ({ ...fakeAuth(), configured: () => true }) };
  const controller = Controller.create({ config: { url: "https://x.supabase.co", anonKey: "k" } });
  assert.equal(controller.status().e2e, "locked");
  assert.equal(controller.enable(true).error, "e2e-locked");
  delete global.OporaSupabaseTransport; delete global.OporaSupabaseAuth;
});

test("E2E envelope rejects missing, duplicate, malformed and mismatched key wrappers", async () => {
  const vault = await Crypto.createVault(PASS, FAST);
  const envelope = await Crypto.encryptSnapshot(vault.dek, vault.wraps, secret);
  const expectMalformed = (wraps) => assert.throws(() => Crypto.checkEnvelope({ ...envelope, wraps }), { code: "e2e-malformed" });

  expectMalformed([envelope.wraps[0]]);
  expectMalformed([envelope.wraps[0], { ...envelope.wraps[0] }]);
  expectMalformed(envelope.wraps.map((wrap) => ({ ...wrap, kdf: "unknown" })));
  expectMalformed(envelope.wraps.map((wrap) => ({ ...wrap, salt: "not-base64!" })));
  expectMalformed(envelope.wraps.map((wrap) => ({ ...wrap, iv: "AA==" })));
  expectMalformed(envelope.wraps.map((wrap) => ({ ...wrap, wk: "AA==" })));
  const duplicateRecovery = envelope.wraps.map((wrap) => ({ ...wrap, type: "recovery", kdf: "HKDF-SHA256" }));
  expectMalformed(duplicateRecovery);
});

test("E2E KDF iteration counts must be integers and stay in the supported range", async () => {
  await assert.rejects(Crypto.createVault(PASS, { iterations: 100000.5 }), { code: "e2e-kdf-out-of-range" });
  const vault = await Crypto.createVault(PASS, FAST);
  await assert.rejects(Crypto.rewrapPassphrase(vault.dek, vault.wraps, "a different long phrase", { iterations: 99999 }),
    { code: "e2e-kdf-out-of-range" });
  await assert.rejects(Crypto.rewrapPassphrase(vault.dek, vault.wraps, "a different long phrase", { iterations: 100000.5 }),
    { code: "e2e-kdf-out-of-range" });
});


test("a local dirty passphrase rotation detects a concurrent remote rotation during push", async () => {
  const server = fakeServer();
  const first = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await first.e2e.setup(PASS);
  await first.push({ snapshot: secret, ifMatch: 0 });

  const stale = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await stale.e2e.unlock(PASS);
  await stale.e2e.changePassphrase("local rotated passphrase");

  const other = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await other.e2e.unlock(PASS);
  await other.e2e.changePassphrase("remote rotated passphrase");
  await other.push({ snapshot: secret, ifMatch: 1 });

  const conflict = await stale.push({ snapshot: secret, ifMatch: 1 });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.keyWrapsChanged, true);
  assert.equal(conflict.snapshot, null, "conflicting ciphertext must not be exposed");
  assert.equal(stale.e2e.state(), "locked", "the stale device must require re-verification");
});


test("an in-flight push does not mark a newer local passphrase rotation as synced", async () => {
  const server = fakeServer();
  const device = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await device.e2e.setup(PASS);
  await device.push({ snapshot: secret, ifMatch: 0 });

  const originalPush = server.transport.push;
  let announceStarted;
  const started = new Promise((resolve) => { announceStarted = resolve; });
  let finishPush;
  server.transport.push = async (payload) => {
    announceStarted();
    await new Promise((resolve) => { finishPush = resolve; });
    return originalPush(payload);
  };

  const nextSnapshot = { ...secret, p: { name: "updated" } };
  const inFlight = device.push({ snapshot: nextSnapshot, ifMatch: 1 });
  await started;
  await device.e2e.changePassphrase("rotated during push");
  finishPush();

  const pushed = await inFlight;
  assert.equal(pushed.ok, true);
  assert.deepEqual((await device.pull()).snapshot, nextSnapshot,
    "the old server wrappers remain the expected base while the new wrappers stay pending");

  server.transport.push = originalPush;
  const rotationSync = await device.push({ snapshot: nextSnapshot, ifMatch: 2 });
  assert.equal(rotationSync.ok, true);

  const fresh = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await assert.rejects(fresh.e2e.unlock(PASS), { code: "e2e-wrong-key" });
  await fresh.e2e.unlock("rotated during push");
  assert.deepEqual((await fresh.pull()).snapshot, nextSnapshot);
});


test("an ambiguous network failure after a committed push becomes an explicit conflict on retry", async () => {
  const row = { revision: 0, snapshot: null };
  let pushes = 0;
  const transport = {
    configured: () => true,
    pull: async () => ({ revision: row.revision, snapshot: row.revision ? row.snapshot : {} }),
    push: async ({ snapshot, ifMatch }) => {
      pushes += 1;
      if (ifMatch !== row.revision) {
        return { ok: false, conflict: true, revision: row.revision, snapshot: row.snapshot };
      }
      row.revision += 1;
      row.snapshot = JSON.parse(JSON.stringify(snapshot));
      if (pushes === 1) throw new Error("response lost after server commit");
      return { ok: true, revision: row.revision };
    }
  };
  const sync = CloudSync.create({ transport });
  sync.enable(true);
  const local = { notes: ["preserve this record"] };

  const uncertain = await sync.sync(local, null);
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.error, "remote-write-failed");
  assert.equal(sync.status().lastRevision, null);

  const retry = await sync.sync(local, null);
  assert.equal(retry.ok, false);
  assert.equal(retry.conflict, true);
  assert.equal(retry.error, "revision-conflict");
  assert.deepEqual(retry.remoteSnapshot, local);
  assert.equal(pushes, 1, "retry must not overwrite an uncertain remote commit");
});


test("locking while encryption is in flight prevents the prepared snapshot from being sent", async () => {
  const server = fakeServer();
  let announceStarted;
  const started = new Promise((resolve) => { announceStarted = resolve; });
  let finishEncryption;
  const crypto = {
    ...Crypto,
    encryptSnapshot: async (...args) => {
      announceStarted();
      await new Promise((resolve) => { finishEncryption = resolve; });
      return Crypto.encryptSnapshot(...args);
    }
  };
  const device = E2ETransport.create({ transport: server.transport, crypto, cryptoOptions: FAST });
  await device.e2e.setup(PASS);

  const pending = device.push({ snapshot: secret, ifMatch: 0 });
  await started;
  device.e2e.lock();
  finishEncryption();

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error, "e2e-state-changed");
  assert.equal(server.seen.length, 0, "no encrypted payload is sent after the vault is locked");
  assert.equal(server.row.revision, 0);
});


test("locking while passphrase re-wrapping is in flight cannot restore stale key state", async () => {
  const server = fakeServer();
  let announceStarted;
  const started = new Promise((resolve) => { announceStarted = resolve; });
  let finishRotation;
  const crypto = {
    ...Crypto,
    rewrapPassphrase: async (...args) => {
      announceStarted();
      await new Promise((resolve) => { finishRotation = resolve; });
      return Crypto.rewrapPassphrase(...args);
    }
  };
  const device = E2ETransport.create({ transport: server.transport, crypto, cryptoOptions: FAST });
  await device.e2e.setup(PASS);

  const pending = device.e2e.changePassphrase("rotated while locking");
  await started;
  device.e2e.lock();
  finishRotation();

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error, "e2e-state-changed");
  assert.equal(device.e2e.state(), "locked");
  await assert.rejects(device.push({ snapshot: secret, ifMatch: 0 }), { code: "e2e-locked" });
  assert.equal(server.seen.length, 0);
});


test("locking while passphrase unlock is in flight cannot restore an unlocked vault", async () => {
  const server = fakeServer();
  const first = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await first.e2e.setup(PASS);
  await first.push({ snapshot: secret, ifMatch: 0 });

  let announceStarted;
  const started = new Promise((resolve) => { announceStarted = resolve; });
  let finishUnlock;
  const crypto = {
    ...Crypto,
    unlockWithPassphrase: async (...args) => {
      announceStarted();
      await new Promise((resolve) => { finishUnlock = resolve; });
      return Crypto.unlockWithPassphrase(...args);
    }
  };
  const device = E2ETransport.create({ transport: server.transport, crypto, cryptoOptions: FAST });
  const pending = device.e2e.unlock(PASS);
  await started;
  device.e2e.lock();
  finishUnlock();

  await assert.rejects(pending, { code: "e2e-state-changed" });
  assert.equal(device.e2e.state(), "locked");
  await assert.rejects(device.pull(), { code: "e2e-locked" });
});

test("locking while decrypt is in flight prevents plaintext from being returned", async () => {
  const server = fakeServer();
  const first = E2ETransport.create({ transport: server.transport, cryptoOptions: FAST });
  await first.e2e.setup(PASS);
  await first.push({ snapshot: secret, ifMatch: 0 });

  let announceStarted;
  const started = new Promise((resolve) => { announceStarted = resolve; });
  let finishDecrypt;
  const crypto = {
    ...Crypto,
    decryptSnapshot: async (...args) => {
      announceStarted();
      await new Promise((resolve) => { finishDecrypt = resolve; });
      return Crypto.decryptSnapshot(...args);
    }
  };
  const device = E2ETransport.create({ transport: server.transport, crypto, cryptoOptions: FAST });
  await device.e2e.unlock(PASS);

  const pending = device.pull();
  await started;
  device.e2e.lock();
  finishDecrypt();

  await assert.rejects(pending, { code: "e2e-state-changed" });
  assert.equal(device.e2e.state(), "locked");
});


test("revoking sync consent during remote read prevents the subsequent push", async () => {
  let announcePull;
  const pullStarted = new Promise((resolve) => { announcePull = resolve; });
  let finishPull;
  let pushes = 0;
  const transport = {
    configured: () => true,
    pull: async () => {
      announcePull();
      await new Promise((resolve) => { finishPull = resolve; });
      return { revision: 0, snapshot: {} };
    },
    push: async () => { pushes++; return { ok: true, revision: 1 }; }
  };
  const sync = CloudSync.create({ transport });
  sync.enable(true);
  const pending = sync.sync({ notes: ["local"] }, null);
  await pullStarted;
  sync.disable();
  finishPull();

  assert.deepEqual(await pending, { ok: false, error: "sync-disabled" });
  assert.equal(pushes, 0, "no write starts after consent is revoked");
  assert.equal(sync.status().lastRevision, null);
});

test("revoking sync consent during an in-flight push does not mark uncertain data as synced", async () => {
  let announcePush;
  const pushStarted = new Promise((resolve) => { announcePush = resolve; });
  let finishPush;
  let remoteRevision = 0;
  const transport = {
    configured: () => true,
    pull: async () => ({ revision: remoteRevision, snapshot: {} }),
    push: async () => {
      announcePush();
      await new Promise((resolve) => { finishPush = resolve; });
      remoteRevision = 1;
      return { ok: true, revision: 1 };
    }
  };
  const sync = CloudSync.create({ transport });
  sync.enable(true);
  const pending = sync.sync({ notes: ["local"] }, null);
  await pushStarted;
  sync.disable();
  finishPush();

  assert.deepEqual(await pending, { ok: false, error: "sync-disabled" });
  assert.equal(remoteRevision, 1, "an already-started request cannot be recalled");
  assert.equal(sync.status().lastRevision, null, "uncertain completion is not committed locally");
  sync.enable(true);
  const retry = await sync.sync({ notes: ["local"] }, null);
  assert.equal(retry.error, "revision-conflict", "retry surfaces the uncertain remote commit instead of overwriting it");
});
