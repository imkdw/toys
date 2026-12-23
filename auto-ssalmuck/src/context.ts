import type { SlackIds, Settings } from './config.ts';
import type { Store } from './db/repository.ts';
import type { Ask } from './shared/ai.ts';
import type { Probe } from './shared/net.ts';
import type { Slack } from './shared/slack.ts';

export interface Context {
  store: Store;
  slack: Slack;
  ask: Ask;
  probe: Probe;
  readPage: Probe;
  settings: Settings;
  ids: SlackIds;
  pickleEnabled: boolean;
  chromium: string | null;
  profilePath: string;
  now: () => Date;
  log: (message: string) => void;
  problems: string[];
}

export function reportProblem(ctx: Context, label: string, err: unknown): void {
  const message = `${label}: ${err instanceof Error ? err.message : String(err)}`;
  ctx.problems.push(message);
  ctx.log(message);
}
