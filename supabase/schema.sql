-- TiCAT v0 schema. Supabase SQL Editor에서 한 번 실행.

create extension if not exists pgcrypto;

-- 사용자 프로필 (auth.users 1:1)
create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  nickname text,
  monthly_budget int,
  quiet_hours text default '01-08',
  created_at timestamptz default now()
);

-- 사용자가 등록한 실관람 티켓
create table if not exists tickets (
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
create index if not exists tickets_user_idx on tickets(user_id, show_date desc);

-- 공연 DB (KOPIS 동기화 + 운영자 보정)
create table if not exists performances (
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
  first_seen_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index if not exists performances_dates_idx on performances(start_date, end_date);

-- 회차별 캐스팅 (운영자 입력, 이후 자동화)
create table if not exists cast_schedule (
  id uuid primary key default gen_random_uuid(),
  performance_id text references performances(id) on delete cascade,
  show_date date not null,
  show_time text not null,
  "cast" text[] not null,
  source text,
  updated_at timestamptz default now(),
  unique (performance_id, show_date, show_time)
);

-- 감시(Watch)
create table if not exists watches (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('actor','performance','inventory')),
  target jsonb not null,               -- {"actor":"김준수"} 등
  active boolean default true,
  last_checked_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz default now()
);
create unique index if not exists watches_dedupe on watches(user_id, type, (target::text)) where active;

-- 알림
create table if not exists notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  watch_id uuid references watches(id) on delete set null,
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
create table if not exists push_subscriptions (
  endpoint text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  created_at timestamptz default now()
);

-- Agent 로그 (Observability)
create table if not exists agent_logs (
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
alter table profiles enable row level security;
alter table tickets enable row level security;
alter table watches enable row level security;
alter table notifications enable row level security;
alter table push_subscriptions enable row level security;
alter table performances enable row level security;
alter table cast_schedule enable row level security;
alter table agent_logs enable row level security;

create policy "own profile" on profiles for all using (auth.uid() = id) with check (auth.uid() = id);
create policy "own tickets" on tickets for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own watches" on watches for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "own notifications" on notifications for select using (auth.uid() = user_id);
create policy "own notifications update" on notifications for update using (auth.uid() = user_id);
create policy "own push" on push_subscriptions for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "public performances" on performances for select using (true);
create policy "public cast" on cast_schedule for select using (true);
-- agent_logs: 서버(service role)만 접근
