export interface SlackMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  app_id?: string;
  bot_profile?: { app_id?: string };
  subtype?: string;
  text?: string;
  username?: string;
  thread_ts?: string;
  latest_reply?: string;
  reactions?: { name: string; users?: string[] }[];
  blocks?: unknown[];
  attachments?: unknown[];
}

export interface Speaker {
  name: string;
  icon: string;
}

export interface Slack {
  post(channel: string, text: string, as?: Speaker, threadTs?: string): Promise<string>;
  history(channel: string, oldest: string): Promise<SlackMessage[]>;
  replies(channel: string, ts: string): Promise<SlackMessage[]>;
  permalink(channel: string, ts: string): Promise<string | null>;
}

export class SlackApiError extends Error {
  readonly code: string;
  constructor(method: string, code: string) {
    super(`슬랙 ${method}: ${code}`);
    this.code = code;
  }
}

const CONNECT_ERRORS = new Set(['UND_ERR_CONNECT_TIMEOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);

function isConnectError(err: unknown): boolean {
  const code = (err as { cause?: { code?: string } })?.cause?.code;
  return code !== undefined && CONNECT_ERRORS.has(code);
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Page {
  messages?: SlackMessage[];
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
}

export function createSlack(token: string, fetchImpl: typeof fetch = fetch, waits: number[] = [2_000, 5_000, 10_000, 20_000]): Slack {
  async function call<T>(method: string, params: Record<string, string>, write: boolean): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const wait = waits[attempt];
      let res: Response;
      try {
        res = await fetchImpl(`https://slack.com/api/${method}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
          body: new URLSearchParams(params).toString(),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (err) {
        if (wait === undefined || (write && !isConnectError(err))) throw err;
        await pause(wait);
        continue;
      }
      if (res.status === 429 && wait !== undefined) {
        await res.body?.cancel();
        await pause(Number(res.headers.get('retry-after') ?? 30) * 1000);
        continue;
      }
      if (!res.ok) {
        if (write || wait === undefined) throw new Error(`슬랙 ${method}: HTTP ${res.status}`);
        await res.body?.cancel();
        await pause(wait);
        continue;
      }
      const body = (await res.json()) as { ok: boolean; error?: string } & T;
      if (!body.ok) throw new SlackApiError(method, body.error ?? 'unknown_error');
      return body;
    }
  }

  async function pages(method: string, params: Record<string, string>): Promise<SlackMessage[]> {
    const all: SlackMessage[] = [];
    let cursor = '';
    do {
      const page: Page = await call<Page>(method, { ...params, limit: '200', ...(cursor ? { cursor } : {}) }, false);
      all.push(...(page.messages ?? []));
      cursor = page.response_metadata?.next_cursor ?? '';
    } while (cursor);
    return all;
  }

  return {
    async post(channel, text, as, threadTs) {
      const body = await call<{ ts: string }>('chat.postMessage', {
        channel, text, unfurl_links: 'false', unfurl_media: 'false', ...(as ? { username: as.name, icon_emoji: as.icon } : {}),
        ...(threadTs ? { thread_ts: threadTs } : {}),
      }, true);
      return body.ts;
    },
    history: (channel, oldest) => pages('conversations.history', { channel, oldest }),
    replies: (channel, ts) => pages('conversations.replies', { channel, ts }),
    permalink: async (channel, ts) => (await call<{ permalink?: string }>('chat.getPermalink', { channel, message_ts: ts }, false)).permalink ?? null,
  };
}

export function escapeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export function plainText(text: string): string {
  return text
    .replace(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, '$1')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}
