/* Обёртка над транспортом: снимок шифруется на устройстве перед отправкой
   и расшифровывается после получения. Остальной код синхронизации (cloud-sync.js)
   видит обычные снимки и не меняется. Ключ живёт только в памяти страницы:
   после перезагрузки облако нужно разблокировать фразой или ключом восстановления. */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.OporaE2ETransport = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  function create(options) {
    options = options || {};
    var inner = options.transport;
    var crypto = options.crypto || root.OporaE2ECrypto;
    var cryptoOptions = options.cryptoOptions || {};
    var dek = null;
    var wraps = null;
    var wrapsDirty = false; // новая обёртка ключа ещё не отправлена в облако
    var wrapsBaseFingerprint = null; // облачная версия обёрток до локальной смены фразы
    var wrapsGeneration = 0; // меняется при смене обёрток или блокировке

    function fail(code) { var error = new Error(code); error.code = code; return error; }

    function state() {
      if (dek) return "unlocked";
      return "locked";
    }

    // JSONB may reorder object keys, so compare only the defined wrap fields.
    function wrapsFingerprint(value) {
      if (!Array.isArray(value)) return "";
      return JSON.stringify(value.map(function (item) {
        return {
          type: item && item.type,
          kdf: item && item.kdf,
          iter: item && item.iter,
          salt: item && item.salt,
          iv: item && item.iv,
          wk: item && item.wk
        };
      }).sort(function (a, b) { return String(a.type).localeCompare(String(b.type)); }));
    }

    // Что лежит в облаке: ничего / зашифрованный снимок. Открытый (нешифрованный) снимок отвергается.
    async function probe() {
      var probeGeneration = wrapsGeneration;
      var remote = await inner.pull();
      if (probeGeneration !== wrapsGeneration) throw fail("e2e-state-changed");
      if (!remote || remote.revision === 0 || remote.revision === undefined) {
        if (dek) {
          lock();
          throw fail("e2e-vault-removed");
        }
        return { exists: false, revision: 0 };
      }
      if (!crypto.isEnvelope(remote.snapshot)) throw fail("e2e-not-encrypted");
      crypto.checkEnvelope(remote.snapshot, cryptoOptions);
      var remoteFingerprint = wrapsFingerprint(remote.snapshot.wraps);
      if (dek && wraps) {
        var expectedFingerprint = wrapsDirty ? wrapsBaseFingerprint : wrapsFingerprint(wraps);
        if (expectedFingerprint && expectedFingerprint !== remoteFingerprint) {
          lock();
          throw fail("e2e-key-wraps-changed");
        }
        if (!wrapsDirty) wraps = remote.snapshot.wraps;
      } else {
        wraps = remote.snapshot.wraps;
      }
      return { exists: true, revision: remote.revision };
    }

    async function setup(passphrase) {
      var operationGeneration = wrapsGeneration;
      var found = await probe();
      if (operationGeneration !== wrapsGeneration) throw fail("e2e-state-changed");
      if (found.exists) throw fail("e2e-already-initialized");
      var vault = await crypto.createVault(passphrase, cryptoOptions);
      if (operationGeneration !== wrapsGeneration) throw fail("e2e-state-changed");
      dek = vault.dek;
      wraps = vault.wraps;
      return { recoveryKey: vault.recoveryKey };
    }

    async function unlock(passphrase) {
      var operationGeneration = wrapsGeneration;
      var found = await probe();
      if (operationGeneration !== wrapsGeneration) throw fail("e2e-state-changed");
      if (!found.exists) throw fail("e2e-not-initialized");
      var targetWraps = wraps;
      var nextDek = await crypto.unlockWithPassphrase(targetWraps, passphrase, cryptoOptions);
      if (operationGeneration !== wrapsGeneration || wraps !== targetWraps) throw fail("e2e-state-changed");
      dek = nextDek;
      return { ok: true };
    }

    async function unlockWithRecovery(recoveryKey) {
      var operationGeneration = wrapsGeneration;
      var found = await probe();
      if (operationGeneration !== wrapsGeneration) throw fail("e2e-state-changed");
      if (!found.exists) throw fail("e2e-not-initialized");
      var targetWraps = wraps;
      var nextDek = await crypto.unlockWithRecovery(targetWraps, recoveryKey, cryptoOptions);
      if (operationGeneration !== wrapsGeneration || wraps !== targetWraps) throw fail("e2e-state-changed");
      dek = nextDek;
      return { ok: true };
    }

    async function changePassphrase(newPassphrase) {
      if (!dek || !wraps) throw fail("e2e-locked");
      var currentDek = dek;
      var currentWraps = wraps;
      // Invalidate any encryption already in progress before awaiting KDF work.
      wrapsGeneration += 1;
      var rotationGeneration = wrapsGeneration;
      var nextWraps = await crypto.rewrapPassphrase(currentDek, currentWraps, newPassphrase, cryptoOptions);
      // A lock or another rotation may have happened while the KDF was running.
      if (rotationGeneration !== wrapsGeneration || dek !== currentDek || wraps !== currentWraps) {
        return { ok: false, error: "e2e-state-changed" };
      }
      wrapsBaseFingerprint = wrapsFingerprint(currentWraps);
      wraps = nextWraps;
      wrapsDirty = true;
      return { ok: true, needsSync: true };
    }

    function lock() { wrapsGeneration += 1; dek = null; wraps = null; wrapsDirty = false; wrapsBaseFingerprint = null; return { ok: true }; }

    async function pull() {
      var pullGeneration = wrapsGeneration;
      var pullDek = dek;
      var remote = await inner.pull();
      if (pullGeneration !== wrapsGeneration || pullDek !== dek) throw fail("e2e-state-changed");
      if (!remote || remote.revision === 0) return remote;
      if (!pullDek) throw fail("e2e-locked");
      if (crypto.isEnvelope(remote.snapshot)) {
        var remoteWrapsFingerprint = wrapsFingerprint(remote.snapshot.wraps);
        var expectedFingerprint = wrapsDirty ? wrapsBaseFingerprint : wrapsFingerprint(wraps);
        if (expectedFingerprint && expectedFingerprint !== remoteWrapsFingerprint) {
          lock();
          throw fail("e2e-key-wraps-changed");
        }
        if (!wrapsDirty) wraps = remote.snapshot.wraps;
      }
      var snapshot = await crypto.decryptSnapshot(pullDek, remote.snapshot, cryptoOptions);
      if (pullGeneration !== wrapsGeneration || pullDek !== dek) throw fail("e2e-state-changed");
      return { revision: remote.revision, snapshot: snapshot };
    }

    async function push(payload) {
      if (!dek || !wraps) throw fail("e2e-locked");
      // Keep the exact key wrappers used for this envelope. A passphrase change
      // may complete while encryption or the network request is still in flight.
      var pushGeneration = wrapsGeneration;
      var pushWraps = wraps;
      var envelope = await crypto.encryptSnapshot(dek, pushWraps, payload.snapshot);
      // Locking or rotating the passphrase during encryption invalidates this
      // prepared envelope. Do not start a network write with stale key state.
      if (pushGeneration !== wrapsGeneration || !dek || !wraps) {
        return { ok: false, error: "e2e-state-changed" };
      }
      var result = await inner.push({ snapshot: envelope, ifMatch: payload.ifMatch });
      if (result && result.ok === true && pushGeneration === wrapsGeneration && dek && wraps) {
        wrapsDirty = false;
        wrapsBaseFingerprint = wrapsFingerprint(pushWraps);
      }
      if (result && result.snapshot) {
        // A concurrent passphrase rotation can happen after pull() but before this
        // compare-and-swap push. Never keep using stale wrappers from that race.
        var expectedFingerprint = wrapsDirty ? wrapsBaseFingerprint : wrapsFingerprint(wraps);
        if (crypto.isEnvelope(result.snapshot) && expectedFingerprint &&
            expectedFingerprint !== wrapsFingerprint(result.snapshot.wraps)) {
          lock();
          result.snapshot = null;
          result.keyWrapsChanged = true;
          return result;
        }
        // A conflict from a different vault must not expose or overwrite its data.
        try { result.snapshot = await crypto.decryptSnapshot(dek, result.snapshot, cryptoOptions); }
        catch (_) { result.snapshot = null; }
      }
      return result;
    }

    return {
      configured: function () { return !!inner && typeof inner.configured === "function" ? inner.configured() : !!inner; },
      pull: pull,
      push: push,
      deleteRemote: function () { return inner.deleteRemote(); },
      e2e: { state: state, probe: probe, setup: setup, unlock: unlock, unlockWithRecovery: unlockWithRecovery,
        changePassphrase: changePassphrase, lock: lock }
    };
  }

  return { create: create };
});
