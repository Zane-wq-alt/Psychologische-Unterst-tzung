-- Serialize push and delete RPCs per authenticated user, including when no
-- snapshot row exists. Row locks on opora_snapshots alone cannot protect the
-- absent-row case: a push could insert again after a concurrent delete.
-- The transaction-scoped advisory lock is shared by both RPCs and released
-- automatically at transaction end.

create or replace function public.opora_sync_push(
  p_snapshot jsonb,
  p_expected_revision bigint
)
returns table(ok boolean, conflict boolean, revision bigint, snapshot jsonb)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
  v_revision bigint;
  v_payload jsonb;
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;
  if p_snapshot is null or jsonb_typeof(p_snapshot) <> 'object' then
    raise exception 'snapshot must be a JSON object' using errcode = '22023';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'invalid expected revision' using errcode = '22023';
  end if;

  -- Same per-user lock as opora_sync_delete; protects both existing and absent rows.
  perform pg_advisory_xact_lock(hashtextextended(v_user::text, 0));

  select s.revision, s.payload into v_revision, v_payload
    from public.opora_snapshots s where s.user_id = v_user for update;

  if not found then
    if p_expected_revision <> 0 then
      return query select false, true, 0::bigint, null::jsonb;
      return;
    end if;
    insert into public.opora_snapshots(user_id, revision, payload)
      values (v_user, 1, p_snapshot)
      on conflict (user_id) do nothing;
    if found then
      return query select true, false, 1::bigint, p_snapshot;
      return;
    end if;
    select s.revision, s.payload into v_revision, v_payload
      from public.opora_snapshots s where s.user_id = v_user for update;
  end if;

  if v_revision <> p_expected_revision then
    return query select false, true, v_revision, v_payload;
    return;
  end if;

  update public.opora_snapshots s
    set revision = s.revision + 1, payload = p_snapshot, updated_at = now()
    where s.user_id = v_user
    returning s.revision into v_revision;
  return query select true, false, v_revision, p_snapshot;
end;
$$;

create or replace function public.opora_sync_delete()
returns boolean
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_user uuid := auth.uid();
begin
  if v_user is null then
    raise exception 'authentication required' using errcode = '28000';
  end if;

  -- Must match the push lock so a concurrent insert cannot resurrect deleted data.
  perform pg_advisory_xact_lock(hashtextextended(v_user::text, 0));

  delete from public.opora_snapshots where user_id = v_user;
  return true;
end;
$$;
