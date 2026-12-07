-- 좌석 평가는 내 관람 기록(티켓)에 연결된 경우에만. 티켓 사진이 있으면 '사진 인증'.
alter table ticat_tickets add column if not exists photo_path text;

alter table ticat_seat_reviews add column if not exists ticket_id uuid references ticat_tickets(id) on delete cascade;
alter table ticat_seat_reviews add column if not exists show_nick boolean default true;
alter table ticat_seat_reviews add column if not exists verified_photo boolean default false;
create unique index if not exists ticat_seat_reviews_ticket_uniq on ticat_seat_reviews(ticket_id);

-- 저장 시 서버가 직접 확인: 본인 티켓인지, 사진이 있는지 (클라이언트가 속일 수 없음)
create or replace function ticat_seat_review_check() returns trigger language plpgsql security definer set search_path = public as $$
declare t record;
begin
  select id, user_id, photo_path into t from ticat_tickets where id = new.ticket_id;
  if t.id is null or t.user_id <> new.user_id then
    raise exception '관람 기록(티켓)을 등록한 좌석만 평가할 수 있어요';
  end if;
  new.verified_photo := t.photo_path is not null;
  return new;
end $$;
drop trigger if exists ticat_seat_review_check on ticat_seat_reviews;
create trigger ticat_seat_review_check before insert or update on ticat_seat_reviews for each row execute function ticat_seat_review_check();

-- 티켓 사진 저장소 (비공개, 본인 폴더만)
insert into storage.buckets (id, name, public) values ('ticat-tickets', 'ticat-tickets', false) on conflict (id) do nothing;
drop policy if exists "ticat ticket photo insert" on storage.objects;
drop policy if exists "ticat ticket photo read" on storage.objects;
drop policy if exists "ticat ticket photo delete" on storage.objects;
create policy "ticat ticket photo insert" on storage.objects for insert to authenticated with check (bucket_id = 'ticat-tickets' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "ticat ticket photo read" on storage.objects for select to authenticated using (bucket_id = 'ticat-tickets' and (storage.foldername(name))[1] = auth.uid()::text);
create policy "ticat ticket photo delete" on storage.objects for delete to authenticated using (bucket_id = 'ticat-tickets' and (storage.foldername(name))[1] = auth.uid()::text);
