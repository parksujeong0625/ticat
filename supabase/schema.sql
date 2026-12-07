-- TiCAT v0 schema. Supabase SQL Editor에서 한 번 실행.
-- casty-stage 프로젝트와 같은 DB·로그인을 쓰므로 모든 테이블에 ticat_ 접두어를 붙인다.

create extension if not exists pgcrypto;

-- 사용자 프로필 (auth.users 1:1)
create table if not exists ticat_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  nickname text,
  monthly_budget int,
  quiet_hours text default '01-08',
  created_at timestamptz default now()
);

-- 사용자가 등록한 실관람 티켓
create table if not exists ticat_tickets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  performance_id text,                 -- KOPIS mt20id (알면)
  title text not null,
  show_date date,
  show_time text,                      -- '19:00'
  venue text,
  "cast" text[] default '{}',          -- 그 회차 출연 배우
  seat text,                           -- '1층 B열 7번'
  seat_grade text,                     -- 'VIP'
  price int,
  source text default 'manual',        -- manual | ocr | casty
  created_at timestamptz default now()
);
create index if not exists ticat_tickets_user_idx on ticat_tickets(user_id, show_date desc);

-- 공연 DB (KOPIS 동기화 + 운영자 보정)
create table if not exists ticat_performances (
  id text primary key,                 -- KOPIS mt20id
  title text not null,
  genre text,
  start_date date,
  end_date date,
  venue text,
  cast_text text,                      -- KOPIS prfcast 원문
  price_text text,
  schedule_text text,
  poster text,
  state text,                          -- 공연예정 / 공연중 / 공연완료
  booking_links jsonb default '[]',    -- KOPIS relates: [{name,url}] 예매처 Deep Link
  is_original boolean,                 -- 창작 뮤지컬
  is_license boolean,                  -- 라이선스 뮤지컬
  runtime text,
  first_seen_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index if not exists ticat_performances_dates_idx on ticat_performances(start_date, end_date);

-- 회차별 캐스팅 (운영자 입력, 이후 자동화)
create table if not exists ticat_cast_schedule (
  id uuid primary key default gen_random_uuid(),
  performance_id text references ticat_performances(id) on delete cascade,
  show_date date not null,
  show_time text not null,
  "cast" text[] not null,
  source text,
  updated_at timestamptz default now(),
  unique (performance_id, show_date, show_time)
);

-- 감시(Watch)
create table if not exists ticat_watches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('actor','performance','inventory')),
  target jsonb not null,               -- {"actor":"김준수"} 등
  active boolean default true,
  last_checked_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz default now()
);
create unique index if not exists ticat_watches_dedupe on ticat_watches(user_id, type, (target::text)) where active;

-- 알림
create table if not exists ticat_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  watch_id uuid references ticat_watches(id) on delete set null,
  kind text not null,                  -- cast_radar / new_show / seat_released
  title text not null,
  body text,
  url text,
  dedupe_key text unique,
  sent_at timestamptz,
  read_at timestamptz,
  clicked_at timestamptz,
  created_at timestamptz default now()
);

-- 웹 푸시 구독
create table if not exists ticat_push_subscriptions (
  endpoint text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz default now()
);

-- Agent 로그 (Observability)
create table if not exists ticat_agent_logs (
  id uuid primary key default gen_random_uuid(),
  trace_id text not null,
  user_id uuid,
  input text,
  steps jsonb,                         -- [{tool, args, ok, ms}]
  output text,
  input_tokens int,
  output_tokens int,
  latency_ms int,
  status text,                         -- complete / partial / failed
  created_at timestamptz default now()
);

-- RLS: 본인 데이터만
alter table ticat_profiles enable row level security;
alter table ticat_tickets enable row level security;
alter table ticat_watches enable row level security;
alter table ticat_notifications enable row level security;
alter table ticat_push_subscriptions enable row level security;
alter table ticat_performances enable row level security;
alter table ticat_cast_schedule enable row level security;
alter table ticat_agent_logs enable row level security;

create policy "ticat own profile" on ticat_profiles for all using (auth.uid() = id) with check (auth.uid() = id);
create policy "ticat own tickets" on ticat_tickets for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "ticat own watches" on ticat_watches for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "ticat own notifications" on ticat_notifications for select using (auth.uid() = user_id);
create policy "ticat own notifications update" on ticat_notifications for update using (auth.uid() = user_id);
create policy "ticat own push" on ticat_push_subscriptions for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "ticat public performances" on ticat_performances for select using (true);
create policy "ticat public cast" on ticat_cast_schedule for select using (true);
-- agent_logs: 서버(service role)만 접근
