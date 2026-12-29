(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.OporaSupabaseAuth = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function create(options) {
    options = options || {};
    var url = String(options.url || "").replace(/\/$/, "");
    var anonKey = options.anonKey || "";
    var redirectTo = options.redirectTo || "";
    var store = options.storage || null;
    if (!store) { try { if (typeof sessionStorage !== "undefined") store = sessionStorage; } catch (_) {} }
    var fetchImpl = options.fetch || (typeof fetch === "function" ? fetch.bind(typeof globalThis !== "undefined" ? globalThis : null) : null);
    var memorySession = null;
    var refreshPromise = null;
    var SESSION_KEY = "opora_supabase_session_v1";

    function configured() {
      return /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(url) && !!anonKey && !!fetchImpl && !!store;
    }

    // The legacy implicit-flow callback returns tokens in the URL fragment but
    // no user object. Derive the stable account ID from the Supabase JWT claims
    // so the cloud controller can invalidate a vault when the account changes.
    // The API still verifies the token signature; this decode is only for local
    // account isolation, not authentication.
    function userFromAccessToken(token) {
      if (typeof token !== "string") return null;
      var parts = token.split(".");
      if (parts.length !== 3 || !parts[1]) return null;
      try {
        var encoded = parts[1].replace(/-/g, "+").replace(/_/g, "/");
        while (encoded.length % 4) encoded += "=";
        var binary = atob(encoded);
        var bytes = new Uint8Array(binary.length);
        for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        var claims = JSON.parse(new TextDecoder().decode(bytes));
        if (!claims || typeof claims.sub !== "string" || !claims.sub) return null;
        return { id: claims.sub, email: typeof claims.email === "string" ? claims.email : null };
      } catch (_) { return null; }
    }

    function readSession() {
      try {
        var raw = store && store.getItem(SESSION_KEY);
        if (!raw) return memorySession;
        var value = JSON.parse(raw);
        if (!value || typeof value.access_token !== "string") return null;
        if (!value.user || typeof value.user.id !== "string" || !value.user.id) {
          value.user = userFromAccessToken(value.access_token);
        }
        return value.user && value.user.id ? value : null;
      } catch (_) { return memorySession; }
    }

    function writeSession(value) {
      if (!value || typeof value.access_token !== "string" || typeof value.refresh_token !== "string") {
        throw new Error("supabase-invalid-session");
      }
      var expiresAt = Number(value.expires_at) || Math.floor(Date.now() / 1000) + (Number(value.expires_in) || 3600);
      var user = value.user && typeof value.user.id === "string" && value.user.id
        ? { id: value.user.id, email: typeof value.user.email === "string" ? value.user.email : null }
        : userFromAccessToken(value.access_token);
      if (!user || !user.id) throw new Error("supabase-invalid-session-user");
      memorySession = {
        access_token: value.access_token,
        refresh_token: value.refresh_token,
        expires_at: expiresAt,
        user: user
      };
      try { store.setItem(SESSION_KEY, JSON.stringify(memorySession)); }
      catch (_) { throw new Error("supabase-session-storage-failed"); }
      return memorySession;
    }

    function clearSession() {
      memorySession = null;
      try { if (store) store.removeItem(SESSION_KEY); } catch (_) {}
    }

    async function request(path, body, token) {
      if (!configured()) throw new Error("supabase-not-configured");
      var headers = { apikey: anonKey, Accept: "application/json", "Content-Type": "application/json" };
      if (token) headers.Authorization = "Bearer " + token;
      var response = await fetchImpl(url + path, {
        method: "POST", headers: headers, body: JSON.stringify(body || {})
      });
      var raw = await response.text();
      var parsed = null;
      if (raw) {
        try { parsed = JSON.parse(raw); }
        catch (_) { throw new Error("supabase-invalid-response"); }
      }
      if (!response.ok) {
        var error = new Error("supabase-auth-http-" + response.status);
        error.status = response.status;
        error.details = parsed;
        throw error;
      }
      return parsed;
    }

    async function sendMagicLink(email) {
      email = String(email || "").trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "invalid-email" };
      if (!configured()) return { ok: false, error: "supabase-not-configured" };
      try {
        var query = redirectTo ? "?redirect_to=" + encodeURIComponent(redirectTo) : "";
        await request("/auth/v1/otp" + query, { email: email, create_user: true });
        return { ok: true };
      } catch (error) { return { ok: false, error: "magic-link-failed", detail: error }; }
    }

    async function handleCallback(locationLike, historyLike) {
      if (!configured()) return { ok: false, error: "supabase-not-configured" };
      var params;
      try { params = new URLSearchParams((locationLike && locationLike.search) || ""); }
      catch (_) { return { ok: false, error: "invalid-callback" }; }
      var tokenHash = params.get("token_hash");
      var type = params.get("type");
      var fragment = new URLSearchParams(String((locationLike && locationLike.hash) || "").replace(/^#/, ""));
      var accessToken = fragment.get("access_token");
      var refreshToken = fragment.get("refresh_token");
      if (!tokenHash && accessToken && refreshToken) {
        if (["email", "magiclink", "signup"].indexOf(fragment.get("type")) < 0) return { ok: false, error: "invalid-callback-type" };
        try {
          writeSession({
            access_token: accessToken,
            refresh_token: refreshToken,
            expires_in: Number(fragment.get("expires_in")) || 3600,
            user: userFromAccessToken(accessToken)
          });
          if (historyLike && typeof historyLike.replaceState === "function" && locationLike) {
            historyLike.replaceState({}, "", (locationLike.pathname || "/") + (params.toString() ? "?" + params.toString() : ""));
          }
          return { ok: true, session: readSession() };
        } catch (error) { return { ok: false, error: "callback-session-failed", detail: error }; }
      }
      if (!tokenHash) return { ok: true, skipped: true };
      if (["email", "magiclink", "signup"].indexOf(type) < 0) return { ok: false, error: "invalid-callback-type" };
      try {
        var result = await request("/auth/v1/verify", { token_hash: tokenHash, type: type });
        writeSession(result);
        if (historyLike && typeof historyLike.replaceState === "function" && locationLike) {
          var cleanParams = new URLSearchParams(params.toString());
          cleanParams.delete("token_hash"); cleanParams.delete("type");
          historyLike.replaceState({}, "", (locationLike.pathname || "/") + (cleanParams.toString() ? "?" + cleanParams.toString() : ""));
        }
        return { ok: true, session: readSession() };
      } catch (error) { return { ok: false, error: "callback-verification-failed", detail: error }; }
    }

    async function getAccessToken() {
      var session = readSession();
      if (!session) throw new Error("supabase-auth-required");
      if (session.expires_at > Math.floor(Date.now() / 1000) + 60) return session.access_token;
      if (refreshPromise) return refreshPromise;
      if (!session.refresh_token) { clearSession(); throw new Error("supabase-auth-required"); }

      refreshPromise = (async function () {
        try {
          // Re-read after acquiring the shared refresh operation: another caller
          // may already have renewed and rotated the refresh token.
          var current = readSession();
          if (!current) throw new Error("supabase-auth-required");
          if (current.expires_at > Math.floor(Date.now() / 1000) + 60) return current.access_token;
          if (!current.refresh_token) { clearSession(); throw new Error("supabase-auth-required"); }
          var refreshed = await request("/auth/v1/token?grant_type=refresh_token", { refresh_token: current.refresh_token });
          return writeSession(refreshed).access_token;
        } catch (error) {
          // A temporary network/server failure is not proof that the refresh token
          // is invalid. Keep the session so the next explicit sync can retry.
          if (error && (error.status === 400 || error.status === 401)) clearSession();
          throw error;
        } finally {
          refreshPromise = null;
        }
      })();
      return refreshPromise;
    }

    async function signOut() {
      var session = readSession();
      if (!session) { clearSession(); return { ok: true }; }
      try {
        var token = await getAccessToken();
        await request("/auth/v1/logout", {}, token);
        clearSession();
        return { ok: true };
      } catch (error) {
        clearSession();
        return { ok: false, error: "signout-failed", detail: error };
      }
    }

    return {
      configured: configured,
      sendMagicLink: sendMagicLink,
      handleCallback: handleCallback,
      getAccessToken: getAccessToken,
      getSession: readSession,
      signOut: signOut
    };
  }

  return { create: create };
});
