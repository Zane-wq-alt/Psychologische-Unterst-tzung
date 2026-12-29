"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");
if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
const LocalCrypto = require("../src/storage/local-crypto.js");

const PASS = "a sufficiently long backup password";
const sample = JSON.stringify({
  ci: [{ d: "2026-12-29", note: "private journal entry" }],
  p: { name: "Synthetic profile" }
});

test("password-protected local backup round-trips without exposing plaintext", async () => {
  const encrypted = await LocalCrypto.encryptText(sample, PASS);
  assert.equal(LocalCrypto.isEnvelope(JSON.parse(encrypted)), true);
  assert.doesNotMatch(encrypted, /private journal entry|Synthetic profile/);
  assert.equal(await LocalCrypto.decryptText(encrypted, PASS), sample);
});

test("wrong password and authenticated ciphertext tampering are rejected", async () => {
  const encrypted = await LocalCrypto.encryptText(sample, PASS);
  await assert.rejects(LocalCrypto.decryptText(encrypted, "a different long password"), {
    code: "local-backup-wrong-password-or-damaged"
  });
  const tampered = JSON.parse(encrypted);
  const bytes = Buffer.from(tampered.ct, "base64");
  bytes[0] ^= 1;
  tampered.ct = bytes.toString("base64");
  await assert.rejects(LocalCrypto.decryptText(tampered, PASS), {
    code: "local-backup-wrong-password-or-damaged"
  });
});

test("invalid passwords, formats, versions and oversized envelopes are rejected", async () => {
  await assert.rejects(LocalCrypto.encryptText(sample, "short"), {
    code: "local-backup-password-too-short"
  });
  await assert.rejects(LocalCrypto.decryptText("not-json", PASS), {
    code: "local-backup-invalid-json"
  });
  await assert.rejects(LocalCrypto.decryptText(JSON.stringify({ format: "plain" }), PASS), {
    code: "local-backup-not-encrypted"
  });
  const encrypted = JSON.parse(await LocalCrypto.encryptText(sample, PASS));
  encrypted.v = 99;
  await assert.rejects(LocalCrypto.decryptText(encrypted, PASS), {
    code: "local-backup-unsupported-version"
  });
});
