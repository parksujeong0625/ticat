-- 품앗이 티켓팅 + 좌석 평가 (TiCAT v0.2)
-- 원칙: 무상·정가 품앗이만. 돈·수수료·사례금, 계정(아이디/비밀번호) 공유, 연락처·계좌 게시 금지.

-- 금지 표현 검사 (DB 단계에서 막는다)
create or replace function ticat_text_ok(t text) returns boolean language sql immutable as $$
  select t is null or not (
    t ~* '(비밀번호|비번|패스워드|password|pw\s*[:=]|아이디\s*(줄|드|알려|공유|빌려)|계정\s*(공유|빌려|넘겨)|계좌|입금|송금|수고비|사례비|사례금|수수료|프리미엄|웃돈|대리\s*결제|매크로)'
    or t ~ '01[016789][- .]?[0-9]{3,4}[- .]?[0-9]{4}'
  )
$$;

create table if not exists ticat_mate_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  nickname text,
  performance_id text,
  title text not null,
  open_at timestamptz,                  -- 티켓 오픈 시각
  show_date date,
  show_time text,
  seat_grade text,
  qty int not null default 1 check (qty between 1 and 2),
  handover text not null check (handover in ('official_transfer', 'together')), -- 공식 양도 / 같이 관람
  note text check (ticat_text_ok(note) and char_length(note) <= 300),
  status text not null default 'open' check (status in ('open', 'matched', 'done', 'closed')),
  created_at timestamptz default now()
);
create index if not exists ticat_mate_requests_open_idx on ticat_mate_requests(status, open_at);

create table if not exists ticat_mate_offers (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references ticat_mate_requests(id) on delete cascade,
  helper_id uuid not null references auth.users(id) on delete cascade,
  helper_nickname text,
  message text check (ticat_text_ok(message) and char_length(message) <= 200),
  contact_note text check (char_length(contact_note) <= 120 and (contact_note is null or contact_note ~* '^https://open\.kakao\.com/')), -- 오픈채팅 링크만
  status text not null default 'offered' check (status in ('offered', 'accepted', 'declined')),
  created_at timestamptz default now(),
  unique (request_id, helper_id)
);

-- 품앗이 장부: 요청자가 "도움 받았어요"를 누르면 확정
create table if not exists ticat_mate_credits (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references ticat_mate_requests(id) on delete cascade,
  helper_id uuid not null references auth.users(id) on delete cascade,
  helped_id uuid not null references auth.users(id) on delete cascade,
  helper_nickname text,
  helped_nickname text,
  result text not null check (result in ('success', 'tried')), -- 표를 잡음 / 같이 시도해 줌
  created_at timestamptz default now(),
  unique (request_id, helper_id)
);

create table if not exists ticat_mate_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid references ticat_mate_requests(id) on delete cascade,
  offer_id uuid references ticat_mate_offers(id) on delete cascade,
  reason text check (char_length(reason) <= 300),
  created_at timestamptz default now()
);

-- 좌석 평가
create table if not exists ticat_seat_reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  nickname text,
  venue text not null,
  hall text,
  floor text,                      -- '1층'
  zone text,                       -- 'B구역' / '중앙'
  row_no text,                     -- 'C열'
  seat_no text,                    -- '12번'
  view_score int check (view_score between 1 and 5),
  sound_score int check (sound_score between 1 and 5),
  comfort_score int check (comfort_score between 1 and 5),
  overall int not null check (overall between 1 and 5),
  tags text[] default '{}',        -- '단차 좋음','난간 시야방해','배우 얼굴 잘 보임' 등
  comment text check (ticat_text_ok(comment) and char_length(comment) <= 300),
  show_title text,
  show_date date,
  created_at timestamptz default now()
);
create index if not exists ticat_seat_reviews_venue_idx on ticat_seat_reviews(venue, floor, zone);

-- RLS
alter table ticat_mate_requests enable row level security;
alter table ticat_mate_offers enable row level security;
alter table ticat_mate_credits enable row level security;
alter table ticat_mate_reports enable row level security;
alter table ticat_seat_reviews enable row level security;

-- 요청: 누구나 열람, 본인만 작성/수정. 30일 4건 제한(반복 대행 방지)
create policy "mate req read" on ticat_mate_requests for select using (true);
create policy "mate req insert" on ticat_mate_requests for insert with check (
  auth.uid() = user_id and (select count(*) from ticat_mate_requests r where r.user_id = auth.uid() and r.created_at > now() - interval '30 days') < 4);
create policy "mate req update" on ticat_mate_requests for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "mate req delete" on ticat_mate_requests for delete using (auth.uid() = user_id);

-- 지원: 지원자 본인과 요청자만 열람. 지원자는 본인 것만 작성, 요청자는 수락/거절(상태)만 변경
create policy "mate offer read" on ticat_mate_offers for select using (
  auth.uid() = helper_id or exists (select 1 from ticat_mate_requests r where r.id = request_id and r.user_id = auth.uid()));
create policy "mate offer insert" on ticat_mate_offers for insert with check (
  auth.uid() = helper_id and not exists (select 1 from ticat_mate_requests r where r.id = request_id and r.user_id = auth.uid()));
create policy "mate offer update" on ticat_mate_offers for update using (
  auth.uid() = helper_id or exists (select 1 from ticat_mate_requests r where r.id = request_id and r.user_id = auth.uid()));
create policy "mate offer delete" on ticat_mate_offers for delete using (auth.uid() = helper_id);

-- 장부: 누구나 열람(신뢰 점수). 요청자가 수락한 지원에 대해서만 기록
create policy "mate credit read" on ticat_mate_credits for select using (true);
create policy "mate credit insert" on ticat_mate_credits for insert with check (
  auth.uid() = helped_id and exists (
    select 1 from ticat_mate_offers o join ticat_mate_requests r on r.id = o.request_id
    where o.request_id = ticat_mate_credits.request_id and o.helper_id = ticat_mate_credits.helper_id and o.status = 'accepted' and r.user_id = auth.uid()));

create policy "mate report insert" on ticat_mate_reports for insert with check (auth.uid() = reporter_id);

-- 좌석 평가: 누구나 열람, 본인만 작성/수정/삭제
create policy "seat read" on ticat_seat_reviews for select using (true);
create policy "seat insert" on ticat_seat_reviews for insert with check (auth.uid() = user_id);
create policy "seat update" on ticat_seat_reviews for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "seat delete" on ticat_seat_reviews for delete using (auth.uid() = user_id);
