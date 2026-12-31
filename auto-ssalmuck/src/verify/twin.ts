import type { Store } from '../db/repository.ts';
import { kstDate } from '../shared/time.ts';
import { formConflict } from '../shared/url.ts';
import { UNKNOWN, type EventRow, type Status } from '../types.ts';

export type Comparable = Pick<EventRow, 'title' | 'organizer' | 'prize' | 'deadline_at' | 'canonical_url' | 'entry_url'>;

const DELIVERED: readonly Status[] = ['publishing', 'queued', 'needs_human', 'unknown', 'applied', 'won', 'lost', 'naver_wait', 'submitting'];
const INCLUDING_APPROVED: readonly Status[] = [...DELIVERED, 'approved'];
const DISTINCTIVE_LENGTH = 12;

const plain = (text: string): string => (text === UNKNOWN ? '' : text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));

function pairsOf(text: string): Set<string> {
  const pairs = new Set<string>();
  for (let i = 1; i < text.length; i++) pairs.add(text.slice(i - 1, i + 1));
  return pairs;
}

function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const left = pairsOf(a);
  const right = pairsOf(b);
  let common = 0;
  for (const pair of left) if (right.has(pair)) common++;
  return 2 * common / (left.size + right.size);
}

const numbers = (title: string) => title.normalize('NFKC').match(/\d+/g)?.join('|');
const qualifiers = (title: string) => [...title.normalize('NFKC').matchAll(/[([]([^)\]]+)[)\]]/g)].map((m) => plain(m[1]!)).join('|');

function sameOrganizer(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || (Math.min(a.length, b.length) >= 4 && (a.includes(b) || b.includes(a)));
}

function matchingDetails(a: Comparable, b: Comparable): boolean {
  if (numbers(a.title) !== numbers(b.title) || qualifiers(a.title) !== qualifiers(b.title)) return false;
  const titleA = plain(a.title);
  const titleB = plain(b.title);
  if (!titleA || !titleB || similarity(titleA, titleB) < 0.75) return false;
  const organizerMatches = sameOrganizer(plain(a.organizer), plain(b.organizer));
  if ((!a.deadline_at || !b.deadline_at) && (titleA !== titleB || !organizerMatches)) return false;

  const prizeA = plain(a.prize);
  const prizeB = plain(b.prize);
  if (!prizeA || !prizeB) {
    if (!organizerMatches || titleA !== titleB) return false;
  } else if (organizerMatches) {
    if (similarity(prizeA, prizeB) < 0.5) return false;
  } else {
    if (Math.min(titleA.length, titleB.length, prizeA.length, prizeB.length) < DISTINCTIVE_LENGTH) return false;
    if (similarity(prizeA, prizeB) < 0.8) return false;
  }
  return !formConflict(a, b);
}

export function isSameEvent(a: Comparable, b: Comparable): boolean {
  if (a.deadline_at && b.deadline_at && kstDate(new Date(a.deadline_at)) !== kstDate(new Date(b.deadline_at))) return false;
  return matchingDetails(a, b);
}

type Candidate = Comparable & { id: string };

export function findTwin(store: Store, event: Candidate, alsoApproved: boolean): Pick<EventRow, 'id'> | undefined {
  const deadline = event.deadline_at ? new Date(event.deadline_at) : null;
  for (const other of store.twinCandidates(deadline, alsoApproved ? INCLUDING_APPROVED : DELIVERED)) {
    if (other.id !== event.id && matchingDetails(event, other)) return other;
  }
  return undefined;
}
