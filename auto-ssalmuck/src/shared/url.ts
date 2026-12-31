const TRACKING = new Set([
  'fbclid', 'gclid', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'yclid', 'igshid', 'igsh', '_ga', '_gl',
  'mc_cid', 'mc_eid', 'napm', 'n_media', 'n_query', 'n_rank', 'n_ad_group', 'n_ad', 'n_keyword_id',
  'n_keyword', 'n_campaign_type',
]);

export function canonicalize(input: string): string {
  const url = new URL(input);
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING.has(lower)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (!/^#[!/]/.test(url.hash)) url.hash = '';
  url.username = '';
  url.password = '';
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '') || '/';
  return url.href;
}

export function formKey(input: string): string | null {
  if (!URL.canParse(input)) return null;
  const url = new URL(input);
  const google = /^\/forms\/(?:u\/\d+\/)?d\/(e\/)?([\w-]+)/.exec(url.pathname);
  if (url.hostname === 'docs.google.com' && google) return `google:${google[1] ?? ''}${google[2]}`;
  const naver = /^\/response\/([\w-]+)/.exec(url.pathname);
  return url.hostname === 'form.naver.com' && naver ? `naver:${naver[1]}` : null;
}

type FormLinks = { canonical_url: string; entry_url?: string | null };

export function formConflict(a: FormLinks, b: FormLinks): boolean {
  let known: string | null = null;
  for (const url of [a.canonical_url, a.entry_url, b.canonical_url, b.entry_url]) {
    if (!url) continue;
    const key = formKey(url);
    if (known && key && key !== known) return true;
    known ??= key;
  }
  return false;
}

export function chooseCanonical(original: string, final: string): string {
  const from = new URL(original);
  const to = new URL(final);
  const landedOnGate = /(log-?in|sign-?in|auth|error|notfound|404)/i.test(to.pathname);
  const landedOnHome = to.pathname === '/' && from.pathname !== '/' && to.search === '';
  return canonicalize(landedOnGate || landedOnHome ? original : final);
}
