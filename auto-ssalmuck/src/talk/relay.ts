import type { Context } from '../context.ts';
import { escapeText, plainText } from '../shared/slack.ts';
import { slackTs } from '../shared/time.ts';

export const RELAYED_PICKLE = { name: '피클 (전달)', icon: ':cucumber:' };

const CURSOR = 'relay_cursor';
const LABEL = /^\s*\[피클\]\s*/;

export async function relayPickle(ctx: Context): Promise<void> {
  const cursor = ctx.store.getMeta(CURSOR);
  if (cursor === null) {
    ctx.store.setMeta(CURSOR, slackTs(ctx.now()));
    return;
  }
  const authors = [ctx.ids.pickle, ctx.ids.owner];
  const posts = (await ctx.slack.history(ctx.ids.queue, cursor))
    .filter((m) => m.ts > cursor && LABEL.test(m.text ?? ''))
    .filter((m) => authors.includes(m.user ?? '') || (m.app_id ?? m.bot_profile?.app_id) === ctx.ids.pickleApp)
    .sort((a, b) => a.ts.localeCompare(b.ts));
  for (const post of posts) {
    const lines = plainText(post.text!).replace(LABEL, '').split('\n').map(escapeText);
    ctx.store.setMeta(CURSOR, post.ts);
    await ctx.slack.post(ctx.ids.talk, lines.join('\n').slice(0, 3_000), RELAYED_PICKLE);
  }
}
