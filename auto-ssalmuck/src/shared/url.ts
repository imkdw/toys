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

export function chooseCanonical(original: string, final: string): string {
  const from = new URL(original);
  const to = new URL(final);
  const landedOnGate = /(log-?in|sign-?in|auth|error|notfound|404)/i.test(to.pathname);
  const landedOnHome = to.pathname === '/' && from.pathname !== '/' && to.search === '';
  return canonicalize(landedOnGate || landedOnHome ? original : final);
}
