import type { Probe } from '../shared/net.ts';

export interface PageFacts {
  url: string;
  text: string;
  costNotes: string[];
  controls: string[];
  formQuestions: string[];
  entryLinks: string[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex: string, code: string) => {
      const point = parseInt(code, hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
    })
    .replace(/&(\w+);/g, (whole, name: string) => ENTITIES[name.toLowerCase()] ?? whole);
}

const squash = (text: string): string => decodeEntities(text).replace(/\s+/g, ' ').trim();
export const textOf = (html: string): string => squash(html.replace(/<[^>]*>/g, ' '));

export function attribute(tag: string, name: string): string {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return squash(match?.[1] ?? match?.[2] ?? match?.[3] ?? '');
}

function controlsOf(html: string): string[] {
  const found = (html.match(/<(?:input|textarea|select)\b[^>]*>/gi) ?? [])
    .filter((tag) => !/^(hidden|submit|button|image|search)$/i.test(attribute(tag, 'type')))
    .map((tag) => ['type', 'name', 'id', 'placeholder', 'title', 'aria-label'].map((a) => attribute(tag, a)).filter(Boolean).join(' '));
  const labels = [...html.matchAll(/<label\b[^>]*>([\s\S]*?)<\/label>/gi)].map((m) => textOf(m[1]!)).filter(Boolean);
  return [...new Set([...found, ...labels])].slice(0, 60).map((c) => c.slice(0, 160));
}

function googleFormQuestions(html: string): string[] {
  const raw = /FB_PUBLIC_LOAD_DATA_ = ([\s\S]*?);\s*<\/script>/.exec(html)?.[1];
  if (!raw) return [];
  try {
    const items = (JSON.parse(raw) as unknown[][])[1]?.[1];
    if (!Array.isArray(items)) return [];
    return items.slice(0, 80).map((item: unknown[]) => {
      const fields = Array.isArray(item[4]) ? (item[4] as unknown[][]) : [];
      const options = fields.flatMap((f) => (Array.isArray(f[1]) ? (f[1] as unknown[][]).map((o) => String(o[0])) : []));
      const required = fields.some((f) => f[2] === 1) ? '[필수] ' : '';
      return squash([required + String(item[1] ?? ''), item[2] ?? '', options.join(', ')].filter(Boolean).join(' | ')).slice(0, 700);
    });
  } catch {
    return [];
  }
}

const FORM_HOSTS = /^(forms\.gle|form\.naver\.com|naver\.me|walla\.my|tally\.so|form\.typeform\.com)$/;

export function isFormUrl(url: URL): boolean {
  return FORM_HOSTS.test(url.hostname) || (url.hostname === 'docs.google.com' && url.pathname.startsWith('/forms/'));
}

function entryLinksOf(html: string, base: string): string[] {
  const links = [...html.matchAll(/<(a|button)\b[^>]*>([\s\S]*?)<\/\1>/gi)].flatMap((m) => {
    const tag = m[0].slice(0, m[0].indexOf('>') + 1);
    const label = textOf(m[2]!) || attribute(m[2]!, 'alt');
    const href = attribute(tag, 'href');
    const opened = /https:\/\/[^'"\s)]+/.exec(attribute(tag, 'onclick'))?.[0];
    const target = href && !/^(#|javascript:|mailto:|tel:)/i.test(href) ? href : opened;
    if (!target) return [];
    try {
      const url = new URL(target, base);
      return url.protocol === 'https:' && (isFormUrl(url) || /참여|응모|신청|설문/.test(label)) ? [url] : [];
    } catch {
      return [];
    }
  });
  const ordered = links.sort((a, b) => Number(isFormUrl(b)) - Number(isFormUrl(a)));
  return [...new Set(ordered.map((u) => u.href))].slice(0, 5);
}

const COST_WORDS = /제세\s*공과금|세금|기타\s*소득|원천\s*징수|22\s*%|본인\s*부담|자부담|배송비|착불|선결제|페이백|구매평|예약금|보증금|상차림비|차액|추가\s*(?:결제|금액|요금|주문)/g;

function costNotesOf(text: string): string[] {
  const notes: string[] = [];
  let covered = 0;
  for (const match of text.matchAll(COST_WORDS)) {
    if (match.index < covered) continue;
    covered = match.index + 140;
    notes.push(text.slice(Math.max(0, match.index - 80), covered));
  }
  return notes.slice(0, 15);
}

const VIDEO_HOSTS = /^(www\.|m\.)?youtube\.com$|^youtu\.be$/;

function videoField(html: string, name: string): string {
  const raw = new RegExp(`"${name}":("(?:[^"\\\\]|\\\\.)*")`).exec(html)?.[1];
  try {
    return raw ? String(JSON.parse(raw)) : '';
  } catch {
    return '';
  }
}

function videoFacts(url: string, html: string): PageFacts {
  const text = ['ownerChannelName', 'title', 'shortDescription'].map((name) => videoField(html, name)).join('\n').trim();
  const links = [...text.matchAll(/https:\/\/[^\s<>"')]+/g)].map((m) => m[0]).filter((link) => URL.canParse(link) && isFormUrl(new URL(link)));
  return { url, text: text.slice(0, 9_000), costNotes: costNotesOf(text), controls: [], formQuestions: [], entryLinks: [...new Set(links)].slice(0, 5) };
}

export const isReadable = (pages: PageFacts[]): boolean =>
  pages.some((p) => p.text.length >= 200 || p.formQuestions.length > 0 || p.controls.length > 0);

export function extractFacts(url: string, html: string): PageFacts {
  if (VIDEO_HOSTS.test(new URL(url).hostname)) return videoFacts(url, html);
  const visible = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, ' ');
  const alts = [...visible.matchAll(/<img\b[^>]*>/gi)].map((m) => attribute(m[0], 'alt')).filter((a) => a.length > 10);
  const text = [textOf(visible), ...new Set(alts)].join(' ');
  const formQuestions = googleFormQuestions(html);
  return {
    url,
    text: text.slice(0, 9_000),
    costNotes: costNotesOf([text, ...formQuestions].join(' ')),
    controls: controlsOf(visible),
    formQuestions,
    entryLinks: isFormUrl(new URL(url)) ? [] : entryLinksOf(visible, url),
  };
}

export const readableUrl = (url: string): string => url.replace(/^https:\/\/blog\.naver\.com\//, 'https://m.blog.naver.com/');

export async function inspectPages(read: Probe, url: string): Promise<PageFacts[]> {
  const pages: PageFacts[] = [];
  const first = await read(readableUrl(url));
  if (!('body' in first) || !first.body) return pages;
  pages.push(extractFacts(first.finalUrl, first.body));
  for (const link of pages[0]!.entryLinks.filter((l) => l !== url && l !== first.finalUrl).slice(0, 2)) {
    const next = await read(link);
    if ('body' in next && next.body) pages.push(extractFacts(next.finalUrl, next.body));
  }
  return pages;
}
