"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Auth = require("../src/storage/supabase-auth.js");

function memoryStore() {
  const data = new Map();
  return {
    getItem: (key) => data.has(key) ? data.get(key) : null,
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key)
  };
}
function response(status, value) {
  return { ok: status >= 200 && status < 300, status, text: async () => value == null ? "" : JSON.stringify(value) };
}
function jwt(claims) {
  return "header." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".signature";
}

test("Supabase auth remains inert without public project configuration", async () => {
  let calls = 0;
  const auth = Auth.create({ storage: memoryStore(), fetch: async () => { calls++; return response(200, {}); } });
  assert.equal(auth.configured(), false);
  assert.equal((await auth.sendMagicLink("test@example.com")).error, "supabase-not-configured");
  assert.equal(calls, 0);
});

test("magic-link request uses the configured redirect and public key only", async () => {
  let request;
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key",
    redirectTo: "https://app.example.test/index.html", storage: memoryStore(),
    fetch: async (url, init) => { request = { url, init }; return response(200, {}); }
  });
  assert.deepEqual(await auth.sendMagicLink("person@example.com"), { ok: true });
  assert.match(request.url, /auth\/v1\/otp\?redirect_to=/);
  assert.equal(request.init.headers.apikey, "public-key");
  assert.deepEqual(JSON.parse(request.init.body), { email: "person@example.com", create_user: true });
  assert.equal(request.init.headers.Authorization, undefined);
});

test("callback verifies the one-time token and stores a short-lived session in session storage", async () => {
  const storage = memoryStore();
  let request, cleaned;
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async (url, init) => {
      request = { url, init };
      return response(200, { access_token: "access", refresh_token: "refresh", expires_in: 3600, user: { id: "u1", email: "person@example.com" } });
    }
  });
  const result = await auth.handleCallback(
    { search: "?token_hash=one-time&type=email", pathname: "/index.html", hash: "" },
    { replaceState: (_state, _title, url) => { cleaned = url; } }
  );
  assert.equal(result.ok, true);
  assert.equal(request.url, "https://example.supabase.co/auth/v1/verify");
  assert.deepEqual(JSON.parse(request.init.body), { token_hash: "one-time", type: "email" });
  assert.equal(cleaned, "/index.html");
  assert.equal(auth.getSession().user.email, "person@example.com");
  assert.match(storage.getItem("opora_supabase_session_v1"), /refresh/);
  assert.equal(await auth.getAccessToken(), "access");
});

test("expired sessions refresh once and sign-out clears local session", async () => {
  const storage = memoryStore();
  let requests = [];
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url.includes("grant_type=refresh_token") || url.endsWith("/auth/v1/verify")) return response(200, {
        access_token: "new-access", refresh_token: "new-refresh", expires_in: 3600,
        user: { id: "u1", email: "person@example.com" }
      });
      return response(200, {});
    }
  });
  await auth.handleCallback(
    { search: "?token_hash=one-time&type=magiclink", pathname: "/", hash: "" },
    null
  );
  const stored = JSON.parse(storage.getItem("opora_supabase_session_v1"));
  stored.expires_at = 1;
  storage.setItem("opora_supabase_session_v1", JSON.stringify(stored));
  assert.equal(await auth.getAccessToken(), "new-access");
  assert.match(requests[1].url, /grant_type=refresh_token/);
  assert.deepEqual(await auth.signOut(), { ok: true });
  assert.equal(auth.getSession(), null);
  assert.equal(storage.getItem("opora_supabase_session_v1"), null);
  assert.equal(requests[2].url, "https://example.supabase.co/auth/v1/logout");
});


test("Supabase confirmation URL fragment is accepted and sensitive tokens are removed from the address", async () => {
  const storage = memoryStore();
  let cleaned;
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async () => { throw new Error("fragment callback must not require another token exchange"); }
  });
  const result = await auth.handleCallback(
    { search: "", pathname: "/index.html", hash: "#access_token=" + encodeURIComponent(jwt({ sub: "fragment-user", email: "fragment@example.com" })) + "&refresh_token=fragment-refresh&expires_in=3600&type=magiclink" },
    { replaceState: (_state, _title, url) => { cleaned = url; } }
  );
  assert.equal(result.ok, true);
  assert.equal(auth.getSession().user.id, "fragment-user");
  assert.equal(auth.getSession().user.email, "fragment@example.com");
  assert.equal(cleaned, "/index.html");
  assert.doesNotMatch(cleaned, /access_token|refresh_token/);
});



test("legacy fragment sessions recover the stable user ID from a stored JWT", () => {
  const storage = memoryStore();
  storage.setItem("opora_supabase_session_v1", JSON.stringify({
    access_token: jwt({ sub: "legacy-user", email: "legacy@example.com" }),
    refresh_token: "legacy-refresh",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: null
  }));
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async () => { throw new Error("stored session should not make a request"); }
  });
  assert.equal(auth.getSession().user.id, "legacy-user");
  assert.equal(auth.getSession().user.email, "legacy@example.com");
});

test("fragment callback rejects a token without a stable user subject", async () => {
  const storage = memoryStore();
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async () => { throw new Error("fragment callback must not make a request"); }
  });
  const result = await auth.handleCallback(
    { search: "", pathname: "/", hash: "#access_token=" + encodeURIComponent(jwt({ role: "authenticated" })) + "&refresh_token=r&expires_in=3600&type=magiclink" },
    null
  );
  assert.equal(result.ok, false);
  assert.equal(result.error, "callback-session-failed");
  assert.equal(auth.getSession(), null);
});

test("new-account signup confirmation callback is accepted", async () => {
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage: memoryStore(),
    fetch: async () => response(200, {
      access_token: "signup-access", refresh_token: "signup-refresh", expires_in: 3600,
      user: { id: "new-user", email: "new@example.com" }
    })
  });
  const result = await auth.handleCallback(
    { search: "?token_hash=signup-token&type=signup", pathname: "/", hash: "" },
    null
  );
  assert.equal(result.ok, true);
  assert.equal(auth.getSession().user.email, "new@example.com");
});


test("a temporary refresh network failure preserves the session for a later retry", async () => {
  const storage = memoryStore();
  let refreshAttempts = 0;
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async (url) => {
      if (url.endsWith("/auth/v1/verify")) return response(200, {
        access_token: "initial-access", refresh_token: "valid-refresh", expires_in: 3600,
        user: { id: "u1", email: "person@example.com" }
      });
      if (url.includes("grant_type=refresh_token")) {
        refreshAttempts++;
        if (refreshAttempts === 1) throw new TypeError("network unavailable");
        return response(200, {
          access_token: "renewed-access", refresh_token: "rotated-refresh", expires_in: 3600,
          user: { id: "u1", email: "person@example.com" }
        });
      }
      throw new Error("unexpected request");
    }
  });
  await auth.handleCallback({ search: "?token_hash=one-time&type=email", pathname: "/", hash: "" }, null);
  const expired = JSON.parse(storage.getItem("opora_supabase_session_v1"));
  expired.expires_at = 1;
  storage.setItem("opora_supabase_session_v1", JSON.stringify(expired));

  await assert.rejects(auth.getAccessToken(), /network unavailable/);
  assert.equal(auth.getSession().refresh_token, "valid-refresh");
  assert.notEqual(storage.getItem("opora_supabase_session_v1"), null);

  assert.equal(await auth.getAccessToken(), "renewed-access");
  assert.equal(auth.getSession().refresh_token, "rotated-refresh");
  assert.equal(refreshAttempts, 2);
});

test("an explicit invalid-refresh-token response clears the expired session", async () => {
  const storage = memoryStore();
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async (url) => {
      if (url.endsWith("/auth/v1/verify")) return response(200, {
        access_token: "initial-access", refresh_token: "revoked-refresh", expires_in: 3600,
        user: { id: "u1", email: "person@example.com" }
      });
      return response(400, { error: "invalid_grant" });
    }
  });
  await auth.handleCallback({ search: "?token_hash=one-time&type=email", pathname: "/", hash: "" }, null);
  const expired = JSON.parse(storage.getItem("opora_supabase_session_v1"));
  expired.expires_at = 1;
  storage.setItem("opora_supabase_session_v1", JSON.stringify(expired));

  await assert.rejects(auth.getAccessToken(), /supabase-auth-http-400/);
  assert.equal(auth.getSession(), null);
  assert.equal(storage.getItem("opora_supabase_session_v1"), null);
});


test("concurrent expired-session requests share one refresh-token rotation", async () => {
  const storage = memoryStore();
  let refreshCalls = 0;
  let announceRefresh;
  const refreshStarted = new Promise((resolve) => { announceRefresh = resolve; });
  let finishRefresh;
  const refreshGate = new Promise((resolve) => { finishRefresh = resolve; });
  const auth = Auth.create({
    url: "https://example.supabase.co", anonKey: "public-key", storage,
    fetch: async (url) => {
      if (url.endsWith("/auth/v1/verify")) return response(200, {
        access_token: "initial-access", refresh_token: "single-use-refresh", expires_in: 3600,
        user: { id: "u1", email: "person@example.com" }
      });
      if (url.includes("grant_type=refresh_token")) {
        refreshCalls++;
        announceRefresh();
        await refreshGate;
        return response(200, {
          access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600,
          user: { id: "u1", email: "person@example.com" }
        });
      }
      throw new Error("unexpected request");
    }
  });
  await auth.handleCallback({ search: "?token_hash=one-time&type=email", pathname: "/", hash: "" }, null);
  const expired = JSON.parse(storage.getItem("opora_supabase_session_v1"));
  expired.expires_at = 1;
  storage.setItem("opora_supabase_session_v1", JSON.stringify(expired));
  const first = auth.getAccessToken();
  await refreshStarted;
  const second = auth.getAccessToken();
  finishRefresh();
  assert.deepEqual(await Promise.all([first, second]), ["rotated-access", "rotated-access"]);
  assert.equal(refreshCalls, 1);
  assert.equal(auth.getSession().refresh_token, "rotated-refresh");
});
