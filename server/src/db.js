import { createClient } from '@supabase/supabase-js';

const clean = (v) => (v || '').replace(/\s+/g, ''); // 붙여넣기 중 들어간 줄바꿈·공백 제거
const url = clean(process.env.SUPABASE_URL);
const serviceKey = clean(process.env.SUPABASE_SERVICE_ROLE_KEY);
if (!url || !serviceKey) console.warn('[db] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 가 설정되지 않았어요');

// 서버 전용(service role). 사용자 데이터는 항상 user_id로 직접 필터한다.
export const db = createClient(url || 'http://localhost', serviceKey || 'missing', {
  auth: { persistSession: false },
});

// 요청의 Bearer 토큰(Supabase 로그인 세션)으로 사용자 확인
export async function userFromRequest(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const { data, error } = await db.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user;
}
