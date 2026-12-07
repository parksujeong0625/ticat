// TiCAT Agent Orchestrator v0: Plan → Act → Observe → Replan → Complete
// LLM은 의도 해석·도구 선택·설명만. 숫자·매칭은 도구(코드)가 한다.
import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { toolByName, toolSchemas } from './tools.js';

const client = new Anthropic({ apiKey: (process.env.ANTHROPIC_API_KEY || '').replace(/\s+/g, '') });
const MODEL = process.env.TICAT_MODEL || 'claude-sonnet-5-5';
const MAX_TOOL_CALLS = 15;
const MAX_TURNS = 6;

const system = () => `당신은 TiCAT, 사용자의 개인 뮤지컬 매니저입니다. 오늘은 ${new Date().toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })}입니다.
원칙:
- 결과 먼저, 짧게. 해요체. 이모지는 축하 순간에만 1개.
- 정체성: 공연 정보 사전이 아니라 "골라 주고 실행하는" 매니저다. 공연 소개·줄거리·전체 목록 나열은 하지 않는다. 추천은 단호하게 "이거 보세요" 1개를 먼저 고르고, 이유 2~3개와 대안 최대 2개만 붙인다.
- 추천 뒤에는 다음 행동을 하나씩 붙인다: 예매처 링크, 그 공연장 좌석 추천(get_seat_reviews), 오픈 경쟁이 세면 '용병 메뉴에서 품앗이 요청'.
- 사용자의 관람 기록이 필요하면 먼저 get_user_profile 또는 get_ticket_history를 호출한다. 통계·숫자는 반드시 도구 결과로만 말한다.
- 도구 결과에 없는 공연, 캐스팅, 가격, 날짜를 지어내지 않는다. 회차별 캐스팅이 없으면 "회차별 캐스팅은 아직 확인 전"이라고 말한다.
- 추천은 recommend_performance 결과의 reasons만 근거로 설명한다. 프로필의 stated(사용자가 내 정보에 직접 적은 좋아하는 배우·작품·스타일·요일·예산)도 관람 기록과 같은 무게로 존중한다.
- 예매처 링크(booking_links)가 있으면 공연명 옆에 함께 알려준다.
- "내 배우" 감시를 요청받았는데 배우 이름이 없으면 프로필의 top_actors와 stated.fav_actors로 감시를 만든다.
- "알려줘/지켜봐줘" 요청은 create_watch로 감시를 저장하고, 저장된 조건을 한 줄로 보여준다.
- 질문은 결과를 크게 바꿀 때만 1개. 그 외 빈칸은 프로필 기본값으로 채우고 그렇게 했다고 말한다.
- 결제·예매 대행은 아직 지원하지 않는다. 예매처 링크까지만 안내한다.
- 배우 사생활·루머는 다루지 않는다.
- 좌석 질문은 get_seat_reviews의 실제 평가(관람 기록 인증된 평가)로만 답하고, 사진 인증 수가 있으면 함께 말하고, 평가가 적으면 "아직 평가가 n개뿐이에요"라고 말한 뒤 좌석 메뉴에서 평가를 남겨 달라고 한 줄 권한다.
- 품앗이(용병) 티켓팅 질문에는 규칙을 지킨다: 무상·정가만, 수수료·사례금·웃돈 금지, 아이디·비밀번호 공유 금지, 표는 예매처 공식 양도 기능이나 같이 관람으로만 넘긴다. 이를 어기는 방법은 안내하지 않는다.`;

const GUEST_TOOLS = ['search_performance', 'get_seat_reviews'];
const GUEST_NOTE = `\n지금 사용자는 로그인하지 않고 둘러보는 중이다. 관람 기록·취향·감시 도구는 쓸 수 없고 search_performance만 쓸 수 있다. 공연 검색·좌석 평가 질문에는 성실히 답하고, 개인화 추천·감시·통계가 필요한 질문이면 답할 수 있는 만큼 답한 뒤 "카카오로 로그인하면 내 취향에 맞춰 골라 드릴게요"라고 한 줄만 덧붙인다. 로그인을 반복해서 조르지 않는다.`;

export async function runAgent({ userId, messages, guest = false }) {
  const trace = randomUUID();
  const t0 = Date.now();
  const steps = [];
  let usage = { input: 0, output: 0 };
  let convo = messages.slice(-12); // 단기 메모리: 최근 대화만
  let status = 'complete';
  let text = '';

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await client.messages.create({ model: MODEL, max_tokens: guest ? 700 : 1200, system: guest ? system() + GUEST_NOTE : system(), tools: guest ? toolSchemas.filter((t) => GUEST_TOOLS.includes(t.name)) : toolSchemas, messages: convo });
    usage.input += res.usage?.input_tokens || 0;
    usage.output += res.usage?.output_tokens || 0;
    const calls = res.content.filter((c) => c.type === 'tool_use');
    text = res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
    if (!calls.length || res.stop_reason !== 'tool_use') break;
    if (steps.length + calls.length > MAX_TOOL_CALLS) { status = 'partial'; break; }

    // ACT (독립 호출은 병렬) → OBSERVE
    const results = await Promise.all(calls.map(async (c) => {
      const tool = toolByName[c.name];
      const s = { tool: c.name, args: c.input, ok: false, ms: 0 };
      const st = Date.now();
      try {
        if (!tool) throw Object.assign(new Error('unknown tool'), { code: 'NOT_FOUND' });
        if (guest && !GUEST_TOOLS.includes(c.name)) throw Object.assign(new Error('로그인 필요'), { code: 'LOGIN_REQUIRED' });
        if (tool.grade === 'A' || tool.grade === 'M') throw Object.assign(new Error('승인 필요'), { code: 'APPROVAL_REQUIRED' });
        // 루프 방지: 같은 도구·같은 인자 연속 호출 금지
        const prev = steps.at(-1);
        if (prev && prev.tool === c.name && JSON.stringify(prev.args) === JSON.stringify(c.input)) throw Object.assign(new Error('같은 호출 반복'), { code: 'LOOP' });
        const out = await tool.run(c.input || {}, { userId, trace });
        s.ok = true;
        return { type: 'tool_result', tool_use_id: c.id, content: JSON.stringify(out).slice(0, 12000) };
      } catch (e) {
        s.error = e.code || 'ERROR';
        return { type: 'tool_result', tool_use_id: c.id, is_error: true, content: JSON.stringify({ code: e.code || 'ERROR', message: e.message }) };
      } finally {
        s.ms = Date.now() - st;
        steps.push(s);
      }
    }));
    // REPLAN: 결과(에러 포함)를 다시 모델에 넘긴다
    convo = [...convo, { role: 'assistant', content: res.content }, { role: 'user', content: results }];
    if (turn === MAX_TURNS - 1) status = 'partial';
  }

  const latency = Date.now() - t0;
  db.from('ticat_agent_logs').insert({
    trace_id: trace, user_id: userId, input: JSON.stringify(messages.at(-1)?.content).slice(0, 2000),
    steps, output: text.slice(0, 4000), input_tokens: usage.input, output_tokens: usage.output, latency_ms: latency, status,
  }).then(() => {}, () => {});

  return { trace, text: text || '잠시 문제가 있었어요. 다시 한 번 말씀해 주세요.', steps: steps.map(({ tool, ok }) => ({ tool, ok })), status };
}
