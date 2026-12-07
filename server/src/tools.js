// TiCAT Tool Registry (v0). 등급: R=읽기, W=상태 변경(사용자에게 알림), A/M=승인 필요(v0에는 없음)
import { db } from './db.js';

const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const WEEKDAY = ['일', '월', '화', '수', '목', '금', '토'];

async function myTickets(userId) {
  const { data, error } = await db.from('ticat_tickets').select('*').eq('user_id', userId).order('show_date', { ascending: false });
  if (error) throw error;
  return data || [];
}

// 관람 기록에서 Fan Profile 계산 (7장의 피처 중 v0 부분)
export async function getPrefs(userId) {
  const { data } = await db.from('ticat_profiles').select('*').eq('id', userId).maybeSingle();
  return data || {};
}

export async function computeProfile(userId) {
  const [t, prefs] = await Promise.all([myTickets(userId), getPrefs(userId)]);
  const now = Date.now();
  const w = (d) => (d ? 0.5 ** ((now - Date.parse(d)) / (365 * 864e5)) : 0.5); // 반감기 1년
  const actor = {}, venue = {}, slot = {}, titles = {};
  const prices = [];
  for (const k of t) {
    const wt = w(k.show_date);
    for (const a of k.cast || []) actor[a] = (actor[a] || 0) + wt;
    if (k.venue) venue[k.venue] = (venue[k.venue] || 0) + 1;
    if (k.show_date) {
      const day = WEEKDAY[new Date(k.show_date).getDay()];
      const part = k.show_time && k.show_time < '17:00' ? '낮' : '저녁';
      slot[`${day} ${part}`] = (slot[`${day} ${part}`] || 0) + 1;
    }
    titles[k.title] = (titles[k.title] || 0) + 1;
    if (k.price) prices.push(k.price);
  }
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  prices.sort((a, b) => a - b);
  const median = prices.length ? prices[Math.floor(prices.length / 2)] : null;
  const total = Object.values(actor).reduce((s, v) => s + v, 0) || 1;
  const rewatch = Object.values(titles).filter((c) => c >= 2).length / (Object.keys(titles).length || 1);
  const topActors = top(actor, 5).map(([name, v]) => ({ name, affinity: +(v / total).toFixed(2), count: t.filter((k) => (k.cast || []).includes(name)).length, source: 'tickets' }));
  // 내 정보에 직접 적은 좋아하는 배우: 관람 기록이 없어도 반영 (기록이 있으면 가산)
  for (const name of prefs.fav_actors || []) {
    const hit = topActors.find((a) => a.name === name);
    if (hit) { hit.affinity = +Math.min(1, hit.affinity + 0.15).toFixed(2); hit.source = 'tickets+stated'; }
    else topActors.push({ name, affinity: 0.3, count: 0, source: 'stated' });
  }
  const yearly = t.length ? t.filter((k) => k.show_date && Date.parse(k.show_date) > now - 365 * 864e5).length : 0;
  return {
    ticket_count: t.length,
    top_actors: topActors,
    top_venues: top(venue, 3).map(([name, count]) => ({ name, count })),
    preferred_slots: top(slot, 3).map(([slot, count]) => ({ slot, count })),
    price_median: median,
    rewatch_ratio: +rewatch.toFixed(2),
    yearly_count: yearly,
    fan_type: topActors[0]?.affinity >= 0.35 ? '배우 중심 팬' : rewatch >= 0.4 ? '작품 중심 팬' : '탐색형 팬',
    heavy: yearly >= 24 ? '헤비' : yearly >= 6 ? '미들' : '라이트',
    confidence: t.length >= 10 ? 'high' : t.length >= 3 || (prefs.fav_actors || []).length ? 'medium' : 'low',
    stated: {
      fav_actors: prefs.fav_actors || [], fav_shows: prefs.fav_shows || [], fav_styles: prefs.fav_styles || [],
      pref_days: prefs.pref_days || [], pref_time: prefs.pref_time || null, budget_per_show: prefs.budget_per_show || null,
      seat_pref: prefs.seat_pref || null, region: prefs.region || null,
    },
  };
}

export const TOOLS = [
  {
    name: 'get_user_profile',
    grade: 'R',
    description: '사용자의 Fan Profile을 돌려준다. 관람 티켓 기록으로 계산한 값(선호 배우, 시간대, 가격 중앙값, 재관람 성향)과 사용자가 내 정보에 직접 적은 취향(stated: 좋아하는 배우·작품·스타일, 선호 요일·시간, 1회 예산, 좌석)을 함께 준다. 추천·검색·감시 전에 먼저 호출한다.',
    input_schema: { type: 'object', properties: {} },
    run: async (_args, ctx) => computeProfile(ctx.userId),
  },
  {
    name: 'get_ticket_history',
    grade: 'R',
    description: '사용자가 등록한 관람 티켓을 조회하거나 집계한다. "가장 많이 본 배우", "올해 얼마 썼어" 같은 통계 질문은 반드시 이 도구로 계산한다.',
    input_schema: {
      type: 'object',
      properties: {
        aggregate: { type: 'string', enum: ['list', 'actors', 'spend', 'venues', 'titles'], description: '집계 방식' },
        year: { type: 'integer', description: '연도 필터 (예: 2026)' },
        actor: { type: 'string', description: '배우 이름 필터' },
      },
      required: ['aggregate'],
    },
    run: async ({ aggregate, year, actor }, ctx) => {
      let t = await myTickets(ctx.userId);
      if (year) t = t.filter((k) => k.show_date?.startsWith(String(year)));
      if (actor) t = t.filter((k) => (k.cast || []).some((a) => a.includes(actor)));
      const count = (f) => {
        const m = {};
        for (const k of t) for (const v of [].concat(f(k) || [])) m[v] = (m[v] || 0) + 1;
        return Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, n]) => ({ name, n }));
      };
      if (aggregate === 'actors') return { tickets: t.length, top: count((k) => k.cast) };
      if (aggregate === 'venues') return { tickets: t.length, top: count((k) => k.venue) };
      if (aggregate === 'titles') return { tickets: t.length, top: count((k) => k.title) };
      if (aggregate === 'spend') {
        const priced = t.filter((k) => k.price);
        const byMonth = {};
        for (const k of priced) { const m = k.show_date?.slice(0, 7) || '날짜없음'; byMonth[m] = (byMonth[m] || 0) + k.price; }
        return { tickets: t.length, priced: priced.length, missing_price: t.length - priced.length, total: priced.reduce((s, k) => s + k.price, 0), by_month: byMonth };
      }
      return { tickets: t.slice(0, 30).map(({ title, show_date, show_time, venue, cast, seat, seat_grade, price }) => ({ title, show_date, show_time, venue, cast, seat, seat_grade, price })) };
    },
  },
  {
    name: 'search_performance',
    grade: 'R',
    description: '공연 DB에서 기간·배우·제목으로 현재/예정 뮤지컬을 찾는다. 배우 검색은 KOPIS 출연진 기준이라 회차별 출연 여부는 cast_schedule이 있을 때만 정확하다.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '제목 일부' },
        actor: { type: 'string', description: '배우 이름' },
        from: { type: 'string', description: 'YYYY-MM-DD, 기본 오늘' },
        to: { type: 'string', description: 'YYYY-MM-DD, 기본 60일 뒤' },
      },
    },
    run: async ({ query, actor, from = today(), to = plusDays(60) }) => {
      let q = db.from('ticat_performances').select('id,title,venue,start_date,end_date,cast_text,price_text,poster,state,booking_links,schedule_text').lte('start_date', to).gte('end_date', from).limit(30);
      if (query) q = q.ilike('title', `%${query}%`);
      if (actor) q = q.ilike('cast_text', `%${actor}%`);
      const { data, error } = await q;
      if (error) throw error;
      let sessions = [];
      if (actor && data?.length) {
        const { data: cs } = await db.from('ticat_cast_schedule').select('performance_id,show_date,show_time,cast').in('performance_id', data.map((d) => d.id)).gte('show_date', from).lte('show_date', to).contains('cast', [actor]).limit(50);
        sessions = cs || [];
      }
      return { performances: data || [], sessions, note: sessions.length ? undefined : '회차별 캐스팅 정보가 아직 없는 공연은 기간 단위로만 보여준다' };
    },
  },
  {
    name: 'recommend_performance',
    grade: 'R',
    description: '사용자 Fan Profile과 공연 DB로 기간 내 공연을 점수화해 상위 k개를 근거와 함께 돌려준다. 점수는 코드가 계산하며, 설명할 때 근거 필드만 사용한다.',
    input_schema: {
      type: 'object',
      properties: {
        from: { type: 'string' }, to: { type: 'string' },
        k: { type: 'integer', default: 3 },
        exclude_seen: { type: 'boolean', default: true },
      },
    },
    run: async ({ from = today(), to = plusDays(30), k = 3, exclude_seen = true }, ctx) => {
      const [profile, tickets] = await Promise.all([computeProfile(ctx.userId), myTickets(ctx.userId)]);
      const { data } = await db.from('ticat_performances').select('id,title,venue,area,start_date,end_date,cast_text,price_text,poster,booking_links,is_original,is_license,schedule_text').lte('start_date', to).gte('end_date', from).limit(600);
      const seen = new Set(tickets.map((t) => t.title));
      const st = profile.stated;
      const budget = st.budget_per_show || profile.price_median;
      const minPrice = (txt = '') => { const n = [...txt.matchAll(/([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,})\s*원/g)].map((m) => +m[1].replaceAll(',', '')).filter((v) => v >= 5000); return n.length ? Math.min(...n) : null; };
      const scored = (data || []).map((p) => {
        const reasons = [];
        let s = 0;
        for (const a of profile.top_actors) if (p.cast_text?.includes(a.name)) { s += 0.6 * a.affinity + 0.1; reasons.push(a.count ? `${a.name} 출연 (관람 ${a.count}회)` : `좋아하는 배우 ${a.name} 출연`); }
        for (const w of st.fav_shows) if (w && p.title.includes(w)) { s += 0.25; reasons.push(`좋아하는 작품 「${w}」`); }
        if (st.fav_styles.includes('창작') && p.is_original) { s += 0.08; reasons.push('좋아하는 창작 뮤지컬'); }
        if (st.fav_styles.includes('라이선스') && p.is_license) { s += 0.08; reasons.push('좋아하는 라이선스 뮤지컬'); }
        const mp = minPrice(p.price_text);
        if (budget && mp) { if (mp <= budget) { s += 0.05; reasons.push(`예산 안 (최저 ${mp.toLocaleString()}원~)`); } else if (mp > budget * 1.3) s -= 0.1; }
        if (st.pref_days.length && p.schedule_text && st.pref_days.some((d) => p.schedule_text.includes(d))) { s += 0.04; reasons.push(`${st.pref_days.join('·')}요일 공연 있음`); }
        if (profile.top_venues.some((v) => v.name === p.venue)) { s += 0.05; reasons.push(`자주 가는 ${p.venue}`); }
        // 정식 장기 공연을 하루짜리 행사·단원 발표회보다 앞에
        const run = (Date.parse(p.end_date) - Date.parse(p.start_date)) / 864e5;
        if (run >= 28) s += 0.08; else if (run >= 7) s += 0.03; else if (run < 2) s -= 0.08;
        if (/청소년|단원|발표회|정기공연|동아리|학생/.test(p.title)) s -= 0.15;
        if (/어린이|아동|키즈|가족뮤지컬/.test(`${p.title} ${p.venue || ''}`)) s -= st.fav_styles.includes('가족') ? 0.2 : 0.5;
        // 지역 순회·구민회관 공연(제목에 [서울 금천] 같은 표기)은 픽 대상에서 뒤로
        if (/\[[^\]]*(서울|경기|인천|부산|대구|광주|대전|울산|세종|강원|충|전|경|제주)[^\]]*\]|\[[가-힣]{1,4}\]$/.test(p.title)) s -= 0.2;
        const REG = { '서울': ['서울'], '경기·인천': ['경기', '인천'], '부산': ['부산'], '대구': ['대구'], '광주': ['광주'], '대전': ['대전'] };
        const want = REG[st.region] || (st.region === '기타' || !st.region ? null : null);
        const myArea = want || ['서울']; // 지역 미설정이면 서울 우선
        if (p.area) { if (myArea.some((a) => p.area.includes(a))) s += 0.05; else s -= want ? 0.6 : 0.15; }
        if (seen.has(p.title)) { s -= exclude_seen ? 1 : 0.3 * (1 - profile.rewatch_ratio); reasons.push('이미 본 작품'); }
        else reasons.push('아직 안 본 작품');
        return { id: p.id, title: p.title, venue: p.venue, area: p.area, start_date: p.start_date, end_date: p.end_date, poster: p.poster, price_text: p.price_text, booking_links: p.booking_links, cast_text: (p.cast_text || '').slice(0, 120), score: +s.toFixed(3), reasons };
      }).filter((p) => !(exclude_seen && seen.has(p.title))).sort((a, b) => b.score - a.score);
      const personalized = scored.some((p) => p.score > 0.1);
      return { profile_confidence: profile.confidence, personalized, items: scored.slice(0, k) };
    },
  },
  {
    name: 'get_seat_reviews',
    grade: 'R',
    description: '공연장 좌석 평가(사용자들이 직접 앉아본 좌석의 시야·음향·편안함·종합 점수와 한 줄 평)를 공연장·층·구역별로 집계해 돌려준다. "어디 앉아야 잘 보여?", "샤롯데 2층 어때?" 같은 질문에 쓴다. 평가 수가 적으면 그렇다고 말한다.',
    input_schema: { type: 'object', properties: { venue: { type: 'string', description: '공연장 이름 일부 (예: 샤롯데)' }, floor: { type: 'string' } }, required: ['venue'] },
    run: async ({ venue, floor }) => {
      let q = db.from('ticat_seat_reviews').select('venue,floor,zone,row_no,view_score,sound_score,comfort_score,overall,tags,comment,show_title,ticket_id,verified_photo').ilike('venue', `%${venue}%`).order('created_at', { ascending: false }).limit(300);
      if (floor) q = q.ilike('floor', `%${floor}%`);
      const { data, error } = await q;
      if (error) throw error;
      const groups = {};
      for (const r of data || []) {
        const k = [r.floor, r.zone, r.row_no].filter(Boolean).join(' ') || '위치 미상';
        const g = (groups[k] ||= { area: k, n: 0, overall: 0, view: 0, sound: 0, tags: {} });
        g.n++; g.overall += r.overall; g.view += r.view_score || r.overall; g.sound += r.sound_score || r.overall;
        for (const t of r.tags || []) g.tags[t] = (g.tags[t] || 0) + 1;
      }
      const areas = Object.values(groups).map((g) => ({ area: g.area, reviews: g.n, overall: +(g.overall / g.n).toFixed(1), view: +(g.view / g.n).toFixed(1), sound: +(g.sound / g.n).toFixed(1), top_tags: Object.entries(g.tags).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => t) })).sort((a, b) => b.overall - a.overall || b.reviews - a.reviews);
      return { venue_query: venue, total_reviews: data?.length || 0, ticket_verified: (data || []).filter((r) => r.ticket_id).length, photo_verified: (data || []).filter((r) => r.verified_photo).length, areas: areas.slice(0, 15), recent_comments: (data || []).filter((r) => r.comment).slice(0, 5).map((r) => ({ area: [r.floor, r.zone, r.row_no].filter(Boolean).join(' '), overall: r.overall, comment: r.comment })) };
    },
  },
  {
    name: 'create_watch',
    grade: 'W',
    description: '배우 또는 공연 감시를 저장한다. 배우 감시는 그 배우의 새 공연·출연 정보가 올라오면 알림을 보낸다. 이미 같은 감시가 있으면 그대로 둔다.',
    input_schema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['actor', 'performance'] },
        actor: { type: 'string' },
        performance_id: { type: 'string' },
        title: { type: 'string', description: '표시용 이름' },
      },
      required: ['type'],
    },
    run: async ({ type, actor, performance_id, title }, ctx) => {
      const target = type === 'actor' ? { actor } : { performance_id, title };
      if (type === 'actor' && !actor) throw Object.assign(new Error('배우 이름이 필요해요'), { code: 'BAD_ARGS' });
      const { data: existing } = await db.from('ticat_watches').select('id').eq('user_id', ctx.userId).eq('type', type).eq('active', true).contains('target', target).maybeSingle();
      if (existing) return { watch_id: existing.id, created: false };
      const { data, error } = await db.from('ticat_watches').insert({ user_id: ctx.userId, type, target, last_checked_at: new Date().toISOString() }).select('id').single();
      if (error) throw error;
      return { watch_id: data.id, created: true };
    },
  },
  {
    name: 'list_watches',
    grade: 'R',
    description: '사용자의 진행 중인 감시 목록과 마지막 확인 시각을 돌려준다.',
    input_schema: { type: 'object', properties: {} },
    run: async (_a, ctx) => {
      const { data } = await db.from('ticat_watches').select('id,type,target,last_checked_at,created_at').eq('user_id', ctx.userId).eq('active', true).order('created_at', { ascending: false });
      return { watches: data || [] };
    },
  },
];

export const toolByName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
export const toolSchemas = TOOLS.map(({ name, description, input_schema }) => ({ name, description, input_schema }));
