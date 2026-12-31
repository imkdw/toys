import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { SEARCH_CHANNELS } from './db/learning.ts';
import { TASKS } from './shared/ai.ts';
import { WORKERS, type Worker } from './types.ts';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

export const feedSchema = z.object({
  url: z.url(),
  name: z.string().min(1),
  kind: z.enum(['aggregator', 'official']),
  include: z.string().nullable(),
});

export const scoutSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1),
  engine: z.enum(['codex', 'claude']),
  scope: z.string().min(1),
});

const settingsSchema = z.object({
  dailyLimit: z.number().int().min(0),
  rampUpDays: z.number().int().min(0),
  rampUpLimit: z.number().int().min(0),
  queuePerRun: z.number().int().min(0),
  workerShares: z.record(z.enum(WORKERS), z.number().min(0)).refine((shares) => shares.피클 + shares.뮤즈 > 0),
  surveySitesPerDay: z.number().int().min(0),
  naverPerDay: z.number().int().min(0),
  feedItemsPerRun: z.number().int().min(1),
  maxStrategies: z.number().int().min(1),
  maxSearches: z.number().int().min(1),
  searchesPerRun: z.object({ naver_blog: z.number().int().min(0), youtube: z.number().int().min(0) }),
  searchPagesPerRun: z.number().int().min(1),
  searches: z.array(z.object({ channel: z.enum(SEARCH_CHANNELS), query: z.string().min(2) })),
  relayHosts: z.record(z.string(), z.string()),
  maxFeeds: z.number().int().min(1),
  lensesPerRun: z.number().int().min(1),
  lenses: z.array(z.string().min(1)).min(1),
  feeds: z.array(feedSchema),
  minHoursLeft: z.number().min(0),
  verifyPerRun: z.number().int().min(0),
  verifyConcurrency: z.number().int().min(1),
  maxVerifyAttempts: z.number().int().min(1),
  unknownAfterHours: z.number().min(1),
  replyLookbackDays: z.number().min(1),
  claudeModel: z.string().min(1),
  talkCallsPerDay: z.number().int().min(0),
  codexModels: z.record(z.enum(TASKS), z.object({ model: z.string().min(1), effort: z.enum(['low', 'medium', 'high']) })),
  maxOutstanding: z.number().int().min(1),
  minOutstanding: z.number().int().min(1),
  expressScore: z.number().int().min(0),
  expressPerDay: z.number().int().min(0),
  winChecksPerRun: z.number().int().min(1),
  scoutsPerRun: z.number().int().min(1),
  scoutConcurrency: z.number().int().min(1),
  eventsPerScout: z.number().int().min(1),
  scouts: z.array(scoutSchema).min(1),
});

export type Settings = z.infer<typeof settingsSchema>;

const slackId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}[A-Z0-9]+$`));

const optionalChannel = z.union([slackId('C'), z.literal('')]).default('');

const envSchema = z.object({
  SLACK_BOT_TOKEN: z.string().startsWith('xoxb-'),
  CHANNEL_CANDIDATES: optionalChannel,
  CHANNEL_QUEUE: optionalChannel,
  CHANNEL_PICKLE: slackId('C'),
  CHANNEL_MUSE: optionalChannel,
  CHANNEL_BIRD: optionalChannel,
  CHANNEL_REPORT: slackId('C'),
  CHANNEL_TALK: slackId('C'),
  CHANNEL_RADAR: slackId('C'),
  MANAGER_USER_ID: slackId('U'),
  MANAGER_APP_ID: slackId('A'),
  PICKLE_USER_ID: slackId('U'),
  OWNER_USER_ID: slackId('U'),
  PICKLE_APP_ID: slackId('A'),
  PICKLE_ENABLED: z.enum(['true', 'false']).default('false'),
  CHROMIUM_BIN: z.string().default(''),
  AI_ENGINES: z.enum(['both', 'codex', 'claude']).default('both'),
});

export interface SlackIds {
  candidates: string;
  queue: string;
  workerQueue: Record<Worker, string>;
  report: string;
  talk: string;
  radar: string;
  manager: string;
  managerApp: string;
  pickle: string;
  owner: string;
  pickleApp: string;
}

export const requestChannels = (ids: SlackIds): string[] =>
  [...new Set([ids.queue, ...Object.values(ids.workerQueue)])].filter((channel) => channel !== '');

export interface Config {
  settings: Settings;
  slackToken: string;
  ids: SlackIds;
  pickleEnabled: boolean;
  chromium: string;
  engines: ('codex' | 'claude')[];
}

export function loadSettings(): Settings {
  return settingsSchema.parse(JSON.parse(readFileSync(`${ROOT}config/settings.json`, 'utf8')));
}

export function loadConfig(): Config {
  const path = `${ROOT}.env`;
  if (existsSync(path)) process.loadEnvFile(path);
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(`.env 확인 필요: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  }
  const env = parsed.data;
  const settings = loadSettings();
  if (!env.CHANNEL_MUSE) settings.workerShares.뮤즈 = 0;
  if (!env.CHANNEL_BIRD) settings.workerShares.버드 = 0;
  return {
    settings,
    slackToken: env.SLACK_BOT_TOKEN,
    pickleEnabled: env.PICKLE_ENABLED === 'true',
    chromium: env.CHROMIUM_BIN,
    engines: env.AI_ENGINES === 'both' ? ['codex', 'claude'] : [env.AI_ENGINES],
    ids: {
      candidates: env.CHANNEL_CANDIDATES,
      queue: env.CHANNEL_QUEUE,
      workerQueue: { 피클: env.CHANNEL_PICKLE, 뮤즈: env.CHANNEL_MUSE, 버드: env.CHANNEL_BIRD },
      report: env.CHANNEL_REPORT,
      talk: env.CHANNEL_TALK,
      radar: env.CHANNEL_RADAR,
      manager: env.MANAGER_USER_ID,
      managerApp: env.MANAGER_APP_ID,
      pickle: env.PICKLE_USER_ID,
      owner: env.OWNER_USER_ID,
      pickleApp: env.PICKLE_APP_ID,
    },
  };
}
