import { isIP } from 'node:net';

export function safeDestination(raw: string): boolean {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  const host = url.hostname;
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    host.includes('.') && !isIP(host) && !host.startsWith('[') && !host.endsWith('.localhost') &&
    !/(?:^|\.)(?:naver\.com|google\.com|kakao\.com)\./i.test(host);
}

export function sameDestination(expected: string | null, actual: string): boolean {
  if (!expected || !safeDestination(expected) || !safeDestination(actual)) return false;
  const a = new URL(expected);
  const b = new URL(actual);
  if ((a.hostname === 'form.naver.com' && a.pathname.startsWith('/response/')) ||
      (a.hostname === 'docs.google.com' && a.pathname.startsWith('/forms/d/'))) {
    return a.origin === b.origin && a.pathname === b.pathname;
  }
  return a.href === b.href;
}
