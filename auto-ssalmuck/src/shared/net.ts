import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const blockedV4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blockedV4.addSubnet(net, prefix, 'ipv4');

const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
blockedV6.addSubnet('2001::', 23, 'ipv6');
blockedV6.addSubnet('2001:db8::', 32, 'ipv6');
blockedV6.addSubnet('2002::', 16, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blockedV4.check(ip, 'ipv4');
  if (family === 6) return publicV6.check(ip, 'ipv6') && !blockedV6.check(ip, 'ipv6');
  return false;
}

export class BlockedAddressError extends Error {
  readonly code = 'BLOCKED_ADDRESS';
}

type Resolve = (host: string) => Promise<LookupAddress[]>;

const systemResolve: Resolve = (host) =>
  new Promise((resolve, reject) =>
    dnsLookup(host, { all: true }, (err, found) => (err ? reject(err) : resolve(found))),
  );

export function guardedLookup(resolve: Resolve = systemResolve): LookupFunction {
  return (host, options, callback) => {
    resolve(host).then(
      (found) => {
        const first = found[0];
        if (!first || found.some((a) => !isPublicAddress(a.address))) {
          callback(new BlockedAddressError(`공개 주소가 아님: ${host}`), '', 0);
        } else if (options.all) {
          callback(null, found);
        } else {
          callback(null, first.address, first.family);
        }
      },
      (err) => callback(err, '', 0),
    );
  };
}

export interface Hop {
  status: number;
  location: string | null;
  body?: string;
}

export type Visit = (url: URL) => Promise<Hop>;

const MAX_BODY = 8_000_000;

function charsetOf(contentType: string, head: string): string {
  return /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
}

function decode(bytes: Buffer, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType, bytes.subarray(0, 4_000).toString('latin1'))).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

const visitWith = (readBody: boolean): Visit => (url) =>
  new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        lookup: guardedLookup(),
        signal: AbortSignal.timeout(20_000),
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; link-check)',
          accept: 'text/html,*/*;q=0.8',
          'accept-language': 'ko-KR,ko;q=0.9',
        },
      },
      (res) => {
        const hop = { status: res.statusCode ?? 0, location: res.headers.location ?? null };
        const contentType = res.headers['content-type'] ?? '';
        if (!readBody || hop.status !== 200 || !/html|xml|json|text\/plain/i.test(contentType)) {
          resolve(hop);
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size > MAX_BODY) {
            resolve({ ...hop, body: decode(Buffer.concat(chunks), contentType) });
            res.destroy();
          }
        });
        res.on('end', () => resolve({ ...hop, body: decode(Buffer.concat(chunks), contentType) }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end();
  });

export const visitOnce: Visit = visitWith(false);
export const visitAndRead: Visit = visitWith(true);

export type ProbeResult =
  | { kind: 'open' | 'uncertain'; finalUrl: string; body?: string }
  | { kind: 'dead' | 'blocked'; reason: string };

export type Probe = (url: string) => Promise<ProbeResult>;

async function visitWithRetry(visit: Visit, url: URL, waits: number[]): Promise<Hop> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await visit(url);
    } catch (err) {
      const code = (err as { code?: string }).code;
      const wait = waits[attempt];
      if (code === 'BLOCKED_ADDRESS' || wait === undefined) throw err;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

export function createProbe(visit: Visit = visitOnce, waits: number[] = [2_000, 5_000]): Probe {
  return async (input) => {
    let current: URL;
    try {
      current = new URL(input);
    } catch {
      return { kind: 'dead', reason: '주소 형식이 아님' };
    }
    for (let hop = 0; hop < 8; hop++) {
      if (current.protocol !== 'https:') return { kind: 'blocked', reason: 'HTTPS 가 아닌 주소' };
      const host = current.hostname.replace(/^\[|\]$/g, '');
      if (isIP(host) && !isPublicAddress(host)) return { kind: 'blocked', reason: '로컬/사설 주소' };
      let step: Hop;
      try {
        step = await visitWithRetry(visit, current, waits);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'BLOCKED_ADDRESS') return { kind: 'blocked', reason: '로컬/사설 주소' };
        if (code === 'ENOTFOUND') return { kind: 'dead', reason: '없는 도메인' };
        return { kind: 'uncertain', finalUrl: current.href };
      }
      if (step.status >= 300 && step.status < 400 && step.location) {
        try {
          current = new URL(step.location, current);
        } catch {
          return { kind: 'uncertain', finalUrl: current.href };
        }
        continue;
      }
      if (step.status === 404 || step.status === 410) return { kind: 'dead', reason: `HTTP ${step.status}` };
      const body = step.body === undefined ? {} : { body: step.body };
      return { kind: step.status < 300 ? 'open' : 'uncertain', finalUrl: current.href, ...body };
    }
    return { kind: 'dead', reason: '리다이렉트 반복' };
  };
}
