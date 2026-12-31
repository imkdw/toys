import type { Context } from '../src/context.ts';
import { loadSettings } from '../src/config.ts';
import { Store } from '../src/db/repository.ts';
import type { Ask } from '../src/shared/ai.ts';
import type { Slack, SlackMessage, Speaker } from '../src/shared/slack.ts';
import type { Candidate, Verdict } from '../src/types.ts';

export const IDS = {
  candidates: 'C1', queue: 'C2', workerQueue: { 피클: 'C2', 뮤즈: 'C2', 버드: 'C2' }, report: 'C4', talk: 'C5', radar: 'C6', managerApp: 'AMANAGER', manager: 'UMANAGER', pickle: 'UPICKLE', owner: 'UOWNER', pickleApp: 'APICKLE',
};

export class FakeSlack implements Slack {
  readonly channels = new Map<string, SlackMessage[]>();
  readonly threads = new Map<string, SlackMessage[]>();
  failNextPost: 'before' | 'after' | null = null;
  private clock: () => Date;
  private seq = 0;

  constructor(clock: () => Date) {
    this.clock = clock;
  }

  private ts(): string {
    return `${Math.floor(this.clock().getTime() / 1000)}.${String(++this.seq).padStart(6, '0')}`;
  }

  messages(channel: string): SlackMessage[] {
    return this.channels.get(channel) ?? [];
  }

  write(channel: string, user: string, text: string): string {
    const ts = this.ts();
    this.channels.set(channel, [{ ts, user, text }, ...this.messages(channel)]);
    return ts;
  }

  reply(channel: string, ts: string, user: string, text: string): void {
    const parent = this.messages(channel).find((m) => m.ts === ts);
    if (!parent) throw new Error('부모 글 없음');
    const reply = { ts: this.ts(), user, text, thread_ts: ts };
    parent.latest_reply = reply.ts;
    this.threads.set(ts, [...(this.threads.get(ts) ?? []), reply]);
  }

  react(channel: string, ts: string, user: string, name = 'white_check_mark'): void {
    const message = this.messages(channel).find((m) => m.ts === ts);
    if (!message) throw new Error('글 없음');
    message.reactions = [...(message.reactions ?? []), { name, users: [user] }];
  }

  async post(channel: string, text: string, as?: Speaker, threadTs?: string): Promise<string> {
    const failure = this.failNextPost;
    this.failNextPost = null;
    if (failure === 'before') throw new Error('연결 끊김');
    if (threadTs) {
      this.reply(channel, threadTs, IDS.manager, text);
      return this.threads.get(threadTs)!.at(-1)!.ts;
    }
    const ts = this.write(channel, IDS.manager, text);
    if (as) this.messages(channel)[0]!.username = as.name;
    if (failure === 'after') throw new Error('응답 유실');
    return ts;
  }

  async history(channel: string, oldest: string): Promise<SlackMessage[]> {
    return this.messages(channel).filter((m) => m.ts > oldest);
  }

  async permalink(channel: string, ts: string): Promise<string | null> {
    return `https://slack.test/${channel}/${ts}`;
  }

  async replies(channel: string, ts: string): Promise<SlackMessage[]> {
    return [...this.messages(channel).filter((m) => m.ts === ts), ...(this.threads.get(ts) ?? [])];
  }
}

export interface Harness {
  ctx: Context;
  slack: FakeSlack;
  store: Store;
  advance: (ms: number) => void;
}

export function harness(ask: Ask = async () => { throw new Error('AI 호출 안 함'); }): Harness {
  let time = new Date('2026-12-22T00:00:00Z').getTime();
  const now = (): Date => new Date(time);
  const store = new Store(':memory:', now);
  const slack = new FakeSlack(now);
  const ctx: Context = {
    store, slack, ask, now,
    probe: async (url) => ({ kind: 'open', finalUrl: url }),
    readPage: async (url) => ({ kind: 'open', finalUrl: url }),
    settings: {
      ...loadSettings(),
      dailyLimit: 5, rampUpDays: 3, rampUpLimit: 2, queuePerRun: 3, maxOutstanding: 20, minOutstanding: 1_000, verifyConcurrency: 3, unknownAfterHours: 24,
    },
    ids: IDS,
    pickleEnabled: true,
    chromium: null,
    profilePath: '/nonexistent/profile.json',
    log: () => undefined,
    problems: [],
  };
  return { ctx, slack, store, advance: (ms) => (time += ms) };
}

export const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  title: '커피 이벤트', organizer: '주최사', officialUrl: 'https://example.com/event/1', sourceUrl: null, prize: '커피 기프티콘',
  winnerCount: 100, deadline: '2026-12-31', requiredInfo: ['name', 'phone'], loginProvider: null, purchaseRequired: false,
  evidence: '이름과 연락처만 입력', ...over,
});

export const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  verdict: 'approve', videoRequired: false, videoPlace: 'none', rewardKind: 'voucher', reason: '확인됨', officialConfirmed: true, officialSource: 'https://example.com/notice', entryUrl: null, humanSteps: [], rejectReasons: [], requiredInfo: ['name', 'phone'],
  consents: ['개인정보 수집'], winnerCount: 100, deadline: '2026-12-31', prizeValueWon: 5000, title: null, organizer: null, prize: null, eventKind: 'other', taxBurden: 'unstated', ...over,
});

export function seed(h: Harness, n: number, status: 'approved' | 'needs_human' = 'approved'): string {
  const { id } = h.store.add({
    title: `이벤트 ${n}`, organizer: '주최사', canonicalUrl: `https://example.com/${n}`, prize: '커피', winnerCount: 10,
    deadline: new Date('2027-01-31T00:00:00Z'), requiredInfo: ['name'], loginProvider: null, source: 'codex', sourceUrl: 'https://example.com/',
  });
  h.store.transition(id, status, '시드', { score: n });
  return id;
}
