import { z } from 'zod';
import { feedSchema, scoutSchema, type Settings } from '../config.ts';
import type { Learning } from '../db/learning.ts';

export type Sources = Pick<Settings, 'scouts' | 'feeds'>;

const changeSchema = z.union([
  z.strictObject({ scout: scoutSchema }),
  z.strictObject({ feed: feedSchema }),
  z.strictObject({ retire: z.string() }),
]);
export type Change = z.infer<typeof changeSchema>;

export function currentSources(learning: Learning): Sources {
  return {
    scouts: learning.activeStrategies().map(({ key, name, engine, scope }) => ({ key, name, engine, scope })),
    feeds: learning.activeFeeds().map(({ url, name, kind, include }) => ({ url, name, kind, include })),
  };
}

export function changesBetween(before: Sources, after: Sources): Change[] {
  const scouts = new Map(before.scouts.map((s) => [s.key, s.scope]));
  const feeds = new Set(before.feeds.map((f) => f.url));
  const kept = new Set([...after.scouts.map((s) => s.key), ...after.feeds.map((f) => f.url)]);
  return [
    ...after.scouts.filter((s) => scouts.get(s.key) !== s.scope).map((scout) => ({ scout })),
    ...after.feeds.filter((f) => !feeds.has(f.url)).map((feed) => ({ feed })),
    ...[...scouts.keys(), ...feeds].filter((id) => !kept.has(id)).map((retire) => ({ retire })),
  ];
}

export const formatChanges = (changes: Change[]): string[] => changes.map((c) => JSON.stringify(c));

export function parseChanges(text: string): Change[] {
  return text
    .split('\n')
    .map((line) => line.replaceAll('`', '').trim())
    .filter((line) => line.startsWith('{'))
    .map((line) => changeSchema.parse(JSON.parse(line)));
}

export function applyChanges<T extends Sources>(settings: T, changes: Change[]): T {
  const scouts = new Map(settings.scouts.map((s) => [s.key, s]));
  const feeds = new Map(settings.feeds.map((f) => [f.url, f]));
  for (const change of changes) {
    if ('scout' in change) scouts.set(change.scout.key, change.scout);
    else if ('feed' in change) feeds.set(change.feed.url, change.feed);
    else {
      scouts.delete(change.retire);
      feeds.delete(change.retire);
    }
  }
  return { ...settings, scouts: [...scouts.values()], feeds: [...feeds.values()] };
}
