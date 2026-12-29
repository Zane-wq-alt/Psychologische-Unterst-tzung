(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.OporaCloudSync = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /*
   * Optional cloud-sync contract.
   * No provider, network request, credentials, or automatic sync is bundled here.
   * A host application must inject a trusted transport and receive explicit consent.
   */
  function create(options) {
    options = options || {};
    var transport = options.transport || null;
    var enabled = false;
    var enableGeneration = 0;
    var activePushes = [];
    var deletingRemote = false;
    var lastRevision = options.revision == null ? null : options.revision;

    function configured() {
      return !!transport &&
        typeof transport.pull === "function" &&
        typeof transport.push === "function" &&
        (typeof transport.configured !== "function" || transport.configured() === true);
    }

    function status() {
      return {
        enabled: enabled,
        configured: configured(),
        mode: enabled ? "enabled" : "local-only",
        lastRevision: lastRevision
      };
    }

    function enable(consent) {
      if (deletingRemote) return { ok: false, error: "remote-delete-in-progress" };
      if (consent !== true) return { ok: false, error: "explicit-consent-required" };
      if (!configured()) return { ok: false, error: "backend-not-configured" };
      enabled = true;
      enableGeneration += 1;
      return { ok: true, status: status() };
    }

    function disable() {
      enabled = false;
      enableGeneration += 1;
      return { ok: true, status: status() };
    }

    async function sync(localSnapshot, localRevision) {
      if (deletingRemote) return { ok: false, error: "remote-delete-in-progress" };
      if (!enabled) return { ok: false, error: "sync-disabled" };
      var operationGeneration = enableGeneration;
      if (localRevision === undefined) localRevision = lastRevision;
      if (!configured()) return { ok: false, error: "backend-not-configured" };

      var remote;
      try {
        remote = await transport.pull();
      } catch (error) {
        if (operationGeneration !== enableGeneration || !enabled) return { ok: false, error: "sync-disabled" };
        return { ok: false, error: "remote-read-failed", detail: error };
      }
      if (operationGeneration !== enableGeneration || !enabled) return { ok: false, error: "sync-disabled" };

      if (!remote || typeof remote !== "object" || remote.revision === null || remote.revision === undefined) {
        return { ok: false, error: "invalid-remote-response" };
      }
      if (localSnapshot === null || typeof localSnapshot !== "object" || Array.isArray(localSnapshot)) {
        return { ok: false, error: "invalid-local-snapshot" };
      }
      var remoteRevision = remote.revision;
      var remoteSnapshot = remote.snapshot;
      if (!remoteSnapshot || typeof remoteSnapshot !== "object" || Array.isArray(remoteSnapshot)) {
        return { ok: false, error: "invalid-remote-response" };
      }
      if (localRevision === null || localRevision === undefined) {
        if (remoteRevision !== 0) {
          var localEmpty = Object.keys(localSnapshot).length === 0;
          return {
            ok: false, conflict: !localEmpty,
            error: localEmpty ? "remote-available" : "revision-conflict",
            localRevision: null, remoteRevision: remoteRevision, remoteSnapshot: remoteSnapshot
          };
        }
        if (Object.keys(localSnapshot).length === 0) {
          lastRevision = 0;
          return { ok: true, unchanged: true, revision: 0 };
        }
      } else if (localRevision !== 0 && remoteRevision === 0 && Object.keys(remoteSnapshot).length === 0) {
        // The cloud copy is gone (deleted here with a lost response, or from another device).
        // Never merge or restore an empty snapshot and never silently re-upload local data:
        // the caller must reset its revision through an explicit user action.
        return { ok: false, error: "remote-empty", localRevision: localRevision, remoteRevision: 0 };
      } else if (remoteRevision !== localRevision) {
        return {
          ok: false, conflict: true, error: "revision-conflict",
          localRevision: localRevision, remoteRevision: remoteRevision, remoteSnapshot: remoteSnapshot
        };
      }

      try {
        // Register the write synchronously before yielding. A concurrent delete first
        // disables new writes, then waits for every already-started write to settle.
        var pushPromise = Promise.resolve().then(function () {
          return transport.push({ snapshot: localSnapshot, ifMatch: remoteRevision });
        });
        activePushes.push(pushPromise);
        var result;
        try {
          result = await pushPromise;
        } finally {
          var pushIndex = activePushes.indexOf(pushPromise);
          if (pushIndex !== -1) activePushes.splice(pushIndex, 1);
        }
        if (operationGeneration !== enableGeneration || !enabled) return { ok: false, error: "sync-disabled" };
        if (result && result.conflict === true) {
          return {
            ok: false,
            conflict: true,
            error: result.keyWrapsChanged ? "e2e-key-wraps-changed" : "revision-conflict",
            remoteRevision: result.revision == null ? null : result.revision,
            remoteSnapshot: result.snapshot || null
          };
        }
        if (!result || result.ok !== true) {
          return { ok: false, error: "remote-write-rejected", detail: result || null };
        }
        if (result.revision === null || result.revision === undefined) {
          return { ok: false, error: "invalid-remote-response" };
        }
        lastRevision = result.revision;
        return { ok: true, revision: result.revision, bootstrapped: remoteRevision === 0 };
      } catch (error) {
        if (operationGeneration !== enableGeneration || !enabled) return { ok: false, error: "sync-disabled" };
        return { ok: false, error: "remote-write-failed", detail: error };
      }
    }

    async function deleteRemote() {
      // Deletion is a privacy boundary: invalidate reads that have not reached push,
      // prevent new pushes, and let already-started writes finish before deleting.
      if (deletingRemote) return { ok: false, error: "remote-delete-in-progress" };
      if (!configured()) return { ok: false, error: "backend-not-configured" };
      if (!transport || typeof transport.deleteRemote !== "function") {
        return { ok: false, error: "remote-delete-not-supported" };
      }
      deletingRemote = true;
      disable();
      try {
        var writes = activePushes.slice();
        await Promise.all(writes.map(function (pendingWrite) {
          return pendingWrite.catch(function () { return null; });
        }));
        var result = await transport.deleteRemote();
        if (!result || result.ok !== true) {
          return { ok: false, error: "remote-delete-rejected" };
        }
        lastRevision = null;
        return { ok: true };
      } catch (error) {
        return { ok: false, error: "remote-delete-failed", detail: error };
      } finally {
        deletingRemote = false;
      }
    }

    return {
      status: status,
      enable: enable,
      disable: disable,
      sync: sync,
      deleteRemote: deleteRemote
    };
  }

  return { create: create };
});
