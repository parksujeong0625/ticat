import express from 'express';
import cors from 'cors';
import { db, userFromRequest } from './db.js';
import { runAgent } from './agent.js';
import { computeProfile, toolByName } from './tools.js';
import { syncKopis, castRadar } from './jobs.js';
import { listMusicals } from './kopis.js';

const app = express();
const origins = (process.env.ALLOWED_ORIGINS || 'https://parksujeong0625.github.io').split(',');
app.use(cors({ origin: origins }));
app.use(express.json({ limit: '200kb' }));

// 사용자별 요청 제한 (분당 20회)
const hits = new Map();
function rateLimit(key, max = 20) {
  const now = Date.now(), win = 60_000;
  const arr = (hits.get(key) || []).filter((t) => now - t < win);
  arr.push(now); hits.set(key, arr);
  return arr.length <= max;
}

const auth = async (req, res, next) => {
  const user = await userFromRequest(req).catch(() => null);
  if (!user) return res.status(401).json({ error: '로그인이 필요해요' });
  if (!rateLimit(user.id)) return res.status(429).json({ error: '잠시 후 다시 시도해 주세요' });
  req.user = user;
  next();
};

// 자동 정기 작업: 서버가 깨어날 때(/health 호출 포함) 필요하면 백그라운드로 실행.
// 공연 DB가 비었거나 20시간 넘게 안 갱신됐으면 KOPIS 동기화, 50분마다 캐스팅 레이더.
let running = false, lastRadar = 0;
async function maybeRunJobs() {
  if (running) return;
  running = true;
  try {
    const { data } = await db.from('ticat_performances').select('updated_at').order('updated_at', { ascending: false }).limit(1);
    const last = data?.[0]?.updated_at ? Date.parse(data[0].updated_at) : 0;
    const { count: noArea } = await db.from('ticat_performances').select('id', { count: 'exact', head: true }).is('area', null);
    if ((noArea || 0) > 50) console.log('area backfill', JSON.stringify(await syncKopis({ incremental: false, maxDetails: 60 })));
    else if (Date.now() - last > 20 * 3600e3) console.log('sync', JSON.stringify(await syncKopis({ incremental: last > 0, maxDetails: last > 0 ? 150 : 400 })));
    if (Date.now() - lastRadar > 50 * 60e3) { lastRadar = Date.now(); console.log('radar', JSON.stringify(await castRadar())); }
  } catch (e) { console.error('jobs', e); } finally { running = false; }
}

app.get('/health', (_req, res) => { res.json({ ok: true, jobs: running ? 'running' : 'idle' }); maybeRunJobs(); });

// 대화형 Agent
app.post('/api/chat', auth, async (req, res) => {
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.filter((m) => m && typeof m.content === 'string' && ['user', 'assistant'].includes(m.role)).map((m) => ({ role: m.role, content: m.content.slice(0, 1500) })) : null;
  if (!messages?.length) return res.status(400).json({ error: 'messages 필요' });
  // 베타 비용 보호: 1인당 하루(한국 시간) 대화 횟수 제한
  const LIMIT = +process.env.DAILY_CHAT_LIMIT || 40;
  const kstMidnight = new Date(Math.floor((Date.now() + 9 * 3600e3) / 864e5) * 864e5 - 9 * 3600e3).toISOString();
  const { count } = await db.from('ticat_agent_logs').select('id', { count: 'exact', head: true }).eq('user_id', req.user.id).gte('created_at', kstMidnight);
  if ((count || 0) >= LIMIT) return res.json({ text: `베타 기간이라 하루 대화는 ${LIMIT}번까지예요. 내일 다시 이야기해요! 홈 추천과 감시는 계속 작동해요.`, steps: [], status: 'limited' });
  try {
    res.json(await runAgent({ userId: req.user.id, messages }));
  } catch (e) {
    console.error('chat', e);
    res.status(502).json({ error: '지금 답을 만들지 못했어요. 잠시 후 다시 시도해 주세요.' });
  }
});

// 둘러보기 대화: 로그인 없이 IP당 하루 3번, 공연 검색만
const guestHits = new Map();
app.post('/api/guest-chat', async (req, res) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const key = `${day}:${ip}`;
  const used = guestHits.get(key) || 0;
  const LIMIT = +process.env.GUEST_CHAT_LIMIT || 3;
  if (used >= LIMIT) return res.json({ text: '둘러보기 대화는 하루 3번까지예요. 카카오로 로그인하면 계속 이야기할 수 있고, 내 취향에 맞춘 추천도 해 드려요.', steps: [], status: 'guest_limited', remaining: 0 });
  const messages = Array.isArray(req.body?.messages) ? req.body.messages.filter((m) => m && typeof m.content === 'string' && ['user', 'assistant'].includes(m.role)).slice(-6).map((m) => ({ role: m.role, content: m.content.slice(0, 600) })) : null;
  if (!messages?.length) return res.status(400).json({ error: 'messages 필요' });
  guestHits.set(key, used + 1);
  if (guestHits.size > 5000) guestHits.clear();
  try { res.json({ ...(await runAgent({ userId: null, messages, guest: true })), remaining: LIMIT - used - 1 }); }
  catch (e) { console.error('guest-chat', e); res.status(502).json({ error: '지금 답을 만들지 못했어요' }); }
});

// 홈 화면 데이터: 프로필 + 감시 + 최근 알림
app.get('/api/home', auth, async (req, res) => {
  const uid = req.user.id;
  const [profile, watches, notes] = await Promise.all([
    computeProfile(uid),
    db.from('ticat_watches').select('id,type,target,last_checked_at').eq('user_id', uid).eq('active', true),
    db.from('ticat_notifications').select('id,kind,title,body,url,created_at,read_at').eq('user_id', uid).order('created_at', { ascending: false }).limit(5),
  ]);
  res.json({ profile, watches: watches.data || [], notifications: notes.data || [] });
});

// 홈 추천 카드 (LLM 없이 바로 계산)
app.get('/api/recommend', auth, async (req, res) => {
  try {
    const days = Math.min(+req.query.days || 30, 90);
    const to = new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
    res.json(await toolByName.recommend_performance.run({ to, k: +req.query.k || 5 }, { userId: req.user.id }));
  } catch (e) { console.error('recommend', e); res.status(500).json({ error: '추천을 만들지 못했어요' }); }
});

// 푸시 구독 등록
app.post('/api/push/subscribe', auth, async (req, res) => {
  const s = req.body;
  if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) return res.status(400).json({ error: 'invalid subscription' });
  await db.from('ticat_push_subscriptions').upsert({ endpoint: s.endpoint, user_id: req.user.id, p256dh: s.keys.p256dh, auth: s.keys.auth });
  res.json({ ok: true });
});
app.get('/api/push/key', (_req, res) => res.json({ key: process.env.VAPID_PUBLIC_KEY || null }));

// 수동 잡 실행 (운영자용, JOB_TOKEN 필요)
app.post('/jobs/:name', async (req, res) => {
  if (!process.env.JOB_TOKEN || req.headers['x-job-token'] !== process.env.JOB_TOKEN) return res.status(403).end();
  const run = req.params.name === 'sync' ? syncKopis : req.params.name === 'radar' ? castRadar : null;
  if (!run) return res.status(404).end();
  try { res.json(await run()); } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// 진단: 키 값은 노출하지 않고 연결 상태만 보여준다
app.get('/debug/status', async (_req, res) => {
  const kind = (v = '') => {
    v = v.replace(/\s+/g, '');
    if (v.startsWith('sb_secret_')) return 'supabase secret (OK)';
    if (v.startsWith('sb_publishable_')) return 'supabase publishable (공개키 - 틀림)';
    if (v.startsWith('eyJ')) { try { return 'legacy JWT role=' + JSON.parse(Buffer.from(v.split('.')[1], 'base64url').toString()).role; } catch { return 'JWT?'; } }
    if (v.startsWith('sk-ant-')) return 'anthropic (OK)';
    return v ? `알 수 없음(${v.length}자)` : '없음';
  };
  const out = { jobs: running ? 'running' : 'idle', env: { supabase: kind(process.env.SUPABASE_SERVICE_ROLE_KEY), anthropic: kind(process.env.ANTHROPIC_API_KEY), kopis: process.env.KOPIS_API_KEY ? `${process.env.KOPIS_API_KEY.trim().length}자` : '없음' } };
  try { const { count, error } = await db.from('ticat_performances').select('id', { count: 'exact', head: true }); out.db = error ? `error (${error.code || 'db'})` : `ok, ${count} shows`; } catch (e) { out.db = `error (${e.name})`; }
  try { const t = Date.now(); const rows = await listMusicals({ rows: 5 }); out.kopis = `ok, ${rows.length} rows, ${Date.now() - t}ms`; } catch (e) { out.kopis = `error (${e.code || e.name})`; }
  res.json(out);
});

const port = process.env.PORT || 3000;
app.listen(port, () => { console.log(`TiCAT server on :${port}`); setTimeout(maybeRunJobs, 5000); });
