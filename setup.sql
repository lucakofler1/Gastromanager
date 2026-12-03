-- Gastromanager · Datenbank-Setup (Supabase) · von Luca Kofler
-- Läuft im selben Supabase-Projekt wie GameBase, aber mit eigenen Tabellen (gm_…).
-- Zugriff haben NUR Konten, die in gm_members eingetragen sind – alle anderen sehen nichts.
-- Einmal komplett im Supabase SQL-Editor ausführen. Mehrfaches Ausführen ist unschädlich.

-- ---------- Tabellen ----------
create table if not exists public.gm_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  is_admin boolean not null default false,
  added_at timestamptz not null default now()
);

-- Alle Daten des Cockpits: eine Zeile pro Dokument (Events, Getränke, Rechnungen, Kassabuch …)
create table if not exists public.gm_docs (
  col text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid default auth.uid(),
  primary key (col, id)
);
create index if not exists gm_docs_updated on public.gm_docs(updated_at);

-- ---------- Rechte ----------
create or replace function public.gm_is_member() returns boolean language sql stable security definer set search_path = public as
$$ select exists(select 1 from gm_members where user_id = auth.uid()) $$;
create or replace function public.gm_is_admin() returns boolean language sql stable security definer set search_path = public as
$$ select exists(select 1 from gm_members where user_id = auth.uid() and is_admin) $$;

alter table public.gm_members enable row level security;
alter table public.gm_docs enable row level security;

drop policy if exists gm_members_read on public.gm_members;
create policy gm_members_read on public.gm_members for select using (gm_is_member());

drop policy if exists gm_docs_all on public.gm_docs;
create policy gm_docs_all on public.gm_docs for all using (gm_is_member()) with check (gm_is_member());

revoke all on public.gm_docs from anon;
revoke all on public.gm_members from anon;
grant select, insert, update, delete on public.gm_docs to authenticated;
grant select on public.gm_members to authenticated;

-- ---------- Teil-Update (verschachtelt zusammenführen) ----------
create or replace function public._gm_merge(a jsonb, b jsonb) returns jsonb language plpgsql immutable as $$
declare r jsonb; k text;
begin
  if a is null or jsonb_typeof(a) <> 'object' or jsonb_typeof(b) <> 'object' then return b; end if;
  r := a;
  for k in select jsonb_object_keys(b) loop
    if r ? k then r := jsonb_set(r, array[k], public._gm_merge(r->k, b->k));
    else r := r || jsonb_build_object(k, b->k); end if;
  end loop;
  return r;
end $$;

create or replace function public.gm_update(p_col text, p_id text, p_patch jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  if not gm_is_member() then raise exception 'Kein Zugriff auf den Gastromanager'; end if;
  insert into gm_docs(col, id, data, updated_at, updated_by) values (p_col, p_id, p_patch, now(), auth.uid())
  on conflict (col, id) do update set data = _gm_merge(gm_docs.data, excluded.data), updated_at = now(), updated_by = auth.uid()
  returning data into r;
  return r;
end $$;

-- Zähler (Rechnungsnummer, Kassabuch-Nr.) sicher hochzählen, auch wenn zwei gleichzeitig buchen
create or replace function public.gm_next_counter(p_key text, p_sub text default null) returns int
language plpgsql security definer set search_path = public as $$
declare n int; d jsonb;
begin
  if not gm_is_member() then raise exception 'Kein Zugriff auf den Gastromanager'; end if;
  insert into gm_docs(col, id, data) values ('settings','main','{}'::jsonb) on conflict do nothing;
  select data into d from gm_docs where col='settings' and id='main' for update;
  if p_sub is null then
    n := coalesce((d->>p_key)::int, 0) + 1;
    update gm_docs set data = jsonb_set(data, array[p_key], to_jsonb(n)), updated_at = now() where col='settings' and id='main';
  else
    n := coalesce((d->p_key->>p_sub)::int, 0) + 1;
    update gm_docs set data = jsonb_set(jsonb_set(data, array[p_key], coalesce(data->p_key,'{}'::jsonb)), array[p_key,p_sub], to_jsonb(n)), updated_at = now() where col='settings' and id='main';
  end if;
  return n;
end $$;

-- ---------- Benutzerverwaltung (nur Gastromanager-Admins) ----------
create or replace function public.gm_member_list() returns table(user_id uuid, username text, display_name text, is_admin boolean)
language sql stable security definer set search_path = public as $$
  select m.user_id, p.username, p.display_name, m.is_admin
  from gm_members m left join profiles p on p.id = m.user_id
  where gm_is_member() order by m.is_admin desc, p.display_name
$$;

create or replace function public.gm_add_member(p_username text, p_admin boolean default false) returns void
language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  if not gm_is_admin() then raise exception 'Nur für Admins'; end if;
  select id into u from profiles where username = lower(trim(p_username));
  if u is null then raise exception 'Benutzername nicht gefunden'; end if;
  insert into gm_members(user_id, is_admin) values (u, p_admin) on conflict (user_id) do update set is_admin = excluded.is_admin;
end $$;

-- Neues Konto anlegen (Benutzername + Passwort) und direkt für den Gastromanager freischalten
create or replace function public.gm_create_user(p_username text, p_display text, p_password text, p_admin boolean default false) returns uuid
language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  if not gm_is_admin() then raise exception 'Nur für Admins'; end if;
  u := _create_account(p_username, p_display, p_password, false);
  insert into gm_members(user_id, is_admin) values (u, p_admin);
  return u;
end $$;

create or replace function public.gm_remove_member(p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not gm_is_admin() then raise exception 'Nur für Admins'; end if;
  if p_user = auth.uid() then raise exception 'Du kannst dich nicht selbst entfernen'; end if;
  delete from gm_members where user_id = p_user;
end $$;

create or replace function public.gm_set_password(p_user uuid, p_password text) returns void
language plpgsql security definer set search_path = public, extensions, auth as $$
begin
  if not gm_is_admin() then raise exception 'Nur für Admins'; end if;
  if not exists(select 1 from gm_members where user_id = p_user) then raise exception 'Kein Gastromanager-Konto'; end if;
  if char_length(p_password) < 6 then raise exception 'Passwort mindestens 6 Zeichen'; end if;
  update auth.users set encrypted_password = crypt(p_password, gen_salt('bf')), updated_at = now() where id = p_user;
end $$;

revoke all on function public.gm_update(text,text,jsonb), public.gm_next_counter(text,text), public.gm_member_list(),
  public.gm_add_member(text,boolean), public.gm_create_user(text,text,text,boolean), public.gm_remove_member(uuid), public.gm_set_password(uuid,text) from public, anon;
grant execute on function public.gm_update(text,text,jsonb), public.gm_next_counter(text,text), public.gm_member_list(),
  public.gm_add_member(text,boolean), public.gm_create_user(text,text,text,boolean), public.gm_remove_member(uuid), public.gm_set_password(uuid,text) to authenticated;

-- ---------- Start: GameBase-Admins (also du) werden Gastromanager-Admins ----------
insert into public.gm_members(user_id, is_admin)
  select id, true from public.profiles where is_admin
  on conflict (user_id) do nothing;

-- ---------- Live-Aktualisierung (mehrere Geräte gleichzeitig) ----------
do $$ begin
  alter publication supabase_realtime add table public.gm_docs;
exception when others then null; end $$;
