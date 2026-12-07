import express from 'express';
import cors from 'cors';
import { db, userFromRequest } from './db.js';
import { runAgent } from './agent.js';
import { computeProfile } from './tools.js';
import { syncKopis, castRadar } from './jobs.js';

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

app.get('/health', (_req, res) => res.json({ ok: true }));

// 대화형 Agent
app.post('/api/chat', auth, async (req, res) => {
  const messages = Array.isArray(req.body?.messages) ? req.body.messages : null;
  if (!messages?.length) return res.status(400).json({ error: 'messages 필요' });
  try {
    res.json(await runAgent({ userId: req.user.id, messages }));
  } catch (e) {
    console.error('chat', e);
    res.status(502).json({ error: '지금 답을 만들지 못했어요. 잠시 후 다시 시도해 주세요.' });
  }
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

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`TiCAT server on :${port}`));
