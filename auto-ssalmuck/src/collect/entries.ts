import { z } from 'zod';
import { attribute, textOf } from '../verify/page.ts';

export interface Entry {
  url: string;
  text: string;
  direct: boolean;
}

const EVENT_WORDS = /이벤트|퀴즈|설문|만족도|응모|추첨|경품|체험단|공모|투표|기프티콘|상품권|쿠폰|포인트|증정|사전\s*(?:예약|등록)|댓글|모집|giveaway|sweepstake|contest|raffle|win\b/i;
const NOISE_HOSTS = /(^|\.)(t\.me|telegram\.org|kakao\.com|x\.com|twitter\.com|facebook\.com|instagram\.com|threads\.(net|com)|coupang\.com|googletagmanager\.com|play\.google\.com|apps\.apple\.com|w3\.org|schema\.org|purl\.org)$/i;
const MENU_PATHS = /\/(category|categories|tag|tags|login|signin|join|member|mypage|my|notice|faq|privacy|terms|policy|search|page|author|about|guide|blog)(\/|$|\.)/i;
const INSTAGRAM_WORDS = /인스타|릴스/;
const OTHER_CHANNELS = /블로그|트위터|\bX\b|유튜브/;
const SKIP_WORDS = /(?:카카오|카톡|플친)[^,.]{0,12}(?:채널|친구)\s*추가|플러스\s*친구|팔로우|팔로잉|팔로워|페이스북|스레드|앱\s*(?:설치|다운)|재학생|임산부/;
const CLOSED_WORDS = /지난\s*이벤트|이벤트\s*종료|모집\s*마감|마감됨|종료됨/;

export const worthChecking = (text: string): boolean => !SKIP_WORDS.test(text) && (!INSTAGRAM_WORDS.test(text) || OTHER_CHANNELS.test(text)) && !CLOSED_WORDS.test(text);

export function resolve(href: string, base: string): URL | null {
  try {
    const url = new URL(href, base);
    url.hash = '';
    return url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export const isNoise = (url: URL): boolean => NOISE_HOSTS.test(url.hostname);
const siteOf = (host: string): string => host.replace(/^(www|m)\./, '');
export const sameSite = (a: URL, b: URL): boolean => siteOf(a.hostname) === siteOf(b.hostname);

export function anchors(html: string, base: string): { url: URL; text: string }[] {
  return [...html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)].flatMap((m) => {
    const href = attribute(m[0].slice(0, m[0].indexOf('>') + 1), 'href');
    const url = href && !/^(#|javascript:|mailto:|tel:)/i.test(href) ? resolve(href, base) : null;
    return url ? [{ url, text: textOf(m[1]!) }] : [];
  });
}

function shapeOf(url: URL): string {
  const parts = url.pathname.split('/').filter(Boolean);
  return `${parts.slice(0, -1).join('/')}|${parts.length}|${[...url.searchParams.keys()].sort().join(',')}`;
}

function feedDocument(xml: string, base: string): Entry[] {
  const home = new URL(base);
  const field = (block: string, name: string): string => {
    const raw = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(block)?.[1] ?? '';
    return textOf(textOf(raw.replace(/<!\[CDATA\[|\]\]>/g, '')));
  };
  return [...xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)].flatMap(([block]) => {
    const url = resolve(field(block, 'link') || attribute(/<link\b[^>]*>/i.exec(block)?.[0] ?? '', 'href'), base);
    if (!url || isNoise(url)) return [];
    const text = `${field(block, 'title')} ${field(block, 'description') || field(block, 'summary')}`.trim().slice(0, 400);
    return [{ url: url.href, text, direct: !sameSite(url, home) }];
  });
}

function plainEntries(html: string): Entry[] {
  const text = textOf(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' '));
  let from = 0;
  return [...text.matchAll(/https:\/\/[^\s<>"')\]|]+/g)].flatMap((m) => {
    const url = resolve(m[0], 'https://invalid.example');
    const context = text.slice(Math.max(from, m.index - 220), m.index).trim();
    from = m.index + m[0].length;
    return url && !isNoise(url) && EVENT_WORDS.test(context) ? [{ url: url.href, text: context, direct: true }] : [];
  });
}

const eventListSchema = z.object({ events: z.array(z.unknown()) });
const listedEventSchema = z.object({
  title: z.string().min(1),
  url: z.string().optional(),
  sourceUrl: z.string().optional(),
  page: z.string().optional(),
  deadline_kst: z.string().nullish(),
  deadline: z.string().nullish(),
  endsAt: z.string().nullish(),
  prize: z.string().nullish(),
  reward: z.string().nullish(),
  prizes: z.array(z.object({ name: z.string() })).nullish(),
  organizer: z.string().nullish(),
  host: z.object({ name: z.string() }).nullish(),
  agentPolicy: z.string().nullish(),
});

function jsonEntries(base: string, body: string): Entry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  const list = eventListSchema.safeParse(parsed);
  if (!list.success) return [];
  const home = new URL(base);
  return list.data.events.flatMap((raw) => {
    const item = listedEventSchema.safeParse(raw);
    if (!item.success || item.data.agentPolicy === 'forbidden') return [];
    const event = item.data;
    const link = event.url ?? event.sourceUrl ?? event.page;
    const url = link ? resolve(link, base) : null;
    if (!url || isNoise(url)) return [];
    const day = /^20\d\d-\d\d-\d\d/.exec(event.deadline_kst ?? event.deadline ?? event.endsAt ?? '')?.[0];
    const prize = event.prize ?? event.reward ?? event.prizes?.map((p) => p.name).join(', ');
    const organizer = event.organizer ?? event.host?.name;
    const text = [`${day ? `[${day} 마감] ` : ''}${event.title}`, prize && `경품: ${prize}`, organizer && `주최: ${organizer}`].filter(Boolean).join(' | ');
    return [{ url: url.href, text: text.slice(0, 400), direct: !sameSite(url, home) }];
  });
}

export function entriesOf(base: string, html: string): Entry[] {
  if (/^\s*[{[]/.test(html)) return jsonEntries(base, html);
  if (/<(rss|feed)\b/i.test(html.slice(0, 2_000))) return feedDocument(html, base);
  const home = new URL(base);
  const longest = new Map<string, { url: URL; text: string }>();
  for (const a of anchors(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' '), base)) {
    const known = longest.get(a.url.href);
    if (!known || known.text.length < a.text.length) longest.set(a.url.href, a);
  }
  const found: Entry[] = [];
  const groups = new Map<string, { url: URL; text: string }[]>();
  for (const a of longest.values()) {
    if (!sameSite(a.url, home)) {
      if (!isNoise(a.url) && EVENT_WORDS.test(a.text)) found.push({ url: a.url.href, text: a.text.slice(0, 400), direct: true });
    } else if (a.text.length >= 8 && !MENU_PATHS.test(a.url.pathname)) {
      const shape = shapeOf(a.url);
      groups.set(shape, [...(groups.get(shape) ?? []), a]);
    }
  }
  for (const group of groups.values()) {
    const related = group.filter((a) => EVENT_WORDS.test(a.text)).length;
    if (group.length < 5 || related / group.length < 0.3) continue;
    found.push(...group.map((a) => ({ url: a.url.href, text: a.text.slice(0, 400), direct: false })));
  }
  return found.length >= 5 ? found : [...found, ...plainEntries(html).filter((p) => !found.some((f) => f.url === p.url))];
}

export function guessDeadline(text: string, now: Date): string | null {
  const near = /마감/.exec(text);
  const around = near ? text.slice(Math.max(0, near.index - 25), near.index + 25) : (/~\s*[\d.\/\-년월 ]+/.exec(text)?.[0] ?? '');
  const until = around.slice(around.lastIndexOf('~') + 1);
  const window = /\d{1,2}\s?[.\-\/월]\s?\d{1,2}/.test(until) ? until : around;
  const pad = (n: string): string => n.padStart(2, '0');
  const full = [...window.matchAll(/(20\d\d)\s?[.\-\/년]\s?(\d{1,2})\s?[.\-\/월]\s?(\d{1,2})/g)].at(-1);
  if (full) return `${full[1]}-${pad(full[2]!)}-${pad(full[3]!)}`;
  const short = /(?<![\d.])(\d{1,2})\s?(?:[.\/]|월)\s?(\d{1,2})(?!\d)/.exec(window);
  if (!short || Number(short[1]) > 12 || Number(short[2]) > 31 || Number(short[1]) < 1 || Number(short[2]) < 1) return null;
  const kst = new Date(now.getTime() + 9 * 3_600_000);
  const monthGap = Number(short[1]) - (kst.getUTCMonth() + 1);
  const year = kst.getUTCFullYear() + (monthGap < -6 ? 1 : 0);
  return `${year}-${pad(short[1]!)}-${pad(short[2]!)}`;
}
