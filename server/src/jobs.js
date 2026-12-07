// Background Agents v0
//  sync  : KOPIS 뮤지컬 목록·상세 동기화 (하루 1~2회)
//  radar : 배우 감시 ↔ 새로 들어온/바뀐 공연 매칭 → 알림 (1시간마다)
import { db } from './db.js';
import { listMusicals, detail } from './kopis.js';
import { notify } from './push.js';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function syncKopis({ windows = 4, maxDetails = 150, incremental = true } = {}) {
  // 31일 창을 4번(약 4개월) 훑는다. 증분 모드는 최근 3일 안에 등록·수정된 공연만.
  const afterdate = incremental ? new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10).replaceAll('-', '') : undefined;
  const byId = new Map();
  for (let w = 0; w < windows; w++) {
    const from = new Date(Date.now() + w * 31 * 864e5);
    for (let page = 1; page <= 10; page++) {
      const rows = await listMusicals({ from, page, afterdate });
      console.log(`[sync] window ${w} page ${page}: ${rows.length}`);
      for (const r of rows) byId.set(r.id, r);
      await sleep(300);
      if (rows.length < 100) break;
    }
  }
  const seen = [...byId.values()];
  if (!seen.length) return { listed: 0, fetched: 0, inserted: 0, castChanged: 0 };
  const { data: existing } = await db.from('ticat_performances').select('id,cast_text').in('id', seen.map((r) => r.id));
  const known = new Map((existing || []).map((r) => [r.id, r]));
  let fetched = 0, inserted = 0, castChanged = 0;
  for (const r of seen) {
    const k = known.get(r.id);
    if (k && k.cast_text && fetched >= maxDetails / 2) {
      // 이미 상세가 있는 공연은 목록 필드만 갱신
      await db.from('ticat_performances').update({ state: r.state, end_date: r.end_date, area: r.area, updated_at: new Date().toISOString() }).eq('id', r.id);
      continue;
    }
    if (fetched >= maxDetails) break;
    const d = await detail(r.id).catch(() => null);
    fetched++;
    await sleep(250); // KOPIS 쿼리 한도 보호
    const row = { ...r, ...(d || {}), updated_at: new Date().toISOString() };
    if (!k) inserted++;
    else if (d && d.cast_text && d.cast_text !== k.cast_text) castChanged++;
    const { error: upErr } = await db.from('ticat_performances').upsert(row);
    if (upErr) throw Object.assign(new Error(`upsert 실패: ${upErr.message}`), { code: 'DB' });
    if (fetched % 25 === 0) console.log(`[sync] details ${fetched}`);
  }
  return { listed: seen.length, fetched, inserted, castChanged };
}

export async function castRadar() {
  const { data: watches } = await db.from('ticat_watches').select('*').eq('type', 'actor').eq('active', true);
  let sent = 0;
  for (const w of watches || []) {
    const actor = w.target?.actor;
    if (!actor) continue;
    const since = w.last_checked_at || w.created_at;
    const { data: shows } = await db.from('ticat_performances').select('id,title,venue,start_date,end_date,cast_text,updated_at')
      .ilike('cast_text', `%${actor}%`).gte('end_date', new Date().toISOString().slice(0, 10)).gt('updated_at', since).limit(20);
    for (const p of shows || []) {
      const r = await notify({
        userId: w.user_id, watchId: w.id, kind: 'cast_radar',
        title: `${actor} 출연 「${p.title}」`,
        body: `${p.venue || ''} · ${p.start_date || ''}~${p.end_date || ''}`.trim(),
        url: `/ticat/#main`,
        dedupeKey: `cast:${w.id}:${p.id}`,
      });
      if (!r.duplicate) sent++;
    }
    await db.from('ticat_watches').update({ last_checked_at: new Date().toISOString() }).eq('id', w.id);
  }
  return { watches: watches?.length || 0, sent };
}

// CLI: node src/jobs.js sync|radar  (Render Cron Job에서 실행)
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const job = process.argv[2];
  const run = job === 'sync' ? syncKopis : job === 'full' ? () => syncKopis({ incremental: false, maxDetails: 400 }) : job === 'radar' ? castRadar : null;
  if (!run) { console.error('usage: node src/jobs.js sync|radar'); process.exit(2); }
  run().then((r) => { console.log(job, JSON.stringify(r)); process.exit(0); }, (e) => { console.error(job, 'failed', e); process.exit(1); });
}
