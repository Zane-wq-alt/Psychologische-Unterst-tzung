-- Tighten the server-side envelope shape. The browser still performs full
-- cryptographic validation; this constraint rejects obviously malformed or
-- incomplete envelopes before they can be stored.
-- NOT VALID keeps legacy rows untouched while validating new/updated rows.

alter table public.opora_snapshots
  drop constraint if exists opora_snapshots_e2e_only;

alter table public.opora_snapshots
  add constraint opora_snapshots_e2e_only
  check (
    coalesce(
      payload->>'format' = 'opora-e2e'
      and payload->>'v' = '1'
      and payload->>'alg' = 'AES-256-GCM'
      and jsonb_typeof(payload->'iv') = 'string'
      and (payload->>'iv') ~ '^[A-Za-z0-9+/]{16}$'
      and jsonb_typeof(payload->'ct') = 'string'
      and length(payload->>'ct') between 1 and 8388608
      and (payload->>'ct') ~ '^[A-Za-z0-9+/]+={0,2}$'
      and case
        when jsonb_typeof(payload->'wraps') = 'array'
          then jsonb_array_length(payload->'wraps') = 2
        else false
      end,
      false
    )
  )
  not valid;
