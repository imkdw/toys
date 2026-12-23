import { seedStrategies } from '../collect/research.ts';
import { seedFeeds } from '../collect/scan.ts';
import type { Context } from '../context.ts';
import { chunk } from '../report/inventory.ts';
import { changesBetween, currentSources, formatChanges, type Change, type Sources } from './changes.ts';

const SHARED = 'shared_sources';

function seeded(ctx: Context): Sources {
  seedStrategies(ctx);
  seedFeeds(ctx);
  return currentSources(ctx.store.learning);
}

export const unsyncedChanges = (ctx: Context): Change[] => changesBetween(ctx.settings, seeded(ctx));

function isInSettings(settings: Sources, change: Change): boolean {
  if ('scout' in change) return settings.scouts.some((s) => s.key === change.scout.key && s.scope === change.scout.scope);
  return 'feed' in change && settings.feeds.some((f) => f.url === change.feed.url);
}

const escapeCode = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export async function share(ctx: Context): Promise<void> {
  const current = seeded(ctx);
  const saved = ctx.store.getMeta(SHARED);
  const before = saved ? (JSON.parse(saved) as Sources) : ctx.settings;
  const changes = changesBetween(before, current).filter((c) => !isInSettings(ctx.settings, c));
  if (changes.length > 0) {
    const speaker = { name: '자기개선', icon: ':seedling:' };
    const parent = await ctx.slack.post(ctx.ids.talk, `레포 반영용 변경 ${changes.length}건. 스레드를 복사해 \`pbpaste | pnpm learned\``, speaker);
    for (const part of chunk(formatChanges(changes).map(escapeCode))) await ctx.slack.post(ctx.ids.talk, `\`\`\`\n${part}\n\`\`\``, speaker, parent);
  }
  ctx.store.setMeta(SHARED, JSON.stringify(current));
}
