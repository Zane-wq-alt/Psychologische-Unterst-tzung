"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const CloudSync = require("../src/storage/cloud-sync.js");
const Privacy = require("../src/features/privacy.js");

test("cloud sync is local-only by default and makes no transport calls", async () => {
  let calls = 0;
  const sync = CloudSync.create({
    transport: {
      pull: async () => { calls++; return { revision: 1, snapshot: {} }; },
      push: async () => { calls++; return { ok: true, revision: 2 }; }
    }
  });

  assert.deepEqual(sync.status(), { enabled: false, configured: true, mode: "local-only", lastRevision: null });
  const result = await sync.sync({}, 1);
  assert.equal(result.error, "sync-disabled");
  assert.equal(calls, 0);
});

test("cloud sync requires explicit consent and a configured backend", () => {
  const noBackend = CloudSync.create();
  assert.equal(noBackend.enable(true).error, "backend-not-configured");
  assert.equal(noBackend.status().enabled, false);

  const configured = CloudSync.create({ transport: { pull: async () => ({}), push: async () => ({ ok: true }) } });
  assert.equal(configured.enable(false).error, "explicit-consent-required");
  assert.equal(configured.status().enabled, false);
  assert.equal(configured.enable(true).ok, true);
});

test("revision mismatch returns a conflict and never overwrites remote data", async () => {
  let writes = 0;
  const sync = CloudSync.create({
    transport: {
      pull: async () => ({ revision: "remote-v2", snapshot: { marker: "remote" } }),
      push: async () => { writes++; return { ok: true, revision: "remote-v3" }; }
    }
  });
  sync.enable(true);

  const result = await sync.sync({ marker: "local" }, "local-v1");
  assert.equal(result.conflict, true);
  assert.equal(result.error, "revision-conflict");
  assert.deepEqual(result.remoteSnapshot, { marker: "remote" });
  assert.equal(writes, 0);
});

test("matching revisions use conditional write and can be disabled", async () => {
  let request;
  const sync = CloudSync.create({
    transport: {
      pull: async () => ({ revision: "v1", snapshot: {} }),
      push: async (payload) => { request = payload; return { ok: true, revision: "v2" }; }
    }
  });
  sync.enable(true);
  const result = await sync.sync({ safe: true }, "v1");

  assert.equal(result.ok, true);
  assert.equal(result.revision, "v2");
  assert.deepEqual(request, { snapshot: { safe: true }, ifMatch: "v1" });
  sync.disable();
  assert.equal(sync.status().enabled, false);
});

test("privacy center describes current local-only state without exposing record contents", () => {
  const html = Privacy.render({
    cloud: { enabled: false, configured: false },
    data: { ci: [{ privateNote: "do not render this" }], chat: [{ c: "secret" }] }
  });

  assert.match(html, /Центр приватности/);
  assert.match(html, /Генеративный ИИ и передача записей ИИ-сервисам: отключены/);
  assert.match(html, /Облачная синхронизация: выключена/);
  assert.match(html, /ci: 1/);
  assert.doesNotMatch(html, /do not render this|secret/);
});


test("cloud compare-and-swap conflict is surfaced without treating it as success", async () => {
  const sync = CloudSync.create({
    transport: {
      pull: async () => ({ revision: "v1", snapshot: {} }),
      push: async () => ({ ok: false, conflict: true, revision: "v2" })
    }
  });
  sync.enable(true);
  const result = await sync.sync({ marker: "local" }, "v1");

  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.equal(result.error, "revision-conflict");
  assert.equal(result.remoteRevision, "v2");
});

test("cloud sync rejects remote responses without a revision", async () => {
  let writes = 0;
  const sync = CloudSync.create({ transport: { pull: async () => ({ snapshot: {} }), push: async () => { writes++; return { ok: true, revision: "v2" }; } } });
  sync.enable(true);
  const result = await sync.sync({}, null);
  assert.equal(result.ok, false);
  assert.equal(result.error, "invalid-remote-response");
  assert.equal(writes, 0);
});

test("cloud sync rejects invalid local snapshots before writing", async () => {
  let writes = 0;
  const sync = CloudSync.create({ transport: { pull: async () => ({ revision: "v1" }), push: async () => { writes++; return { ok: true, revision: "v2" }; } } });
  sync.enable(true);
  const result = await sync.sync(["not", "a", "state-object"], "v1");
  assert.equal(result.ok, false);
  assert.equal(result.error, "invalid-local-snapshot");
  assert.equal(writes, 0);
});

test("cloud sync does not report success when backend omits its new revision", async () => {
  const sync = CloudSync.create({ transport: { pull: async () => ({ revision: "v1" }), push: async () => ({ ok: true }) } });
  sync.enable(true);
  const result = await sync.sync({ marker: "local" }, "v1");
  assert.equal(result.ok, false);
  assert.equal(result.error, "invalid-remote-response");
});

test("remote deletion is a separate explicit action and does not require sync enablement", async () => {
  let deleted = 0;
  const sync = CloudSync.create({ transport: { pull: async () => ({ revision: "v1" }), push: async () => ({ ok: true, revision: "v2" }), deleteRemote: async () => { deleted++; return { ok: true }; } } });
  assert.equal(sync.status().enabled, false);
  assert.equal((await sync.deleteRemote()).ok, true);
  assert.equal(deleted, 1);

  const unsupported = CloudSync.create({ transport: { pull: async () => ({ revision: 0 }), push: async () => ({ ok: true, revision: 1 }) } });
  assert.equal((await unsupported.deleteRemote()).error, "remote-delete-not-supported");
});

test("first sync bootstraps an empty remote with the local snapshot after consent", async () => {
  let pushed;
  const sync = CloudSync.create({ transport: {
    pull: async () => ({ revision: 0, snapshot: {} }),
    push: async (payload) => { pushed = payload; return { ok: true, revision: 1 }; }
  }});
  sync.enable(true);
  const result = await sync.sync({ ci: [{ d: "local" }] });
  assert.equal(result.ok, true);
  assert.equal(result.bootstrapped, true);
  assert.equal(result.revision, 1);
  assert.deepEqual(pushed, { snapshot: { ci: [{ d: "local" }] }, ifMatch: 0 });
  assert.equal(sync.status().lastRevision, 1);
});

test("first sync never overwrites an existing remote snapshot without a known revision", async () => {
  let writes = 0;
  const sync = CloudSync.create({ transport: {
    pull: async () => ({ revision: 7, snapshot: { remote: true } }),
    push: async () => { writes++; return { ok: true, revision: 8 }; }
  }});
  sync.enable(true);
  const result = await sync.sync({ local: true });
  assert.equal(result.ok, false);
  assert.equal(result.conflict, true);
  assert.equal(result.error, "revision-conflict");
  assert.deepEqual(result.remoteSnapshot, { remote: true });
  assert.equal(writes, 0);
});

test("an empty local profile can discover remote data without replacing either side", async () => {
  let writes = 0;
  const sync = CloudSync.create({ transport: {
    pull: async () => ({ revision: 3, snapshot: { remote: true } }),
    push: async () => { writes++; return { ok: true, revision: 4 }; }
  }});
  sync.enable(true);
  const result = await sync.sync({});
  assert.equal(result.ok, false);
  assert.equal(result.error, "remote-available");
  assert.deepEqual(result.remoteSnapshot, { remote: true });
  assert.equal(writes, 0);
});

test("empty local and remote profiles do not create unnecessary cloud writes", async () => {
  let writes = 0;
  const sync = CloudSync.create({ transport: {
    pull: async () => ({ revision: 0, snapshot: {} }),
    push: async () => { writes++; return { ok: true, revision: 1 }; }
  }});
  sync.enable(true);
  const result = await sync.sync({});
  assert.deepEqual(result, { ok: true, unchanged: true, revision: 0 });
  assert.equal(writes, 0);
});

test("privacy center reports blocked local storage and backup count accurately", () => {
  const html = Privacy.render({
    cloud: { enabled: false, configured: false },
    local: { available: false, blocked: true },
    backups: [{ key: "one" }, { key: "two" }],
    data: {}
  });
  assert.match(html, /защищённый режим/);
  assert.match(html, /Локальные резервные копии в этом браузере: 2/);
  assert.match(html, /Облачная синхронизация: выключена/);
});


test("cloud sync can be retried after a temporary offline read failure", async () => {
  let online = false;
  let pulls = 0;
  let pushes = 0;
  const sync = CloudSync.create({ transport: {
    pull: async () => {
      pulls++;
      if (!online) throw new Error("offline");
      return { revision: 0, snapshot: {} };
    },
    push: async () => { pushes++; return { ok: true, revision: 1 }; }
  }});
  sync.enable(true);

  const first = await sync.sync({ ci: [{ d: "local" }] }, null);
  assert.equal(first.ok, false);
  assert.equal(first.error, "remote-read-failed");
  assert.equal(sync.status().enabled, true);
  assert.equal(pushes, 0);

  online = true;
  const retry = await sync.sync({ ci: [{ d: "local" }] }, null);
  assert.equal(retry.ok, true);
  assert.equal(retry.revision, 1);
  assert.equal(pulls, 2);
  assert.equal(pushes, 1);
});

test("a lost push response is recovered as a revision conflict, never a blind overwrite", async () => {
  const row = { revision: 0, snapshot: {} };
  let loseFirstResponse = true;
  const sync = CloudSync.create({ transport: {
    pull: async () => ({ revision: row.revision, snapshot: JSON.parse(JSON.stringify(row.snapshot)) }),
    push: async ({ snapshot, ifMatch }) => {
      if (ifMatch !== row.revision) {
        return { ok: false, conflict: true, revision: row.revision, snapshot: row.snapshot };
      }
      row.revision++;
      row.snapshot = JSON.parse(JSON.stringify(snapshot));
      if (loseFirstResponse) {
        loseFirstResponse = false;
        throw new Error("connection lost after server commit");
      }
      return { ok: true, revision: row.revision };
    }
  }});
  sync.enable(true);

  const first = await sync.sync({ ci: [{ d: "local" }] }, null);
  assert.equal(first.ok, false);
  assert.equal(first.error, "remote-write-failed");
  assert.equal(row.revision, 1);

  const retry = await sync.sync({ ci: [{ d: "local" }] }, null);
  assert.equal(retry.ok, false);
  assert.equal(retry.error, "revision-conflict");
  assert.equal(retry.remoteRevision, 1);
  assert.deepEqual(retry.remoteSnapshot, { ci: [{ d: "local" }] });
  assert.equal(row.revision, 1, "retry must not overwrite an already committed snapshot");
});


test("remote deletion invalidates a sync still waiting for its remote read", async () => {
  let finishPull;
  let announcePull;
  const pullStarted = new Promise((resolve) => { announcePull = resolve; });
  let pushes = 0;
  let deletes = 0;
  const sync = CloudSync.create({ transport: {
    pull: async () => {
      announcePull();
      await new Promise((resolve) => { finishPull = resolve; });
      return { revision: 0, snapshot: {} };
    },
    push: async () => { pushes++; return { ok: true, revision: 1 }; },
    deleteRemote: async () => { deletes++; return { ok: true }; }
  }});
  sync.enable(true);

  const pendingSync = sync.sync({ notes: ["local"] }, null);
  await pullStarted;
  const deleted = await sync.deleteRemote();
  assert.equal(deleted.ok, true);
  finishPull();

  assert.deepEqual(await pendingSync, { ok: false, error: "sync-disabled" });
  assert.equal(pushes, 0, "a read started before deletion must not lead to a later push");
  assert.equal(deletes, 1);
  assert.equal(sync.status().enabled, false);
  assert.equal(sync.status().lastRevision, null);
});

test("remote deletion waits for an in-flight push and deletes after it settles", async () => {
  let finishPush;
  let announcePush;
  const pushStarted = new Promise((resolve) => { announcePush = resolve; });
  const order = [];
  const sync = CloudSync.create({ transport: {
    pull: async () => ({ revision: 0, snapshot: {} }),
    push: async () => {
      order.push("push-start");
      announcePush();
      await new Promise((resolve) => { finishPush = resolve; });
      order.push("push-committed");
      return { ok: true, revision: 1 };
    },
    deleteRemote: async () => { order.push("delete"); return { ok: true }; }
  }});
  sync.enable(true);

  const pendingSync = sync.sync({ notes: ["local"] }, null);
  await pushStarted;
  const pendingDelete = sync.deleteRemote();
  await Promise.resolve();
  assert.deepEqual(order, ["push-start"], "delete must wait for an already-started write");
  finishPush();

  assert.deepEqual(await pendingSync, { ok: false, error: "sync-disabled" });
  assert.deepEqual(await pendingDelete, { ok: true });
  assert.deepEqual(order, ["push-start", "push-committed", "delete"]);
  assert.equal(sync.status().enabled, false);
  assert.equal(sync.status().lastRevision, null);
});


test("cloud sync cannot be re-enabled or started while remote deletion is in progress", async () => {
  let finishDelete;
  let announceDelete;
  const deleteStarted = new Promise((resolve) => { announceDelete = resolve; });
  let pulls = 0;
  const sync = CloudSync.create({ transport: {
    pull: async () => { pulls++; return { revision: 0, snapshot: {} }; },
    push: async () => ({ ok: true, revision: 1 }),
    deleteRemote: async () => {
      announceDelete();
      await new Promise((resolve) => { finishDelete = resolve; });
      return { ok: true };
    }
  }});
  sync.enable(true);

  const pendingDelete = sync.deleteRemote();
  await deleteStarted;
  assert.equal(sync.enable(true).error, "remote-delete-in-progress");
  assert.equal((await sync.sync({ notes: ["must stay local"] }, null)).error, "remote-delete-in-progress");
  assert.equal(pulls, 0, "no new remote read may begin during deletion");

  finishDelete();
  assert.deepEqual(await pendingDelete, { ok: true });
  assert.equal(sync.status().enabled, false);
  assert.equal(sync.status().lastRevision, null);
  assert.equal(sync.enable(true).ok, true, "sync can be explicitly re-enabled after deletion settles");
});
