-- 0034_move_postgis_to_extensions.sql
--
-- Security hardening for advisor lint `rls_disabled_in_public` on public.spatial_ref_sys.
--
-- spatial_ref_sys 是 PostGIS 的 SRID 參考表，owner / grantor 都是 supabase_admin，
-- postgres 無法 enable RLS，也無法 revoke anon/authenticated 的寫入權限。
-- PostGIS 不可 relocatable（不能 `alter extension ... set schema`），
-- 官方建議做法是 drop 後重新安裝到 `extensions` schema（不會被 PostgREST 暴露）。
--
-- 唯一依賴 PostGIS 的是 cafes.location（+ gist index），先備份座標再重建。
-- RPC 函式內未加 schema 前綴的 st_* / geography 透過 search_path 找到 extensions。

-- 1. 備份座標
create temp table _cafe_location_backup on commit drop as
select id, st_x(location::geometry) as lng, st_y(location::geometry) as lat
from public.cafes;

-- 2. 重新安裝 PostGIS 到 extensions（cascade 會帶走 cafes.location 與 cafes_location_gix）
drop extension postgis cascade;
create extension postgis schema extensions;

-- 3. 還原 cafes.location
alter table public.cafes add column location extensions.geography(point, 4326);

update public.cafes c
set location = extensions.st_setsrid(extensions.st_makepoint(b.lng, b.lat), 4326)::extensions.geography
from _cafe_location_backup b
where b.id = c.id;

alter table public.cafes alter column location set not null;

create index cafes_location_gix on public.cafes using gist (location);

-- 4. 用到 PostGIS 的 RPC 固定 search_path，不依賴呼叫端設定
alter function public.cafe_detail(uuid) set search_path = public, extensions;
alter function public.pocket_cafes(uuid) set search_path = public, extensions;
alter function public.cafes_all_for_search() set search_path = public, extensions;
alter function public.cafes_search(text[], double precision, double precision, integer, text, integer, integer, timestamptz, text[], text, text)
    set search_path = public, extensions;
alter function public.cafes_search_count(text[], double precision, double precision, integer, timestamptz, text[], text, text)
    set search_path = public, extensions;
