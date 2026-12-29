"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const CloudSync = require("../src/storage/cloud-sync.js");
const Controller = require("../src/storage/cloud-controller.js");

global.OporaCloudSync = CloudSync;

function fakeAuth(signedIn) {
  let session = signedIn ? { user: { email: "person@example.com" } } : null;
  return {
    getSession: () => session,
    sendMagicLink: async () => ({ ok: true }),
    signOut: async () => { session = null; return { ok: true }; },
    getAccessToken: async () => "token"
  };
}


test("fragment callback account switch locks the previous vault and revokes its consent", async () => {
  const Auth = require("../src/storage/supabase-auth.js");
  const storage = (() => {
    const data = new Map();
    return {
      getItem: (key) => data.has(key) ? data.get(key) : null,
      setItem: (key, value) => data.set(key, String(value)),
      removeItem: (key) => data.delete(key)
    };
  })();
  const jwt = (claims) => "header." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature";
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async () => { throw new Error("fragment callback must not make a request"); }
  });
  const callback = (id, email) => auth.handleCallback({
    search: "", pathname: "/",
    hash: "#access_token=" + encodeURIComponent(jwt({ sub: id, email })) +
      "&refresh_token=refresh-" + id + "&expires_in=3600&type=magiclink"
  }, null);

  await callback("account-a", "a@example.com");
  let keyState = "unlocked";
  let locks = 0;
  const transport = {
    configured: () => true,
    pull: async () => ({ revision: 0, snapshot: {} }),
    push: async () => ({ ok: true, revision: 1 }),
    deleteRemote: async () => ({ ok: true }),
    e2e: {
      state: () => keyState,
      lock: () => { keyState = "locked"; locks++; return { ok: true }; }
    }
  };
  const controller = Controller.create({ config: {}, auth, transport });
  assert.equal(controller.status().signedIn, true);
  assert.equal(controller.enable(true).ok, true);
  assert.equal(controller.status().enabled, true);

  await callback("account-b", "b@example.com");
  const switched = controller.status();
  assert.equal(switched.signedIn, false);
  assert.equal(switched.enabled, false);
  assert.equal(switched.e2e, "locked");
  assert.equal(locks, 1);

  const fresh = controller.status();
  assert.equal(fresh.signedIn, true);
  assert.equal(fresh.email, "b@example.com");
  assert.equal(fresh.enabled, false);
  assert.equal(fresh.e2e, "locked");
});

test("cloud controller stays disabled and unconfigured without backend settings", () => {
  const controller = Controller.create({ config: {}, auth: fakeAuth(false), transport: { configured: () => false, pull: async () => ({}), push: async () => ({}) } });
  assert.deepEqual(controller.status(), {
    configured: false, enabled: false, signedIn: false, email: null, revision: null,
    e2e: "off", recoveryKeyPending: false, pendingRemote: false
  });
  assert.match(controller.render(), /Backend не настроен/);
});

test("cloud controller requires sign-in and a separate consent before enabling", () => {
  const transport = { configured: () => true, pull: async () => ({ revision: 0, snapshot: {} }), push: async () => ({ ok: true, revision: 1 }) };
  const signedOut = Controller.create({ config: {}, auth: fakeAuth(false), transport });
  assert.equal(signedOut.enable(true).error, "auth-required");
  const signedIn = Controller.create({ config: {}, auth: fakeAuth(true), transport });
  assert.equal(signedIn.enable(false).error, "explicit-consent-required");
  assert.equal(signedIn.enable(true).ok, true);
  assert.match(signedIn.render(), /Синхронизировать сейчас/);
  assert.match(signedIn.render(), /end-to-end encrypted/);
});

test("cloud controller exposes a remote conflict for explicit restore, never silent replacement", async () => {
  const transport = {
    configured: () => true,
    pull: async () => ({ revision: 5, snapshot: { remote: true } }),
    push: async () => { throw new Error("must not push on unknown revision"); }
  };
  const controller = Controller.create({ config: {}, auth: fakeAuth(true), transport });
  controller.enable(true);
  const result = await controller.sync({ local: true }, null);
  assert.equal(result.error, "revision-conflict");
  assert.deepEqual(controller.pendingRemote(), { snapshot: { remote: true }, revision: 5 });
  assert.match(controller.render(), /Восстановить удалённую копию поверх локальной/);
});

test("deleting remote data requires sign-in but remains available while sync is disabled", async () => {
  let deletes = 0;
  const transport = {
    configured: () => true, pull: async () => ({ revision: 0, snapshot: {} }),
    push: async () => ({ ok: true, revision: 1 }),
    deleteRemote: async () => { deletes++; return { ok: true }; }
  };
  const signedOut = Controller.create({ config: {}, auth: fakeAuth(false), transport });
  assert.equal((await signedOut.deleteRemote()).error, "auth-required");
  const signedIn = Controller.create({ config: {}, auth: fakeAuth(true), transport });
  assert.equal(signedIn.status().enabled, false);
  assert.equal((await signedIn.deleteRemote()).ok, true);
  assert.equal(deletes, 1);
  assert.equal(signedIn.status().signedIn, true);
  assert.equal(signedIn.status().enabled, false);
});
 
test("lost authentication locks E2E keys and disables sync after a failed network request", async () => {
  let session = { user: { email: "person@example.com" } };
  let keyState = "unlocked";
  const auth = {
    getSession: () => session,
    signOut: async () => { session = null; return { ok: true }; },
    getAccessToken: async () => "token"
  };
  const transport = {
    configured: () => true,
    pull: async () => { session = null; const error = new Error("session expired"); error.code = "supabase-auth-required"; throw error; },
    push: async () => ({ ok: true, revision: 1 }),
    deleteRemote: async () => ({ ok: true }),
    e2e: {
      state: () => keyState,
      lock: () => { keyState = "locked"; return { ok: true }; }
    }
  };
  const controller = Controller.create({ config: {}, auth, transport });
  assert.equal(controller.enable(true).ok, true);
  assert.equal(controller.status().e2e, "unlocked");

  const result = await controller.sync({ ci: [] }, null);
  assert.equal(result.error, "auth-required");
  const status = controller.status();
  assert.equal(status.signedIn, false);
  assert.equal(status.enabled, false);
  assert.equal(status.e2e, "locked");
  assert.equal(status.pendingRemote, false);
});


test("switching accounts during sync locks the old vault and discards the old result", async () => {
  let session = { user: { id: "account-a", email: "a@example.com" } };
  let keyState = "unlocked";
  let syncEnabled = false;
  let finishSync;
  const sync = {
    enable: (consent) => { if (consent !== true) return { ok: false }; syncEnabled = true; return { ok: true }; },
    disable: () => { syncEnabled = false; return { ok: true }; },
    status: () => ({ enabled: syncEnabled, lastRevision: 3 }),
    sync: async () => await new Promise((resolve) => { finishSync = resolve; }),
    deleteRemote: async () => ({ ok: true })
  };
  const auth = {
    getSession: () => session,
    configured: () => true,
    signOut: async () => { session = null; return { ok: true }; }
  };
  const transport = {
    configured: () => true,
    e2e: {
      state: () => keyState,
      lock: () => { keyState = "locked"; return { ok: true }; }
    }
  };
  const controller = Controller.create({ config: {}, auth, transport, sync });

  assert.equal(controller.status().signedIn, true);
  assert.equal(controller.enable(true).ok, true);
  const pending = controller.sync({ ci: ["private account A data"] }, 3);
  await Promise.resolve();
  session = { user: { id: "account-b", email: "b@example.com" } };

  const switched = controller.status();
  assert.equal(switched.signedIn, false, "the switch is rejected for the current operation");
  assert.equal(switched.enabled, false);
  assert.equal(switched.e2e, "locked");
  finishSync({ ok: true, revision: 4 });

  const result = await pending;
  assert.deepEqual(result, { ok: false, error: "auth-required" });
  assert.equal(controller.status().signedIn, true, "the new account can be used after fresh vault unlock");
  assert.equal(controller.status().e2e, "locked");
  assert.equal(controller.status().pendingRemote, false);
});


test("default Supabase transport refuses a request when the active account changes mid-operation", async () => {
  const SupabaseTransport = require("../src/storage/supabase-transport.js");
  const E2ETransport = require("../src/storage/e2e-transport.js");
  const E2ECrypto = require("../src/storage/e2e-crypto.js");
  global.OporaSupabaseTransport = SupabaseTransport;
  global.OporaE2ETransport = E2ETransport;
  global.OporaE2ECrypto = E2ECrypto;

  let reads = 0;
  let tokenRequests = 0;
  const auth = {
    configured: () => true,
    getSession: () => {
      reads++;
      return { user: { id: reads < 2 ? "account-a" : "account-b" } };
    },
    getAccessToken: async () => { tokenRequests++; return "token-for-current-account"; },
    sendMagicLink: async () => ({ ok: true }),
    signOut: async () => ({ ok: true })
  };
  const controller = Controller.create({
    config: { url: "https://example.supabase.co", anonKey: "public-key" },
    auth,
    fetch: async () => { throw new Error("request must be stopped before fetch"); }
  });

  const result = await controller.e2eStart("a long enough passphrase", "a long enough passphrase");
  assert.deepEqual(result, { ok: false, error: "auth-required" });
  assert.equal(tokenRequests, 0, "the new account must not receive the old account's request");
  assert.equal(controller.status().e2e, "locked");

  delete global.OporaSupabaseTransport;
  delete global.OporaE2ETransport;
  delete global.OporaE2ECrypto;
});


test("successful remote deletion locks the local E2E vault and clears pending recovery material", async () => {
  let keyState = "unlocked";
  let locks = 0;
  const transport = {
    configured: () => true,
    pull: async () => ({ revision: 0, snapshot: {} }),
    push: async () => ({ ok: true, revision: 1 }),
    deleteRemote: async () => ({ ok: true }),
    e2e: {
      state: () => keyState,
      lock: () => { keyState = "locked"; locks++; return { ok: true }; }
    }
  };
  const controller = Controller.create({ config: {}, auth: fakeAuth(true), transport });
  assert.equal(controller.enable(true).ok, true);
  assert.equal(controller.status().e2e, "unlocked");

  const result = await controller.deleteRemote();
  assert.equal(result.ok, true);
  assert.equal(controller.status().enabled, false);
  assert.equal(controller.status().e2e, "locked");
  assert.equal(locks, 1);
});
