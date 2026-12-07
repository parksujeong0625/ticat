// KOPIS 공연예술통합전산망 Open API 래퍼
// 출처: (재)예술경영지원센터 공연예술통합전산망(www.kopis.or.kr)
import { XMLParser } from 'fast-xml-parser';

const BASE = 'http://www.kopis.or.kr/openApi/restful';
const KEY = (process.env.KOPIS_API_KEY || '').replace(/\s+/g, '');
const parser = new XMLParser({ ignoreAttributes: true, trimValues: true });

const ymd = (d) => d.toISOString().slice(0, 10).replaceAll('-', '');
const toDate = (s) => (s ? s.replaceAll('.', '-') : null); // '2026.12.19' -> '2026-12-19'
const arr = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);

async function get(path, params, { retries = 2 } = {}) {
  if (!KEY) throw Object.assign(new Error('KOPIS_API_KEY 없음'), { code: 'CONFIG' });
  const qs = new URLSearchParams({ service: KEY, ...params });
  for (let i = 0; ; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(`${BASE}/${path}?${qs}`, { signal: ctrl.signal });
      if (!res.ok) throw Object.assign(new Error(`KOPIS ${res.status}`), { code: res.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM' });
      return parser.parse(await res.text());
    } catch (e) {
      if (i >= retries) throw e;
      await new Promise((r) => setTimeout(r, 500 * 4 ** i)); // 0.5s, 2s
    } finally {
      clearTimeout(t);
    }
  }
}

// 뮤지컬(GGGA) 공연 목록. KOPIS 제한: 한 번에 최대 31일, 페이지당 최대 100건.
// afterdate(YYYYMMDD)를 주면 그날 이후 등록·수정된 공연만 온다 → 증분 동기화에 사용.
export async function listMusicals({ from = new Date(), days = 31, page = 1, rows = 100, afterdate } = {}) {
  const to = new Date(from.getTime() + Math.min(days, 31) * 864e5);
  const params = { stdate: ymd(from), eddate: ymd(to), cpage: page, rows, shcate: 'GGGA' };
  if (afterdate) params.afterdate = afterdate;
  const x = await get('pblprfr', params);
  const code = x?.dbs?.returncode ?? x?.returncode;
  if (code && !['00', '04', 0, 4].includes(code)) throw Object.assign(new Error(`KOPIS returncode ${code}`), { code: code === '02' || code === 2 ? 'CONFIG' : 'UPSTREAM' });
  return arr(x?.dbs?.db).map((d) => ({
    id: d.mt20id,
    title: d.prfnm,
    start_date: toDate(d.prfpdfrom),
    end_date: toDate(d.prfpdto),
    venue: d.fcltynm,
    poster: d.poster,
    genre: d.genrenm,
    state: d.prfstate,
    area: d.area || null,
  }));
}

// 공연 상세 (출연진, 가격, 공연시간 안내)
export async function detail(id) {
  const x = await get(`pblprfr/${id}`, {});
  const d = x?.dbs?.db;
  if (!d) return null;
  return {
    id: d.mt20id,
    title: d.prfnm,
    start_date: toDate(d.prfpdfrom),
    end_date: toDate(d.prfpdto),
    venue: d.fcltynm,
    cast_text: d.prfcast || '',
    price_text: d.pcseguidance || '',
    schedule_text: d.dtguidance || '',
    poster: d.poster,
    genre: d.genrenm,
    state: d.prfstate,
    area: d.area || null,
    booking_links: arr(d.relates?.relate).map((r) => ({ name: r.relatenm, url: r.relateurl })).filter((r) => r.url),
    is_original: d.musicalcreate === 'Y',
    is_license: d.musicallicense === 'Y',
    runtime: d.prfruntime || null,
  };
}
