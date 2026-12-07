import webpush from 'web-push';
import { db } from './db.js';

const pub = process.env.VAPID_PUBLIC_KEY;
const priv = process.env.VAPID_PRIVATE_KEY;
if (pub && priv) webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:ticat@example.com', pub, priv);

// 알림 저장(dedupe) + 웹 푸시 발송. 이미 보낸 dedupe_key면 아무것도 하지 않는다.
export async function notify({ userId, watchId, kind, title, body, url, dedupeKey }) {
  const { data: n, error } = await db.from('ticat_notifications')
    .insert({ user_id: userId, watch_id: watchId, kind, title, body, url, dedupe_key: dedupeKey })
    .select('id').single();
  if (error) {
    if (error.code === '23505') return { duplicate: true };
    throw error;
  }
  if (!pub || !priv) return { id: n.id, pushed: 0 };
  const { data: subs } = await db.from('ticat_push_subscriptions').select('*').eq('user_id', userId);
  let pushed = 0;
  for (const s of subs || []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify({ title, body, url, id: n.id }));
      pushed++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await db.from('ticat_push_subscriptions').delete().eq('endpoint', s.endpoint);
    }
  }
  await db.from('ticat_notifications').update({ sent_at: new Date().toISOString() }).eq('id', n.id);
  return { id: n.id, pushed };
}
