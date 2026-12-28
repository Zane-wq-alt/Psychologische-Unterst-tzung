"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const base = fs.readFileSync(path.join(root, "supabase/migrations/202611170001_opora_snapshots.sql"), "utf8");
const e2e = fs.readFileSync(path.join(root, "supabase/migrations/202611170002_e2e_only.sql"), "utf8");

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
