-- Run once in Supabase: SQL Editor > New query > paste > Run
create table profiles (id uuid primary key references auth.users on delete cascade, name text not null default 'Member', points int not null default 0, is_mod boolean not null default false);
create table books (id uuid primary key default gen_random_uuid(), title text not null, author text, cover_path text, epub_path text not null, start_date date, end_date date, status text not null default 'upcoming' check (status in ('upcoming','current','past')));
create table progress (user_id uuid references profiles on delete cascade, book_id uuid references books on delete cascade, percent numeric default 0, cfi text, updated_at timestamptz default now(), primary key (user_id, book_id));
create table posts (id uuid primary key default gen_random_uuid(), book_id uuid references books on delete cascade, chapter_key text not null, parent_id uuid references posts on delete cascade, user_id uuid references profiles on delete cascade, body text not null, created_at timestamptz default now());
create unique index one_current_book on books (status) where status = 'current';

create function new_profile() returns trigger language plpgsql security definer as $$
begin insert into profiles (id, name) values (new.id, split_part(new.email,'@',1)); return new; end $$;
create trigger on_signup after insert on auth.users for each row execute function new_profile();
create function is_mod() returns boolean language sql security definer as $$ select coalesce((select is_mod from profiles where id = auth.uid()), false) $$;

alter table profiles enable row level security; alter table books enable row level security;
alter table progress enable row level security; alter table posts enable row level security;
create policy "read" on profiles for select to authenticated using (true);
create policy "own name or mod" on profiles for update to authenticated using (id = auth.uid() or is_mod());
create policy "read" on books for select to authenticated using (true);
create policy "mod manages" on books for all to authenticated using (is_mod()) with check (is_mod());
create policy "read" on progress for select to authenticated using (true);
create policy "own write" on progress for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "read" on posts for select to authenticated using (true);
create policy "own post" on posts for insert to authenticated with check (user_id = auth.uid());
create policy "delete own or mod" on posts for delete to authenticated using (user_id = auth.uid() or is_mod());

-- Stop members from awarding themselves points
create function guard_points() returns trigger language plpgsql as $$
begin if not is_mod() and (new.points <> old.points or new.is_mod <> old.is_mod) then raise exception 'moderators only'; end if; return new; end $$;
create trigger no_self_points before update on profiles for each row execute function guard_points();

-- Storage: create a PUBLIC bucket named "books" for covers, and use signed URLs for epubs
insert into storage.buckets (id, name, public) values ('books','books',true) on conflict do nothing;
create policy "members read files" on storage.objects for select to authenticated using (bucket_id = 'books');
create policy "mods upload" on storage.objects for insert to authenticated with check (bucket_id = 'books' and is_mod());
