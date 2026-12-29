-- Enforce the E2E envelope predicate as TRUE, not merely non-FALSE.
-- PostgreSQL CHECK constraints accept NULL; missing format/version fields could
-- otherwise pass when the remaining predicates evaluate to NULL.
-- NOT VALID preserves existing rows for explicit owner review while enforcing
-- the strict predicate for all new or updated rows.

alter table public.opora_snapshots
  drop constraint if exists opora_snapshots_e2e_only;

alter table public.opora_snapshots
  add constraint opora_snapshots_e2e_only
  check (
    coalesce(
      payload->>'format' = 'opora-e2e'
      and payload->>'v' = '1'
      and payload ? 'ct'
      and payload ? 'wraps',
      false
    )
  )
  not valid;
