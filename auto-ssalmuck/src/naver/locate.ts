import type { Context } from '../context.ts';
import type { EventRow } from '../types.ts';
import { extractFacts, readableUrl } from '../verify/page.ts';

const FORM_URL = /^https:\/\/form\.naver\.com\/response\//;
const FORMS = 'naver_forms';

export interface FormPlace {
  url: string | null;
  notice: string;
}

type Known = Record<string, FormPlace>;

const known = (ctx: Context): Known => JSON.parse(ctx.store.getMeta(FORMS) ?? '{}') as Known;

function remember(ctx: Context, id: string, place: FormPlace): FormPlace {
  const waiting = new Set(ctx.store.byStatus('naver_wait').map((e) => e.id));
  const kept = Object.entries(known(ctx)).filter(([key]) => waiting.has(key));
  ctx.store.setMeta(FORMS, JSON.stringify({ ...Object.fromEntries(kept), [id]: place }));
  return place;
}

export const holdForActivity = (ctx: Context, id: string): FormPlace => remember(ctx, id, { url: null, notice: '' });

export async function locateForm(ctx: Context, event: EventRow): Promise<FormPlace> {
  const seen = known(ctx)[event.id];
  if (seen) return seen;
  if (FORM_URL.test(event.canonical_url)) return { url: event.canonical_url, notice: '' };
  const page = await ctx.readPage(readableUrl(event.canonical_url));
  if (page.kind === 'uncertain') return { url: null, notice: '' };
  if (!('body' in page) || !page.body) return holdForActivity(ctx, event.id);
  const { text, entryLinks } = extractFacts(page.finalUrl, page.body);
  for (const link of entryLinks.filter((l) => /^https:\/\/(form\.naver\.com|naver\.me)\//.test(l))) {
    const target = await ctx.probe(link);
    if ('finalUrl' in target && FORM_URL.test(target.finalUrl)) return remember(ctx, event.id, { url: target.finalUrl, notice: text.slice(0, 6_000) });
  }
  return holdForActivity(ctx, event.id);
}
