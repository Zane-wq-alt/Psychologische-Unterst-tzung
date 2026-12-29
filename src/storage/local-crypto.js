/* Password-protected local backup envelope.
   This protects exported files only. Automatic localStorage restore points remain
   browser-local and are not encrypted by this module. */
(function (root, factory) {
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.OporaLocalCrypto = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function (root) {
  "use strict";

  var FORMAT = "opora-local-encrypted-backup";
  var VERSION = 1;
  var ITERATIONS = 600000;
  var MIN_PASSWORD = 12;
  var MAX_TEXT_BYTES = 24 * 1024 * 1024;
  var AAD = new TextEncoder().encode(FORMAT + ":v" + VERSION);

  function fail(code) { var e = new Error(code); e.code = code; return e; }
  function cryptoApi() {
    var c = root.crypto;
    if (!c || !c.subtle || typeof c.getRandomValues !== "function") throw fail("local-crypto-unavailable");
    return c;
  }
  function bytesToBase64(bytes) {
    var binary = "";
    for (var i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  function base64ToBytes(value, expectedLength) {
    if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw fail("local-backup-malformed");
    var binary;
    try { binary = atob(value); } catch (_) { throw fail("local-backup-malformed"); }
    var out = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    if (expectedLength !== undefined && out.length !== expectedLength) throw fail("local-backup-malformed");
    return out;
  }
  function passwordBytes(password) {
    if (typeof password !== "string" || Array.from(password.normalize("NFKC")).length < MIN_PASSWORD) throw fail("local-backup-password-too-short");
    return new TextEncoder().encode(password.normalize("NFKC"));
  }
  async function derive(password, salt) {
    var c = cryptoApi();
    var material = await c.subtle.importKey("raw", passwordBytes(password), "PBKDF2", false, ["deriveKey"]);
    return c.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: salt, iterations: ITERATIONS },
      material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  function validateEnvelope(envelope) {
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
        envelope.format !== FORMAT) throw fail("local-backup-not-encrypted");
    if (envelope.v !== VERSION) throw fail("local-backup-unsupported-version");
    if (envelope.alg !== "AES-256-GCM" || envelope.kdf !== "PBKDF2-SHA256" ||
        envelope.iter !== ITERATIONS || typeof envelope.ct !== "string" ||
        envelope.ct.length > Math.ceil(MAX_TEXT_BYTES * 4 / 3) + 32) throw fail("local-backup-malformed");
    base64ToBytes(envelope.salt, 16);
    base64ToBytes(envelope.iv, 12);
    var ct = base64ToBytes(envelope.ct);
    if (ct.length < 16 || ct.length > MAX_TEXT_BYTES + 16) throw fail("local-backup-malformed");
    return { salt: base64ToBytes(envelope.salt, 16), iv: base64ToBytes(envelope.iv, 12), ct: ct };
  }
  async function encryptText(plainText, password) {
    if (typeof plainText !== "string") throw fail("local-backup-invalid-input");
    var data = new TextEncoder().encode(plainText);
    if (data.length > MAX_TEXT_BYTES) throw fail("local-backup-too-large");
    var c = cryptoApi(), salt = c.getRandomValues(new Uint8Array(16)), iv = c.getRandomValues(new Uint8Array(12));
    var key = await derive(password, salt);
    var encrypted = await c.subtle.encrypt({ name: "AES-GCM", iv: iv, additionalData: AAD }, key, data);
    return JSON.stringify({
      format: FORMAT, v: VERSION, alg: "AES-256-GCM", kdf: "PBKDF2-SHA256",
      iter: ITERATIONS, salt: bytesToBase64(salt), iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(encrypted))
    }, null, 2);
  }
  async function decryptText(envelopeText, password) {
    var envelope;
    try { envelope = typeof envelopeText === "string" ? JSON.parse(envelopeText) : envelopeText; }
    catch (_) { throw fail("local-backup-invalid-json"); }
    var checked = validateEnvelope(envelope), key = await derive(password, checked.salt), plain;
    try {
      plain = await cryptoApi().subtle.decrypt(
        { name: "AES-GCM", iv: checked.iv, additionalData: AAD }, key, checked.ct);
    } catch (_) { throw fail("local-backup-wrong-password-or-damaged"); }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(plain); }
    catch (_) { throw fail("local-backup-malformed"); }
  }
  function isEnvelope(value) { return !!value && typeof value === "object" && !Array.isArray(value) && value.format === FORMAT; }

  return {
    FORMAT: FORMAT, VERSION: VERSION, ITERATIONS: ITERATIONS, MIN_PASSWORD: MIN_PASSWORD,
    encryptText: encryptText, decryptText: decryptText, isEnvelope: isEnvelope
  };
});
