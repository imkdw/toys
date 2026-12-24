import type { Context } from '../context.ts';
import { renderPrompt } from '../prompts.ts';
import { plainText, type SlackMessage } from '../shared/slack.ts';
import { days, kstDateTime, slackTs } from '../shared/time.ts';
import { candidateListSchema, type Candidate } from '../types.ts';

const CURSOR = 'candidate_cursor';

function contentOf(message: SlackMessage): string {
  const extra = message.attachments?.length ? `\n${JSON.stringify(message.attachments)}` : '';
  const text = message.text?.trim() ? message.text : JSON.stringify(message.blocks ?? []);
  return plainText(text + extra).slice(0, 12_000);
}

export interface SlackCandidates {
  candidates: Candidate[];
  commit: () => void;
}

export async function readSlackCandidates(ctx: Context): Promise<SlackCandidates> {
  if (!ctx.ids.candidates) return { candidates: [], commit: () => undefined };
  const cursor = ctx.store.getMeta(CURSOR) ?? slackTs(new Date(ctx.now().getTime() - days(3)));
  const messages = (await ctx.slack.history(ctx.ids.candidates, cursor))
    .filter((m) => m.ts > cursor)
    .sort((a, b) => a.ts.localeCompare(b.ts))
    .slice(0, 60);
  const last = messages.at(-1)?.ts;
  const commit = (): void => {
    if (last) ctx.store.setMeta(CURSOR, last);
  };
  const posts = messages.filter((m) => m.user !== ctx.ids.manager && (!m.subtype || m.subtype === 'bot_message')).map(contentOf);
  if (posts.length === 0) return { candidates: [], commit };
  const answer = await ctx.ask({
    engine: 'claude',
    task: 'convert',
    prompt: renderPrompt('convert', { NOW: kstDateTime(ctx.now()), POSTS: JSON.stringify(posts) }),
    schema: candidateListSchema,
    web: false,
    timeoutMs: 15 * 60_000,
  });
  return { candidates: answer.events, commit };
}
