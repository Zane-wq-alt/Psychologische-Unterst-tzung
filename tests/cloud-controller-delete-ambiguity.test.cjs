"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const CloudSync = require("../src/storage/cloud-sync.js");
const Controller = require("../src/storage/cloud-controller.js");

global.OporaCloudSync = CloudSync;

function fakeAuth() {
  const session = { user: { id: "account-a", email: "person@example.com" } };
  return {
    getSession: () => session,
    sendMagicLink: async () => ({ ok: true }),
    signOut: async () => ({ ok: true }),
    getAccessToken: async () => "token"
  };
}

function e2eStub(state) {
  return {
    state: () => state.key,
    lock: () => { state.key = "locked"; state.locks++; return { ok: true }; }
  };
}

test("a lost deleteRemote response keeps E2E keys unlocked and a retry converges", async () => {
  const state = { key: "unlocked", locks: 0 };
  let serverHasData = true;
  let calls = 0;
  const transport = {
    configured: () => true,
    pull: async () => ({ revision: serverHasData ? 3 : 0, snapshot: {} }),
    push: async () => ({ ok: true, revision: 4 }),
    deleteRemote: async () => {
      calls++;
      serverHasData = false;
      if (calls === 1) throw new Error("response lost");
      return { ok: true };
    },
    e2e: e2eStub(state)
  };
  const controller = Controller.create({ config: {}, auth: fakeAuth(), transport });
  assert.equal(controller.enable(true).ok, true);

  const first = await controller.deleteRemote();
  assert.equal(first.ok, false);
  assert.equal(first.error, "remote-delete-failed");
  assert.equal(state.key, "unlocked", "keys must survive an ambiguous delete outcome");
  assert.equal(state.locks, 0);
  assert.equal(controller.status().enabled, false, "sync stays disabled after the failed delete");

  const second = await controller.deleteRemote();
  assert.equal(second.ok, true);
  assert.equal(calls, 2);
  assert.equal(state.key, "locked");
  assert.equal(state.locks, 1);
  assert.equal(controller.pendingRemote(), null);
});

test("after a lost deleteRemote response an empty remote is reported as remote-empty and never merged, restored or overwritten", async () => {
  const state = { key: "unlocked", locks: 0 };
  let pushes = 0;
  const transport = {
    configured: () => true,
    pull: async () => ({ revision: 0, snapshot: {} }),
    push: async () => { pushes++; return { ok: true, revision: 1 }; },
    deleteRemote: async () => { throw new Error("response lost"); },
    e2e: e2eStub(state)
  };
  const controller = Controller.create({ config: {}, auth: fakeAuth(), transport, revision: 3 });
  assert.equal(controller.enable(true).ok, true);
  assert.equal((await controller.deleteRemote()).error, "remote-delete-failed");
  assert.equal(controller.enable(true).ok, true);

  const result = await controller.sync({ ci: ["local entry"] }, 3);
  assert.equal(result.error, "remote-empty");
  assert.equal(result.remoteSnapshot, undefined, "an empty snapshot must not reach the merge/restore flow");
  assert.equal(pushes, 0, "local data must not be pushed over an unknown remote state");
  assert.equal(controller.pendingRemote(), null);
});
