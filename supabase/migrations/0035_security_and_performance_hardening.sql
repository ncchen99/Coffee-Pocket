-- 0035_security_and_performance_hardening.sql
--
-- Batch A of the security / performance audit. One migration, idempotent where
-- Postgres allows it. Sections:
--
--   0. platform_tags lookup table + rate_limits table / check_rate_limit()   (C2, H1)
--   1. cafe_tags: ownership column, drop direct-write policies,
--      add_cafe_tag / remove_cafe_tag rewritten as hardened SECURITY DEFINER (C2, M3)
--   2. FK fixes so delete-account (auth.users cascade) no longer fails      (H2)
--   3. public_user_profiles only exposes users with a public pocket;
--      handle_new_user() never derives display_name from the email          (H3)
--   4. Column-level grants on public.users (no more role escalation)       (H4)
--   5. edits / reports / cafe_recommendations / cafes hardening            (H5)
--   6. RPC rewrites: cafe_detail (pre-aggregated CTEs), cafe_detail_by_slug,
--      user_pockets (caller-only), user_stats, user_contributions,
--      cafes_all_for_search (exclude not_found), new user_pocket_cafes()    (M1, M2, M4, P5, P11)
--   7. Indexes                                                             (P13)
--   8. Audit: warn about any SECURITY DEFINER function without search_path=''
--
-- Every SECURITY DEFINER function below uses `set search_path = ''` and fully
-- schema-qualified identifiers (public.*, extensions.*, auth.uid()).
-- pg_catalog is always searched implicitly, so built-ins need no prefix.

-- ===========================================================================
-- 0a. platform_tags — whitelist of valid tag keys
-- ===========================================================================
-- Source of truth: specs/semantic_layer.yaml (v2.0) + web/src/types/cafe.ts
-- (PlatformTagKey) + web/src/data/tagMapping.ts (DB_TO_FILTER incl. legacy keys).
-- Deprecated keys are kept (historical rows exist and the frontend still maps
-- them) but flagged so add_cafe_tag refuses to create new rows for them —
-- matching AddTagModal's DEPRECATED_TAG_KEYS.
create table if not exists public.platform_tags (
  tag_key       text primary key,
  is_deprecated boolean not null default false
);

alter table public.platform_tags add column if not exists is_deprecated boolean not null default false;

insert into public.platform_tags (tag_key, is_deprecated) values
  -- v2.0 boolean
  ('socket_most',          false),
  ('socket_few',           false),
  ('large_table_most',     false),
  ('large_table_few',      false),
  ('wifi_available',       false),
  ('high_cp_value',        false),
  ('scooter_parking_easy', false),
  ('car_parking_easy',     false),
  ('has_resident_cat',     false),
  ('has_resident_dog',     false),
  ('reservable',           false),
  ('outdoor_seating',      false),
  -- v2.0 score
  ('study_friendly',       false),
  ('discussion_friendly',  false),
  ('group_chat_friendly',  false),
  -- v2.0 structured
  ('time_limit',           false),
  -- deprecated (historical rows only)
  ('socket_available',     true),
  ('pet_friendly',         true),
  ('large_desks',          true),
  ('parking_friendly',     true)
on conflict (tag_key) do update set is_deprecated = excluded.is_deprecated;

alter table public.platform_tags enable row level security;

drop policy if exists "public read platform_tags" on public.platform_tags;
create policy "public read platform_tags" on public.platform_tags
  for select to anon, authenticated using (true);

revoke all on public.platform_tags from anon, authenticated;
grant select on public.platform_tags to anon, authenticated;

-- ===========================================================================
-- 0b. rate_limits + check_rate_limit() (used by Edge Functions w/ service role)
-- ===========================================================================
create table if not exists public.rate_limits (
  key          text primary key,
  window_start timestamptz not null default now(),
  count        int not null default 1
);

alter table public.rate_limits enable row level security;
-- Intentionally NO policies: only service_role (bypasses RLS) and the
-- SECURITY DEFINER function below can touch it.
revoke all on public.rate_limits from public, anon, authenticated;

create index if not exists rate_limits_window_start_idx on public.rate_limits (window_start);

create or replace function public.check_rate_limit(
  p_key            text,
  p_limit          int,
  p_window_seconds int
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_count int;
begin
  if p_key is null or length(p_key) = 0 or length(p_key) > 256
     or p_limit is null or p_limit < 1
     or p_window_seconds is null or p_window_seconds < 1 or p_window_seconds > 86400 then
    raise exception 'invalid rate limit arguments' using errcode = '22023';
  end if;

  -- Atomic fixed-window counter: one statement, row-locked by ON CONFLICT.
  -- Expired windows are reset in place.
  insert into public.rate_limits as rl (key, window_start, count)
  values (p_key, now(), 1)
  on conflict (key) do update
    set window_start = case
          when rl.window_start <= now() - make_interval(secs => p_window_seconds) then now()
          else rl.window_start
        end,
        count = case
          when rl.window_start <= now() - make_interval(secs => p_window_seconds) then 1
          else least(rl.count, 2147483646) + 1
        end
  returning rl.count into v_count;

  -- Opportunistic cleanup (~1% of calls). Windows are capped at 1 day above,
  -- so anything older than that is guaranteed stale.
  if random() < 0.01 then
    delete from public.rate_limits
     where window_start < now() - interval '1 day';
  end if;

  return v_count <= p_limit;
end;
$$;

revoke all on function public.check_rate_limit(text, int, int) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, int, int) to service_role;

-- ===========================================================================
-- 1. cafe_tags — ownership + lock down writes (C2, M3)
-- ===========================================================================
alter table public.cafe_tags
  add column if not exists created_by uuid references public.users(id) on delete set null;

-- Drop every historical direct-write policy (0013, 0014, 0018).
drop policy if exists "authenticated insert community cafe_tags" on public.cafe_tags;
drop policy if exists "authenticated update community cafe_tags" on public.cafe_tags;
drop policy if exists "authenticated insert cafe_tags"           on public.cafe_tags;
drop policy if exists "authenticated update cafe_tags"           on public.cafe_tags;
drop policy if exists "authenticated delete cafe_tags"           on public.cafe_tags;

-- Belt and braces: even if a permissive policy is re-added by mistake, the
-- client roles have no table privilege to write. Pipeline uses service_role.
revoke insert, update, delete, truncate on public.cafe_tags from anon, authenticated;

create index if not exists cafe_tags_created_by_updated_idx
  on public.cafe_tags (created_by, updated_at desc)
  where created_by is not null;

-- ---------------------------------------------------------------------------
-- add_cafe_tag(uuid, text) returns void — same signature as 0024.
-- ---------------------------------------------------------------------------
-- Behaviour change (intentional): an existing cafe_tags row (pipeline boolean /
-- score / structured, or someone else's community tag) is NEVER overwritten.
-- The caller's +1 vote is still recorded, which is what moves confidence in
-- cafe_detail().
create or replace function public.add_cafe_tag(
  p_cafe_id uuid,
  p_tag_key text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_recent  int;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  if p_cafe_id is null or p_tag_key is null then
    raise exception 'invalid arguments' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.platform_tags pt
     where pt.tag_key = p_tag_key
       and pt.is_deprecated = false
  ) then
    raise exception 'invalid tag_key' using errcode = '22023';
  end if;

  -- Only creating a brand-new cafe_tags row counts towards the quota; voting
  -- on an existing tag is unlimited (same as direct tag_votes writes).
  if not exists (
    select 1 from public.cafe_tags ct
     where ct.cafe_id = p_cafe_id and ct.tag_key = p_tag_key
  ) then
    select count(*) into v_recent
      from public.cafe_tags ct
     where ct.created_by = v_user_id
       and ct.updated_at > now() - interval '24 hours';

    if v_recent >= 20 then
      raise exception 'rate_limited: too many community tags in 24h' using errcode = 'P0001';
    end if;

    insert into public.cafe_tags (
      cafe_id, tag_key, tag_type, bool_value,
      confidence, locked_by_community, last_verified_at, created_by
    )
    values (
      p_cafe_id, p_tag_key, 'boolean', true,
      1.0, true, current_date, v_user_id
    )
    on conflict (cafe_id, tag_key) do nothing;
  end if;

  insert into public.tag_votes (cafe_id, tag_key, user_id, vote)
  values (p_cafe_id, p_tag_key, v_user_id, 1)
  on conflict (cafe_id, tag_key, user_id) do update
    set vote = excluded.vote,
        updated_at = now();
end;
$$;

revoke all on function public.add_cafe_tag(uuid, text) from public, anon;
grant execute on function public.add_cafe_tag(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- remove_cafe_tag(uuid, text) returns void — same signature as 0026.
-- ---------------------------------------------------------------------------
-- 1. Always clears the caller's own vote.
-- 2. Deletes the cafe_tags row ONLY when it is a community-locked row created
--    by the caller, with no LLM evidence and no remaining up-votes.
--    Legacy community rows (created before this migration → created_by NULL)
--    may be removed by a caller who had just removed their own supporting
--    vote, under the same "no evidence / no remaining support" condition —
--    otherwise every pre-0035 community tag would become undeletable.
--    Pipeline rows (locked_by_community = false) are never touched.
create or replace function public.remove_cafe_tag(
  p_cafe_id uuid,
  p_tag_key text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_user_id        uuid := auth.uid();
  v_removed_votes  int;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  delete from public.tag_votes tv
   where tv.cafe_id = p_cafe_id
     and tv.tag_key = p_tag_key
     and tv.user_id = v_user_id;
  get diagnostics v_removed_votes = row_count;

  delete from public.cafe_tags ct
   where ct.cafe_id = p_cafe_id
     and ct.tag_key = p_tag_key
     and ct.locked_by_community = true
     and (
       ct.created_by = v_user_id
       or (ct.created_by is null and v_removed_votes > 0)
     )
     and not exists (
       select 1 from public.tag_evidence te where te.cafe_tag_id = ct.id
     )
     and not exists (
       select 1 from public.tag_votes tv
        where tv.cafe_id = p_cafe_id
          and tv.tag_key = p_tag_key
          and tv.vote = 1
     );
end;
$$;

revoke all on function public.remove_cafe_tag(uuid, text) from public, anon;
grant execute on function public.remove_cafe_tag(uuid, text) to authenticated;

-- ===========================================================================
-- 2. FK fixes for account deletion (H2)
-- ===========================================================================
-- auth.users delete → public.users cascade → these FKs were NO ACTION, so
-- delete-account failed for anyone who had ever submitted an edit/report.
alter table public.edits   alter column user_id     drop not null;
alter table public.reports alter column reporter_id drop not null;

do $$
declare
  r          record;
  c          record;
  v_target   regclass;
  v_tcol     name;
  v_relname  name;
begin
  for r in
    select t.tbl::regclass as tbl, t.col::name as col,
           t.def_target::regclass as def_target, t.def_col::name as def_col
      from (values
        ('public.edits',                'user_id',        'public.users', 'id'),
        ('public.edits',                'reviewer_id',    'public.users', 'id'),
        ('public.reports',              'reporter_id',    'public.users', 'id'),
        ('public.cafe_recommendations', 'recommended_by', 'auth.users',   'id')
      ) as t(tbl, col, def_target, def_col)
  loop
    v_target := null;
    v_tcol   := null;

    -- Drop any single-column FK on this column, whatever it is called.
    for c in
      select con.conname,
             con.confrelid::regclass as target,
             ta.attname              as tcol
        from pg_constraint con
        join pg_attribute a
          on a.attrelid = con.conrelid and a.attnum = con.conkey[1]
        join pg_attribute ta
          on ta.attrelid = con.confrelid and ta.attnum = con.confkey[1]
       where con.conrelid = r.tbl
         and con.contype = 'f'
         and array_length(con.conkey, 1) = 1
         and a.attname = r.col
    loop
      execute format('alter table %s drop constraint %I', r.tbl, c.conname);
      v_target := c.target;
      v_tcol   := c.tcol;
    end loop;

    v_target := coalesce(v_target, r.def_target);
    v_tcol   := coalesce(v_tcol, r.def_col);
    select relname into v_relname from pg_class where oid = r.tbl;

    execute format(
      'alter table %s add constraint %I foreign key (%I) references %s (%I) on delete set null',
      r.tbl, v_relname || '_' || r.col || '_fkey', r.col, v_target, v_tcol
    );
  end loop;
end
$$;

-- ===========================================================================
-- 3. Profiles & signup trigger (H3)
-- ===========================================================================
-- Owner-privileged view (security_invoker = false) so it can read past the
-- self-only RLS on users, but restricted to users who deliberately publish
-- at least one pocket. Column list unchanged (id, display_name, avatar_url),
-- so CREATE OR REPLACE keeps the 0032 grants and read-only rules.
create or replace view public.public_user_profiles
  with (security_invoker = false)
as
  select u.id, u.display_name, u.avatar_url
    from public.users u
   where exists (
     select 1 from public.pockets p
      where p.user_id = u.id
        and p.is_public = true
   );

revoke all on public.public_user_profiles from public, anon, authenticated;
grant select on public.public_user_profiles to anon, authenticated;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.users (id, display_name, avatar_url)
  values (
    new.id,
    -- Never fall back to the email local-part: it leaks the address prefix.
    coalesce(
      nullif(trim(new.raw_user_meta_data->>'full_name'), ''),
      nullif(trim(new.raw_user_meta_data->>'name'), '')
    ),
    coalesce(
      nullif(trim(new.raw_user_meta_data->>'avatar_url'), ''),
      nullif(trim(new.raw_user_meta_data->>'picture'), '')
    )
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

-- ===========================================================================
-- 4. users — column-level privileges (H4)
-- ===========================================================================
-- RLS "self write users" only restricted WHICH row, not WHICH columns, so a
-- user could `update users set role = 'admin' where id = auth.uid()`.
revoke insert, update on public.users from anon, authenticated;
grant insert (id, display_name, avatar_url)           on public.users to authenticated;
grant update (display_name, avatar_url, preferences)  on public.users to authenticated;

-- merge_user_preferences only writes `preferences` → covered by the grant above.
create or replace function public.merge_user_preferences(p_patch jsonb)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_result  jsonb;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '42501';
  end if;

  update public.users
     set preferences = coalesce(preferences, '{}'::jsonb) || coalesce(p_patch, '{}'::jsonb)
   where id = v_user_id
   returning preferences into v_result;

  return coalesce(v_result, '{}'::jsonb);
end;
$$;

revoke all on function public.merge_user_preferences(jsonb) from public, anon;
grant execute on function public.merge_user_preferences(jsonb) to authenticated;

-- ===========================================================================
-- 5. edits / reports / cafe_recommendations / cafes (H5)
-- ===========================================================================

-- 5a. edits insert: caller can only create a fresh, un-reviewed pending row.
drop policy if exists "auth insert edits"         on public.edits;
drop policy if exists "rate limited insert edits" on public.edits;
create policy "rate limited insert edits" on public.edits
  for insert to authenticated
  with check (
    user_id = auth.uid()
    and status = 'pending'
    and reviewer_id is null
    and reviewed_at is null
    and (
      select count(*) from public.edits e
       where e.user_id = auth.uid()
         and e.status = 'pending'
         and e.created_at > now() - interval '24 hours'
    ) < 5
  );

-- 5b. reports insert: same as 0028 but scoped to authenticated.
drop policy if exists "self insert reports"         on public.reports;
drop policy if exists "rate limited insert reports" on public.reports;
create policy "rate limited insert reports" on public.reports
  for insert to authenticated
  with check (
    reporter_id = auth.uid()
    and (
      select count(*) from public.reports r
       where r.reporter_id = auth.uid()
         and r.created_at > now() - interval '24 hours'
    ) < 10
  );

-- 5c. Size limits. NOT VALID → existing rows never block the migration; all
--     new inserts/updates are checked. Drop-then-add keeps it re-runnable.
alter table public.edits drop constraint if exists edits_note_len_check;
alter table public.edits add  constraint edits_note_len_check
  check (note is null or char_length(note) <= 500) not valid;

alter table public.edits drop constraint if exists edits_after_value_size_check;
alter table public.edits add  constraint edits_after_value_size_check
  check (after_value is null or pg_column_size(after_value) <= 4096) not valid;

alter table public.edits drop constraint if exists edits_source_url_len_check;
alter table public.edits add  constraint edits_source_url_len_check
  check (source_url is null or char_length(source_url) <= 2048) not valid;

alter table public.edits drop constraint if exists edits_source_image_len_check;
alter table public.edits add  constraint edits_source_image_len_check
  check (source_image is null or char_length(source_image) <= 2048) not valid;

alter table public.reports drop constraint if exists reports_note_len_check;
alter table public.reports add  constraint reports_note_len_check
  check (note is null or char_length(note) <= 500) not valid;

alter table public.cafe_recommendations drop constraint if exists cafe_recommendations_name_len_check;
alter table public.cafe_recommendations add  constraint cafe_recommendations_name_len_check
  check (char_length(name) <= 200) not valid;

alter table public.cafe_recommendations drop constraint if exists cafe_recommendations_address_len_check;
alter table public.cafe_recommendations add  constraint cafe_recommendations_address_len_check
  check (address is null or char_length(address) <= 300) not valid;

alter table public.cafe_recommendations drop constraint if exists cafe_recommendations_note_len_check;
alter table public.cafe_recommendations add  constraint cafe_recommendations_note_len_check
  check (note is null or char_length(note) <= 500) not valid;

-- 5d. cafes.website_url must be http(s) (blocks javascript:/data: links).
--     A NOT VALID constraint is still enforced on every UPDATE of a row, so a
--     legacy bad value would make *any* later pipeline update of that cafe
--     fail. Normalise existing data first:
--       ''                       → NULL
--       'example.com/...'        → 'https://example.com/...'
--       anything else non-http   → NULL (javascript:, data:, garbage)
update public.cafes
   set website_url = null
 where website_url is not null
   and btrim(website_url) = '';

update public.cafes
   set website_url = 'https://' || btrim(website_url)
 where website_url is not null
   and btrim(website_url) !~* '^https?://'
   and btrim(website_url) ~* '^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}([/?#].*)?$';

update public.cafes
   set website_url = null
 where website_url is not null
   and website_url !~* '^https?://';

alter table public.cafes drop constraint if exists cafes_website_url_scheme_check;
alter table public.cafes add  constraint cafes_website_url_scheme_check
  check (website_url is null or website_url ~* '^https?://') not valid;

-- 5e. cafe_recommendations insert: authenticated only, self-attributed,
--     10 per user per 24h. The count subquery runs as the caller and only sees
--     their own rows via "users see own recommendations".
drop policy if exists "anyone can recommend"               on public.cafe_recommendations;
drop policy if exists "rate limited insert recommendations" on public.cafe_recommendations;
create policy "rate limited insert recommendations" on public.cafe_recommendations
  for insert to authenticated
  with check (
    recommended_by = auth.uid()
    and status = 'pending'
    and imported_cafe_id is null
    and imported_at is null
    and (
      select count(*) from public.cafe_recommendations cr
       where cr.recommended_by = auth.uid()
         and cr.created_at > now() - interval '24 hours'
    ) < 10
  );

revoke insert, update, delete on public.cafe_recommendations from anon;

-- ===========================================================================
-- 6. RPC rewrites
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 6a. cafe_detail(uuid) — P5
-- ---------------------------------------------------------------------------
-- Output shape is byte-for-byte the same keys/types as 0030:
--   tags[].{key,type,bool_value,score_value,structured_value,confidence,
--           evidence_count,vote_up,vote_down}, top_tag_keys text[].
-- Tag inclusion rule (0027): row exists in cafe_tags OR has evidence/votes.
-- confidence = (evidence + up) / (evidence + up + down), else cafe_tags.confidence.
--
-- Instead of ~11 correlated subqueries per tag we pre-aggregate votes (by
-- tag_key) and evidence (by cafe_tag_id) once and join.
--
-- SECURITY DEFINER is required: tag_votes is self-only under RLS (0016), and
-- 0030's CREATE OR REPLACE had silently reverted this function to INVOKER, so
-- vote counts only included the caller's own vote. Only aggregates leave.
create or replace function public.cafe_detail(p_cafe_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with cafe_tag_rows as (
    select ct.id, ct.tag_key, ct.tag_type, ct.bool_value, ct.score_value,
           ct.structured_value, ct.confidence
      from public.cafe_tags ct
     where ct.cafe_id = p_cafe_id
  ),
  tag_votes_agg as (
    select tv.tag_key,
           count(*) filter (where tv.vote = 1)  as vote_up,
           count(*) filter (where tv.vote = -1) as vote_down
      from public.tag_votes tv
     where tv.cafe_id = p_cafe_id
     group by tv.tag_key
  ),
  tag_evidence_agg as (
    select te.cafe_tag_id, count(*) as evidence_count
      from public.tag_evidence te
      join cafe_tag_rows ctr on ctr.id = te.cafe_tag_id
     group by te.cafe_tag_id
  ),
  joined as (
    select
      coalesce(ctr.tag_key, v.tag_key)  as tag_key,
      ctr.id                            as cafe_tag_id,
      ctr.tag_type,
      ctr.bool_value,
      ctr.score_value,
      ctr.structured_value,
      ctr.confidence,
      coalesce(v.vote_up, 0)            as vote_up,
      coalesce(v.vote_down, 0)          as vote_down,
      coalesce(e.evidence_count, 0)     as evidence_count
    from cafe_tag_rows ctr
    full outer join tag_votes_agg v on v.tag_key = ctr.tag_key
    left join tag_evidence_agg e on e.cafe_tag_id = ctr.id
  ),
  all_tags_cte as (
    select
      j.tag_key,
      j.tag_type,
      j.bool_value,
      j.score_value,
      j.structured_value,
      j.vote_up,
      j.vote_down,
      (j.evidence_count + j.vote_up) as calc_evidence_count,
      case
        when (j.evidence_count + j.vote_up + j.vote_down) > 0
          then (j.evidence_count + j.vote_up)::numeric
               / (j.evidence_count + j.vote_up + j.vote_down)
        else j.confidence
      end as calc_confidence
    from joined j
    where j.cafe_tag_id is not null
       or (j.evidence_count + j.vote_up + j.vote_down) > 0
  )
  select case when c.id is null then null else
    jsonb_build_object(
      'id', c.id,
      'slug', c.slug,
      'name', c.name,
      'address', c.address,
      'phone', c.phone,
      'website_url', c.website_url,
      'google_maps_url', c.google_maps_url,
      'google_place_id', c.google_place_id,
      'cafe_nomad_id', c.cafe_nomad_id,
      'lng', extensions.st_x(c.location::extensions.geometry),
      'lat', extensions.st_y(c.location::extensions.geometry),
      'business_hours', c.business_hours,
      'photos', c.photos,
      'summary_ai', c.summary_ai,
      'business_status', c.business_status,
      'google_rating', c.google_rating,
      'google_review_count', c.google_review_count,
      'price_level', c.price_level,
      'cover_image_url', c.cover_image_url,
      'duplicate_of', c.duplicate_of,
      'created_at', c.created_at,
      'updated_at', c.updated_at,
      'open_now', public.cafe_open_at(c.business_hours),
      'tags', coalesce((
        select jsonb_agg(jsonb_build_object(
          'key', t.tag_key,
          'type', coalesce(t.tag_type, 'boolean'),
          'bool_value', coalesce(t.bool_value, true),
          'score_value', t.score_value,
          'structured_value', t.structured_value,
          'confidence', t.calc_confidence,
          'evidence_count', t.calc_evidence_count,
          'vote_up', t.vote_up,
          'vote_down', t.vote_down
        ) order by t.calc_confidence desc)
        from all_tags_cte t
      ), '[]'::jsonb),
      'top_tag_keys', coalesce((
        select array_agg(t.tag_key order by t.calc_confidence desc)
        from (
          select a.tag_key, a.calc_confidence
            from all_tags_cte a
           order by a.calc_confidence desc
           limit 3
        ) t
      ), '{}'::text[])
    )
  end
  from public.cafes c
  where c.id = p_cafe_id;
$$;

grant execute on function public.cafe_detail(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6b. cafe_detail_by_slug(text)
-- ---------------------------------------------------------------------------
create or replace function public.cafe_detail_by_slug(p_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_slug is null or length(btrim(p_slug)) = 0 or length(p_slug) > 200 then
    return null;
  end if;

  select c.id into v_id from public.cafes c where c.slug = p_slug limit 1;

  -- Fallback: legacy UUID bookmarks.
  if v_id is null then
    begin
      v_id := p_slug::uuid;
    exception when others then
      return null;
    end;
  end if;

  return public.cafe_detail(v_id);
end;
$$;

grant execute on function public.cafe_detail_by_slug(text) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6c. user_pockets() — M4: caller's own pockets only
-- ---------------------------------------------------------------------------
-- Before: RLS also let everyone see every *public* pocket, so the profile page
-- listed strangers' public pockets as if they were the caller's.
create or replace function public.user_pockets()
returns table (
  id          uuid,
  user_id     uuid,
  name        text,
  emoji       text,
  sort_order  int,
  is_public   boolean,
  created_at  timestamptz,
  item_count  bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    p.id, p.user_id, p.name, p.emoji, p.sort_order, p.is_public, p.created_at,
    coalesce(pi.cnt, 0)::bigint as item_count
  from public.pockets p
  left join (
    select i.pocket_id, count(*) as cnt
      from public.pocket_items i
      join public.pockets ip on ip.id = i.pocket_id
     where ip.user_id = auth.uid()
     group by i.pocket_id
  ) pi on pi.pocket_id = p.id
  where p.user_id = auth.uid()
  order by p.sort_order asc, p.created_at asc;
$$;

revoke all on function public.user_pockets() from public, anon;
grant execute on function public.user_pockets() to authenticated;

-- ---------------------------------------------------------------------------
-- 6d. user_pocket_cafes() — P11: all of the caller's pocket items in 1 query
-- ---------------------------------------------------------------------------
-- Same row shape as pocket_cafes(uuid) so useAllPocketsItems can reuse the
-- existing fetchPocketItems() row mapper instead of N parallel RPCs.
create or replace function public.user_pocket_cafes()
returns table (
  id              uuid,
  pocket_id       uuid,
  cafe_id         uuid,
  personal_note   text,
  added_at        timestamptz,
  cafe_slug       text,
  cafe_name       text,
  cafe_address    text,
  cover_image_url text,
  google_rating   numeric,
  google_review_count int,
  price_level     text,
  business_hours  jsonb,
  lng             double precision,
  lat             double precision,
  top_tags        text[]
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    pi.id,
    pi.pocket_id,
    pi.cafe_id,
    pi.personal_note,
    pi.added_at,
    c.slug,
    c.name,
    c.address,
    c.cover_image_url,
    c.google_rating,
    c.google_review_count,
    c.price_level,
    c.business_hours,
    extensions.st_x(c.location::extensions.geometry) as lng,
    extensions.st_y(c.location::extensions.geometry) as lat,
    coalesce(tt.top_tags, '{}'::text[]) as top_tags
  from public.pockets p
  join public.pocket_items pi on pi.pocket_id = p.id
  join public.cafes c on c.id = pi.cafe_id
  left join lateral (
    select array_agg(s.tag_key order by s.confidence desc) as top_tags
    from (
      select ct.tag_key, ct.confidence
        from public.cafe_tags ct
       where ct.cafe_id = pi.cafe_id
         and (
           (ct.tag_type = 'boolean'    and ct.bool_value = true)
           or (ct.tag_type = 'score'   and ct.score_value >= 50)
           or (ct.tag_type = 'structured' and ct.tag_key = 'time_limit')
         )
       order by ct.confidence desc nulls last
       limit 3
    ) s
  ) tt on true
  where p.user_id = auth.uid()
  order by p.sort_order asc, p.created_at asc, pi.added_at desc;
$$;

revoke all on function public.user_pocket_cafes() from public, anon;
grant execute on function public.user_pocket_cafes() to authenticated;

-- ---------------------------------------------------------------------------
-- 6e. user_stats(uuid) — unchanged semantics, hardened search_path
-- ---------------------------------------------------------------------------
create or replace function public.user_stats(p_user_id uuid)
returns table (
  pocket_count       bigint,
  pocket_items_count bigint,
  edits_count        bigint,
  votes_count        bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_user_id is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  select
    (select count(*)::bigint from public.pockets p where p.user_id = p_user_id),
    (select count(*)::bigint from public.pocket_items pi
       join public.pockets p on p.id = pi.pocket_id
      where p.user_id = p_user_id),
    (select count(*)::bigint from public.edits e where e.user_id = p_user_id),
    (select count(*)::bigint from public.tag_votes tv where tv.user_id = p_user_id);
end;
$$;

revoke all on function public.user_stats(uuid) from public, anon;
grant execute on function public.user_stats(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 6f. user_contributions(uuid, int) — unchanged semantics, hardened
-- ---------------------------------------------------------------------------
create or replace function public.user_contributions(p_user_id uuid, p_limit int default 20)
returns table (
  kind        text,
  ref_id      text,
  cafe_id     uuid,
  cafe_name   text,
  target      text,
  after_value jsonb,
  vote        int,
  status      text,
  created_at  timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_user_id is null or p_user_id is distinct from auth.uid() then
    raise exception 'forbidden' using errcode = '42501';
  end if;

  return query
  with merged as (
    select
      'edit'::text        as kind,
      e.id::text          as ref_id,
      e.cafe_id           as cafe_id,
      c.name              as cafe_name,
      e.target            as target,
      e.after_value       as after_value,
      null::int           as vote,
      e.status::text      as status,
      e.created_at        as created_at
    from public.edits e
    left join public.cafes c on c.id = e.cafe_id
    where e.user_id = p_user_id

    union all

    select
      'vote'::text,
      (tv.cafe_id::text || '-' || tv.tag_key || '-' || tv.created_at::text),
      tv.cafe_id,
      c.name,
      tv.tag_key,
      null::jsonb,
      tv.vote::int,
      null::text,
      tv.created_at
    from public.tag_votes tv
    left join public.cafes c on c.id = tv.cafe_id
    where tv.user_id = p_user_id
  )
  select m.kind, m.ref_id, m.cafe_id, m.cafe_name, m.target,
         m.after_value, m.vote, m.status, m.created_at
    from merged m
   order by m.created_at desc
   limit least(greatest(coalesce(p_limit, 20), 1), 200);
end;
$$;

revoke all on function public.user_contributions(uuid, int) from public, anon;
grant execute on function public.user_contributions(uuid, int) to authenticated;

-- ---------------------------------------------------------------------------
-- 6g. cafes_all_for_search() — also hide business_status = 'not_found'
-- ---------------------------------------------------------------------------
-- Keeps the existing permanently/temporarily-closed exclusions (0029) and adds
-- 'not_found'. STABLE → PostgREST allows GET.
create or replace function public.cafes_all_for_search()
returns table (
  id              uuid,
  slug            text,
  name            text,
  name_pinyin     text,
  address         text,
  cover_image_url text,
  lng             float8,
  lat             float8,
  google_rating   numeric,
  business_hours  jsonb,
  top_tags        text[],
  tag_keys        text[]
)
language sql
stable
security invoker
set search_path = ''
as $$
  with active_tags as (
    select ct.cafe_id, ct.tag_key, ct.confidence
      from public.cafe_tags ct
     where (ct.tag_type = 'boolean' and ct.bool_value = true)
        or (ct.tag_type = 'score' and ct.score_value >= 50)
        or (ct.tag_type = 'structured'
            and ct.tag_key = 'time_limit'
            and ct.structured_value->>'status' = 'unlimited')
  ),
  agg as (
    select
      a.cafe_id,
      array_agg(a.tag_key order by a.confidence desc) as all_keys,
      (array_agg(a.tag_key order by a.confidence desc))[1:3] as top3
    from active_tags a
    group by a.cafe_id
  )
  select
    c.id,
    c.slug,
    c.name,
    c.name_pinyin,
    c.address,
    c.cover_image_url,
    extensions.st_x(c.location::extensions.geometry) as lng,
    extensions.st_y(c.location::extensions.geometry) as lat,
    c.google_rating,
    c.business_hours,
    coalesce(g.top3, array[]::text[]) as top_tags,
    coalesce(g.all_keys, array[]::text[]) as tag_keys
  from public.cafes c
  left join agg g on g.cafe_id = c.id
  where c.duplicate_of is null
    and (c.business_status is null
         or c.business_status not in ('permanently_closed', 'temporarily_closed', 'not_found'));
$$;

grant execute on function public.cafes_all_for_search() to anon, authenticated;

-- ===========================================================================
-- 7. Indexes (P13)
-- ===========================================================================
create index if not exists tag_votes_user_created_idx
  on public.tag_votes (user_id, created_at desc);
create index if not exists reports_reporter_created_idx
  on public.reports (reporter_id, created_at);
create index if not exists edits_user_created_idx
  on public.edits (user_id, created_at);
create index if not exists cafe_recommendations_user_created_idx
  on public.cafe_recommendations (recommended_by, created_at);

-- Redundant: the unique (cafe_id, tag_key) index already serves cafe_id lookups.
drop index if exists public.cafe_tags_cafe_idx;

-- ===========================================================================
-- 8. Audit — every SECURITY DEFINER function in public should pin search_path=''
-- ===========================================================================
-- WARNING only (not an error) so an out-of-band function in the remote DB
-- can't abort the deploy; check the migration output.
do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig, p.proconfig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.prosecdef
       and not coalesce('search_path=""' = any(p.proconfig), false)
  loop
    raise warning 'SECURITY DEFINER function % does not pin search_path='''' (config: %)',
      f.sig, f.proconfig;
  end loop;
end
$$;
