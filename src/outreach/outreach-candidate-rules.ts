/**
 * Who the 45-day follow-up may message (Bud, 23 Dec 2026).
 *
 * 1. One message per number, ever. A number that was sent to once is never
 *    drafted again, on every path (daily scan, top-up, manual generate,
 *    QuickBook import). "Sent" is the union of three records, because each
 *    alone has gaps: sent proposals, the worker's outreach lead events and the
 *    'contacted' suppression ledger. Numbers are compared by phoneKeys, so
 *    012…, +85512… and 85512… are one number.
 * 2. The list: QuickBook-import numbers at the 45-day mark, as before. Sales
 *    entries (bulk reports and close-sells) at the 45-day mark join only when
 *    OUTREACH_SALES_ENTRIES=on, and only for the company workspace. Off, the
 *    selection is exactly today's QuickBook-only pool, so nothing new is drafted.
 *    Booked close-sell customers and fields holding two numbers ("a/b") are left
 *    out of the sales-entry list.
 */
import type { Db } from 'mongodb';
import { phoneKeys } from '../reports/dupe-flags';
import { OrgId, DEFAULT_ORG, orgMatch } from './orgs';

export const QUICKBOOK_MODELS = ['csv-import'];
export const SALES_ENTRY_MODELS = ['bulk-telegram', 'bulk-paste', 'closesell-telegram', 'closesell-telegram:potential'];

export function salesEntriesListOn(orgId: OrgId, env: NodeJS.ProcessEnv = process.env): boolean {
  return orgId === DEFAULT_ORG && (env.OUTREACH_SALES_ENTRIES || '').trim().toLowerCase() === 'on';
}

/** The source models the stale pipeline keeps for this workspace. */
export function listSourceModels(orgId: OrgId, env: NodeJS.ProcessEnv = process.env): string[] {
  return salesEntriesListOn(orgId, env) ? [...QUICKBOOK_MODELS, ...SALES_ENTRY_MODELS] : [...QUICKBOOK_MODELS];
}

export interface CandidateBlocks {
  contacted: Set<string>;  // ever sent to (once-only rule)
  queued: Set<string>;     // pending / approved / in flight now
  failed: Set<string>;     // permanent send failures (privacy / invalid / deferred)
  recent: Set<string>;     // any activity after the cutoff, in any phone format
}

export interface Candidate {
  phone: string | null;
  import_models?: string[];
  booked_any?: boolean;
}

export type SkipReason =
  | 'no phone'
  | 'contacted before (one message per number)'
  | 'already queued'
  | 'send failed before (unreachable)'
  | 'active in the last 45 days'
  | 'two numbers in one field'
  | 'booked already';

const keysOf = (phone: string | null | undefined) => phoneKeys(phone);
const hits = (keys: string[], set: Set<string>) => keys.some(k => set.has(k));

/**
 * Why a candidate may not be drafted, or null when it may. `explicit` is the
 * named-phones path (manual generate, QuickBook import): there only the
 * once-only rule and the queue apply, as before for everything else.
 */
export function skipReason(c: Candidate, blocks: CandidateBlocks, opts: { explicit: boolean }): SkipReason | null {
  if (!c.phone || !c.phone.trim()) return 'no phone';
  const keys = keysOf(c.phone);
  if (keys.length === 0) return 'no phone';
  if (hits(keys, blocks.contacted)) return 'contacted before (one message per number)';
  if (hits(keys, blocks.queued)) return 'already queued';
  if (opts.explicit) return null;
  if (hits(keys, blocks.failed)) return 'send failed before (unreachable)';
  if (hits(keys, blocks.recent)) return 'active in the last 45 days';
  const fromQuickBook = (c.import_models || []).some(m => QUICKBOOK_MODELS.includes(m));
  if (!fromQuickBook) {
    if (c.phone.includes('/')) return 'two numbers in one field';
    if (c.booked_any) return 'booked already';
  }
  return null;
}

/** Keeps the candidates that may be drafted, in order, and says why the rest were not. */
export function filterCandidates<T extends Candidate>(
  candidates: T[],
  blocks: CandidateBlocks,
  opts: { explicit: boolean; limit?: number }
): { keep: T[]; skipped: Array<{ phone: string; reason: SkipReason }> } {
  const keep: T[] = [];
  const skipped: Array<{ phone: string; reason: SkipReason }> = [];
  const taken = new Set<string>(); // one proposal per number within a batch
  for (const c of candidates) {
    const reason = skipReason(c, blocks, opts) ?? (hits(keysOf(c.phone), taken) ? 'already queued' : null);
    if (reason) { skipped.push({ phone: c.phone || '(none)', reason }); continue; }
    if (opts.limit !== undefined && keep.length >= opts.limit) continue;
    keysOf(c.phone).forEach(k => taken.add(k));
    keep.push(c);
  }
  return { keep, skipped };
}

/** Read-only: the four blocking sets for a workspace, as phone keys. */
export async function loadCandidateBlocks(db: Db, orgId: OrgId, cutoffDate: string): Promise<CandidateBlocks> {
  const org = orgMatch(orgId);
  const [proposals, suppressions, workerEvents, recentEvents] = await Promise.all([
    db.collection('outreach_proposals')
      .find({ org_id: org, type: { $ne: 'payment' }, status: { $in: ['sent', 'pending', 'approved', 'in_flight'] } })
      .project<{ customer_phone: string; status: string }>({ customer_phone: 1, status: 1 }).toArray(),
    db.collection('outreach_suppressions')
      .find({ org_id: org }).project<{ customer_phone: string; failure_kind: string; status: string }>({ customer_phone: 1, failure_kind: 1, status: 1 }).toArray(),
    db.collection('leads_events')
      .find({ org_id: org, 'source.model': 'outreach-worker', deleted: { $ne: true } })
      .project<{ customer: { phone: string } }>({ 'customer.phone': 1 }).toArray(),
    db.collection('leads_events')
      .find({ org_id: org, deleted: { $ne: true }, date: { $gt: cutoffDate }, 'customer.phone': { $ne: null } })
      .project<{ customer: { phone: string } }>({ 'customer.phone': 1 }).toArray(),
  ]);
  const toSet = (phones: Array<string | null | undefined>) => new Set(phones.flatMap(p => keysOf(p)));
  return {
    contacted: toSet([
      ...proposals.filter(p => p.status === 'sent').map(p => p.customer_phone),
      ...suppressions.filter(s => s.failure_kind === 'contacted').map(s => s.customer_phone),
      ...workerEvents.map(e => e.customer?.phone),
    ]),
    queued: toSet(proposals.filter(p => p.status !== 'sent').map(p => p.customer_phone)),
    failed: toSet(suppressions
      .filter(s => ['privacy', 'invalid', 'deferred'].includes(s.failure_kind) && ['active', 'exhausted'].includes(s.status))
      .map(s => s.customer_phone)),
    recent: toSet(recentEvents.map(e => e.customer?.phone)),
  };
}

export function cutoffDateFor(staleDays: number, now: Date = new Date()): string {
  const d = new Date(now);
  d.setDate(d.getDate() - staleDays);
  return d.toISOString().slice(0, 10);
}
