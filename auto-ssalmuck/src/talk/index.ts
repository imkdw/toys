import { z } from 'zod';
import { reportProblem, type Context } from '../context.ts';
import { renderPrompt } from '../prompts.ts';
import { dailyReport } from '../report/daily.ts';
import { plainText, type SlackMessage } from '../shared/slack.ts';
import { days, kstDate, kstDateTime, slackTs } from '../shared/time.ts';
import { PERSONAS, type Persona } from './personas.ts';
import { RELAYED_NAMES } from './relay.ts';

const CURSOR = 'talk_cursor';
const CALLS = 'talk_calls';
const ASKED = 'expansion_asked';

const replySchema = z.object({ message: z.string().nullable(), lesson: z.string().nullable(), expansionQuestion: z.string().nullable() });

interface Line {
  ts: string;
  speaker: string;
  text: string;
  own: boolean;
}

async function readChannel(ctx: Context): Promise<Line[]> {
  const parents = await ctx.slack.history(ctx.ids.talk, slackTs(new Date(ctx.now().getTime() - days(3))));
  const all: SlackMessage[] = [...parents];
  for (const parent of parents) {
    if (parent.latest_reply) all.push(...(await ctx.slack.replies(ctx.ids.talk, parent.ts)).filter((m) => m.ts !== parent.ts));
  }
  return all
    .filter((m) => m.text?.trim() && (!m.subtype || m.subtype === 'bot_message'))
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .map((m) => {
      const byProgram = m.user === ctx.ids.manager || (m.app_id ?? m.bot_profile?.app_id) === ctx.ids.managerApp;
      const own = byProgram && !RELAYED_NAMES.includes(m.username ?? '');
      return { ts: m.ts, own, speaker: byProgram ? (m.username ?? '프로그램') : '동우 계정', text: plainText(m.text!).slice(0, 3_000) };
    });
}

function unseen(ctx: Context, lines: Line[]): Line[] {
  const cursor = ctx.store.getMeta(CURSOR);
  if (cursor === null) {
    ctx.store.setMeta(CURSOR, slackTs(ctx.now()));
    return [];
  }
  return lines.filter((l) => !l.own && l.ts > cursor);
}

export async function hasNewTalk(ctx: Context): Promise<boolean> {
  return unseen(ctx, await readChannel(ctx)).length > 0;
}

function takeCall(ctx: Context): boolean {
  const today = kstDate(ctx.now());
  const [day, count] = (ctx.store.getMeta(CALLS) ?? '').split(':');
  const used = day === today ? Number(count) : 0;
  if (used >= ctx.settings.talkCallsPerDay) return false;
  ctx.store.setMeta(CALLS, `${today}:${used + 1}`);
  return true;
}

async function speak(ctx: Context, persona: Persona, topic: string, transcript: Line[]): Promise<void> {
  if (!takeCall(ctx)) return;
  const answer = await ctx.ask({
    engine: persona.engine,
    task: 'talk',
    prompt: renderPrompt('talk', {
      NOW: kstDateTime(ctx.now()),
      NAME: persona.name,
      ROLE: persona.role,
      MEMBERS: PERSONAS.map((p) => p.name).join(', '),
      TOPIC: topic,
      FACTS: JSON.stringify({ report: dailyReport(ctx), sources: ctx.store.sourceOutcomes(), lessons: ctx.store.lessons(10) }),
      TRANSCRIPT: JSON.stringify(transcript.slice(-25).map(({ speaker, text }) => ({ speaker, text }))),
    }),
    schema: replySchema,
    web: false,
    timeoutMs: 4 * 60_000,
  });
  const safe = (text: string, max: number): string => text.trim().slice(0, max).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const message = answer.message?.trim();
  if (message) {
    const text = safe(message, 1_500);
    const ts = await ctx.slack.post(ctx.ids.talk, text, { name: persona.name, icon: persona.icon });
    transcript.push({ ts, own: true, speaker: persona.name, text: message });
  }
  const question = safe(answer.expansionQuestion ?? '', 400);
  if (question && ctx.store.getMeta(ASKED) !== kstDate(ctx.now())) {
    ctx.store.setMeta(ASKED, kstDate(ctx.now()));
    await ctx.slack.post(ctx.ids.talk, `<@${ctx.ids.owner}> ${question}`, { name: persona.name, icon: persona.icon });
    transcript.push({ ts: slackTs(ctx.now()), own: true, speaker: persona.name, text: question });
  }
  const lesson = answer.lesson?.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (lesson) ctx.store.addLesson(persona.key, lesson);
}

async function converse(ctx: Context, topic: string, transcript: Line[], rounds: number): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    for (const persona of PERSONAS) {
      try {
        await speak(ctx, persona, topic, transcript);
      } catch (err) {
        reportProblem(ctx, `${persona.name} 대화 실패`, err);
      }
    }
  }
}

export async function talk(ctx: Context): Promise<void> {
  const transcript = await readChannel(ctx);
  const fresh = unseen(ctx, transcript);
  if (fresh.length === 0) return;
  ctx.store.setMeta(CURSOR, fresh.at(-1)!.ts);
  await converse(ctx, '새로 올라온 글에 답한다. 자기 역할과 관련이 없거나 피클/뮤즈/버드에게만 묻는 글이면 message 를 null 로 둔다.', transcript, 1);
}

export async function meet(ctx: Context): Promise<void> {
  const topic = '하루를 돌아보는 저녁 회의다. 오늘 결과에서 잘된 것과 막힌 것을 짚고, 내일 무엇을 다르게 찾을지 서로의 말에 이어서 정한다.';
  await converse(ctx, topic, await readChannel(ctx), 2);
}
