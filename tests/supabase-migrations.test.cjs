"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const base = fs.readFileSync(path.join(root, "supabase/migrations/202611170001_opora_snapshots.sql"), "utf8");
const e2e = fs.readFileSync(path.join(root, "supabase/migrations/202611170002_e2e_only.sql"), "utf8");
const serialized = fs.readFileSync(path.join(root, "supabase/migrations/202612290001_serialize_cloud_writes.sql"), "utf8");
const strictE2E = fs.readFileSync(path.join(root, "supabase/migrations/202612290002_strict_e2e_constraint.sql"), "utf8");
const envelopeShape = fs.readFileSync(path.join(root, "supabase/migrations/202612290003_validate_e2e_envelope_shape.sql"), "utf8");

test("cloud snapshot table is owner-scoped and protected by RLS", () => {
  assert.match(base, /user_id\s+uuid\s+primary key\s+references auth\.users\(id\) on delete cascade/i);
  assert.match(base, /alter table public\.opora_snapshots enable row level security/i);
  for (const action of ["select", "insert", "update", "delete"]) {
    assert.match(base, new RegExp('create policy "opora_' + action + '_own" on public\\.opora_snapshots[\\s\\S]*?for ' + action + '[\\s\\S]*?auth\\.uid\\(\\)[\\s\\S]*?user_id', "i"));
  }
});

test("cloud RPCs execute as the caller and reject unauthenticated access", () => {
  assert.equal((base.match(/security invoker/gi) || []).length, 2);
  assert.equal((base.match(/auth\.uid\(\)/g) || []).length >= 2, true);
  assert.match(base, /revoke all on function public\.opora_sync_push\(jsonb, bigint\) from public, anon/i);
  assert.match(base, /revoke all on function public\.opora_sync_delete\(\) from public, anon/i);
  assert.match(base, /grant execute on function public\.opora_sync_push\(jsonb, bigint\) to authenticated/i);
  assert.match(base, /grant execute on function public\.opora_sync_delete\(\) to authenticated/i);
});

test("server-side schema accepts only versioned encrypted E2E envelopes", () => {
  assert.match(e2e, /check\s*\(payload->>'format'\s*=\s*'opora-e2e'/i);
  assert.match(e2e, /payload->>'v'\s*=\s*'1'/i);
  assert.match(e2e, /payload\s*\?\s*'ct'/i);
  assert.match(e2e, /payload\s*\?\s*'wraps'/i);
  assert.match(e2e, /not valid/i);
});



test("strict E2E constraint rejects NULL predicates instead of accepting them", () => {
  assert.match(strictE2E, /coalesce\s*\([\s\S]*?false\s*\)/i);
  assert.match(strictE2E, /check\s*\([\s\S]*?coalesce/i);
  assert.match(strictE2E, /not valid/i);
  assert.match(strictE2E, /drop constraint if exists opora_snapshots_e2e_only/i);
});


test("database constraint validates the complete top-level E2E envelope shape", () => {
  assert.match(envelopeShape, /payload->>'alg'\s*=\s*'AES-256-GCM'/i);
  assert.match(envelopeShape, /jsonb_typeof\(payload->'iv'\)\s*=\s*'string'/i);
  assert.match(envelopeShape, /jsonb_typeof\(payload->'ct'\)\s*=\s*'string'/i);
  assert.match(envelopeShape, /length\(payload->>'ct'\)\s+between\s+1\s+and\s+8388608/i);
  assert.match(envelopeShape, /jsonb_array_length\(payload->'wraps'\)\s*=\s*2/i);
  assert.match(envelopeShape, /not valid/i);
});

test("cloud push and delete serialize per user even when the snapshot row is absent", () => {
  const lock = "perform pg_advisory_xact_lock(hashtextextended(v_user::text, 0));";
  const pushStart = serialized.indexOf("create or replace function public.opora_sync_push");
  const deleteStart = serialized.indexOf("create or replace function public.opora_sync_delete");
  assert.notEqual(pushStart, -1);
  assert.notEqual(deleteStart, -1);
  const push = serialized.slice(pushStart, deleteStart);
  const deletion = serialized.slice(deleteStart);
  assert.ok(push.includes(lock), "push must acquire the per-user transaction lock");
  assert.ok(deletion.includes(lock), "delete must acquire the same per-user transaction lock");
  assert.ok(push.indexOf("pg_advisory_xact_lock") < push.indexOf("from public.opora_snapshots"),
    "push lock must be acquired before checking whether the row exists");
  assert.ok(deletion.indexOf("pg_advisory_xact_lock") < deletion.indexOf("delete from public.opora_snapshots"),
    "delete lock must be acquired before deleting the row");
  assert.match(serialized, /security invoker/i);
  assert.ok(serialized.includes("auth.uid()"));
});
