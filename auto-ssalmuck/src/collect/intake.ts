import type { Context } from '../context.ts';
import { parseDeadline } from '../shared/time.ts';
import { canonicalize, chooseCanonical } from '../shared/url.ts';
import type { Candidate } from '../types.ts';
import { prefilter } from '../verify/rules.ts';

export interface IntakeResult {
  added: number;
  duplicate: number;
  rejected: number;
}

const clean = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

function webUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? canonicalize(value) : null;
  } catch {
    return null;
  }
}

export async function intake(ctx: Context, source: string, candidates: Candidate[]): Promise<IntakeResult> {
  const result: IntakeResult = { added: 0, duplicate: 0, rejected: 0 };
  for (const candidate of candidates) {
    const official = webUrl(candidate.officialUrl);
    const title = clean(candidate.title, 150);
    if (!official || !title) {
      result.rejected++;
      continue;
    }
    const deadline = parseDeadline(candidate.deadline);
    let reason = prefilter(candidate, deadline, ctx.now(), ctx.settings.minHoursLeft);
    let canonicalUrl = official;
    if (!reason) {
      const probed = await ctx.probe(official);
      if ('reason' in probed) reason = probed.reason;
      else canonicalUrl = chooseCanonical(official, probed.finalUrl);
    }
    const { id, created } = ctx.store.add({
      title,
      organizer: clean(candidate.organizer, 80),
      canonicalUrl,
      prize: clean(candidate.prize, 150),
      winnerCount: candidate.winnerCount === null ? null : Math.max(0, Math.round(candidate.winnerCount)),
      deadline,
      requiredInfo: [...new Set(candidate.requiredInfo)],
      loginProvider: candidate.loginProvider ? clean(candidate.loginProvider, 40) : null,
      source,
      sourceUrl: webUrl(candidate.sourceUrl) ?? official,
    });
    if (!created) result.duplicate++;
    else if (reason) {
      ctx.store.transition(id, 'rejected', reason);
      result.rejected++;
    } else result.added++;
  }
  ctx.log(`${source}: 신규 ${result.added}, 중복 ${result.duplicate}, 제외 ${result.rejected}`);
  return result;
}
