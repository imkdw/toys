import type { Context } from '../context.ts';
import { escapeText, plainText } from '../shared/slack.ts';
import { slackTs } from '../shared/time.ts';

const RELAYED = {
  피클: { name: '피클 (전달)', icon: ':cucumber:' },
  뮤즈: { name: '뮤즈 (전달)', icon: ':art:' },
  버드: { name: '버드 (전달)', icon: ':bird:' },
};

export const RELAYED_NAMES: readonly string[] = Object.values(RELAYED).map((speaker) => speaker.name);

const CURSOR = 'relay_cursor';
const LABEL = /^\s*\[(피클|뮤즈|버드)\]\s*/;

export async function relayWorkers(ctx: Context): Promise<void> {
  const cursor = ctx.store.getMeta(CURSOR);
  if (cursor === null) {
    ctx.store.setMeta(CURSOR, slackTs(ctx.now()));
    return;
  }
  const authors = [ctx.ids.pickle, ctx.ids.owner];
  const channels = [...new Set([ctx.ids.queue, ...Object.values(ctx.ids.workerQueue)])];
  const posts = (await Promise.all(channels.map((channel) => ctx.slack.history(channel, cursor))))
    .flat()
    .filter((m) => m.ts > cursor && LABEL.test(m.text ?? ''))
    .filter((m) => authors.includes(m.user ?? '') || (m.app_id ?? m.bot_profile?.app_id) === ctx.ids.pickleApp)
    .sort((a, b) => a.ts.localeCompare(b.ts));
  for (const post of posts) {
    const worker = LABEL.exec(post.text!)![1] as keyof typeof RELAYED;
    const lines = plainText(post.text!).replace(LABEL, '').split('\n').map(escapeText);
    ctx.store.setMeta(CURSOR, post.ts);
    await ctx.slack.post(ctx.ids.talk, lines.join('\n').slice(0, 3_000), RELAYED[worker]);
  }
}
