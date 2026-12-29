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
import { phoneKeyRegexes, phoneKeys } from '../reports/dupe-flags';
import { OrgId, DEFAULT_ORG, orgMatch } from './orgs';

export const QUICKBOOK_MODELS = ['csv-import'];
export const SALES_ENTRY_MODELS = ['bulk-telegram', 'bulk-paste', 'closesell-telegram', 'closesell-telegram:potential'];

/**
 * The sales-entry list is on with OUTREACH_SALES_ENTRIES=on (company only).
 * Bud, 23 Dec: the first week is manual, so its drafts are always held for a
 * person's Approve, whatever the workspace's Auto/Manual mode, and at most
 * salesListDailyLimit() are prepared per day. There is no automatic mode for it.
 */
export function salesEntriesListOn(orgId: OrgId, env: NodeJS.ProcessEnv = process.env): boolean {
  return orgId === DEFAULT_ORG && (env.OUTREACH_SALES_ENTRIES || '').trim().toLowerCase() === 'on';
}

/** Sales-entry drafts prepared per day (OUTREACH_SALES_ENTRIES_DAILY, default 15 = the daily send cap). */
export function salesListDailyLimit(env: NodeJS.ProcessEnv = process.env): number {
  const n = Math.floor(Number(env.OUTREACH_SALES_ENTRIES_DAILY));
  return Number.isFinite(n) && n >= 0 && (env.OUTREACH_SALES_ENTRIES_DAILY || '').trim() !== '' ? n : 15;
}

/**
 * The QuickBook-import events of these phones in THIS workspace (not deleted):
 * another workspace's import must not make a sales-entry number skip the hold.
 */
export function quickBookImportFilter(orgId: OrgId, phones: string[]): Record<string, unknown> {
  return { org_id: orgMatch(orgId), deleted: { $ne: true }, 'source.model': { $in: QUICKBOOK_MODELS }, 'customer.phone': { $in: phones } };
}

/** A pool number that came only from sales entries (no QuickBook import): held for approval. */
export function isSalesListOnly(c: Candidate): boolean {
  return !(c.import_models || []).some(m => QUICKBOOK_MODELS.includes(m));
}

/**
 * Today's draft: every QuickBook candidate, plus sales-entry ones up to what
 * is left of the day's list. Order is kept.
 */
export function capSalesList<T extends Candidate>(candidates: T[], remainingToday: number): T[] {
  let left = Math.max(0, remainingToday);
  return candidates.filter(c => {
    if (!isSalesListOnly(c)) return true;
    if (left <= 0) return false;
    left--;
    return true;
  });
}

/** The source models the stale pipeline keeps for this workspace. */
export function listSourceModels(orgId: OrgId, env: NodeJS.ProcessEnv = process.env): string[] {
  return salesEntriesListOn(orgId, env) ? [...QUICKBOOK_MODELS, ...SALES_ENTRY_MODELS] : [...QUICKBOOK_MODELS];
}

export interface CandidateBlocks {
  contacted: Set<string>;  // ever sent to (once-only rule)
  queued: Set<string>;     // pending / approved / in flight now
  failed: Set<string>;     // any send that failed before (one attempt per number)
  recent: Set<string>;     // any activity after the cutoff, in any phone format
  booked: Set<string>;     // a close-sell that booked, in any phone format
}

export interface Candidate {
  phone: string | null;
  import_models?: string[];
}

export type SkipReason =
  | 'no phone'
  | 'contacted before (one message per number)'
  | 'already queued'
  | 'send failed before (one attempt per number)'
  | 'active in the last 45 days'
  | 'two numbers in one field'
  | 'booked already'
  | 'same number twice in this batch';

const keysOf = (phone: string | null | undefined) => phoneKeys(phone);
const hits = (keys: string[], set: Set<string>) => keys.some(k => set.has(k));

/**
 * The owner's own Telegram number (Bud, 2026-12-29), for test sends. Exempt
 * from the one-attempt rule only when named on purpose (Test on me, typed in)
 * and at claim; the automatic scan still blocks it like any other number.
 */
export const OWNER_TEST_PHONES = ['+85570597666'];
const OWNER_TEST_KEYS = new Set(OWNER_TEST_PHONES.flatMap(p => keysOf(p)));
export const isOwnerTestPhone = (phone: string | null | undefined) => hits(keysOf(phone), OWNER_TEST_KEYS);

/**
 * Why a candidate may not be drafted, or null when it may. `explicit` is the
 * named-phones path (manual generate, QuickBook import): there only the
 * one-attempt rule (sent or failed before) and the queue apply.
 */
export function skipReason(c: Candidate, blocks: CandidateBlocks, opts: { explicit: boolean }): SkipReason | null {
  if (!c.phone || !c.phone.trim()) return 'no phone';
  const keys = keysOf(c.phone);
  if (keys.length === 0) return 'no phone';
  if (opts.explicit && hits(keys, OWNER_TEST_KEYS)) return hits(keys, blocks.queued) ? 'already queued' : null;
  if (hits(keys, blocks.contacted)) return 'contacted before (one message per number)';
  if (hits(keys, blocks.queued)) return 'already queued';
  if (hits(keys, blocks.failed)) return 'send failed before (one attempt per number)';
  if (opts.explicit) return null;
  if (hits(keys, blocks.recent)) return 'active in the last 45 days';
  const fromQuickBook = (c.import_models || []).some(m => QUICKBOOK_MODELS.includes(m));
  if (!fromQuickBook) {
    if (c.phone.includes('/')) return 'two numbers in one field';
    if (hits(keys, blocks.booked)) return 'booked already';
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
    const reason = skipReason(c, blocks, opts) ?? (hits(keysOf(c.phone), taken) ? 'same number twice in this batch' : null);
    if (reason) { skipped.push({ phone: c.phone || '(none)', reason }); continue; }
    if (opts.limit !== undefined && keep.length >= opts.limit) continue;
    keysOf(c.phone).forEach(k => taken.add(k));
    keep.push(c);
  }
  return { keep, skipped };
}

const BOOKED_NOTE = '(^|; )កក់=[1-9]';

/**
 * Read-only: the blocking sets for a workspace, as phone keys. Named phones
 * (`explicit`) need only who was sent to, who failed and who is queued.
 */
export async function loadCandidateBlocks(
  db: Db, orgId: OrgId, cutoffDate: string, opts: { explicit?: boolean } = {}
): Promise<CandidateBlocks> {
  const org = orgMatch(orgId);
  const events = db.collection('leads_events');
  const phonesOnly = { 'customer.phone': 1 };
  const [proposals, suppressions, workerEvents, recentEvents, bookedEvents] = await Promise.all([
    db.collection('outreach_proposals')
      .find({ org_id: org, type: { $ne: 'payment' }, status: { $in: ['sent', 'failed', 'pending', 'approved', 'in_flight'] } })
      .project<{ customer_phone: string; status: string }>({ customer_phone: 1, status: 1 }).toArray(),
    db.collection('outreach_suppressions')
      .find({ org_id: org }).project<{ customer_phone: string; failure_kind: string; status: string }>({ customer_phone: 1, failure_kind: 1, status: 1 }).toArray(),
    events.find({ org_id: org, 'source.model': 'outreach-worker', deleted: { $ne: true } })
      .project<{ customer: { phone: string } }>(phonesOnly).toArray(),
    opts.explicit ? Promise.resolve([]) : events
      .find({ org_id: org, deleted: { $ne: true }, date: { $gt: cutoffDate }, 'customer.phone': { $ne: null } })
      .project<{ customer: { phone: string } }>(phonesOnly).toArray(),
    opts.explicit ? Promise.resolve([]) : events
      .find({ org_id: org, deleted: { $ne: true }, 'source.model': { $regex: '^closesell-telegram' },
        $or: [{ booked: { $gt: 0 } }, { note: { $regex: BOOKED_NOTE } }] })
      .project<{ customer: { phone: string } }>(phonesOnly).toArray(),
  ]);
  const toSet = (phones: Array<string | null | undefined>) => new Set(phones.flatMap(p => keysOf(p)));
  return {
    contacted: toSet([
      ...proposals.filter(p => p.status === 'sent').map(p => p.customer_phone),
      ...suppressions.filter(s => s.failure_kind === 'contacted').map(s => s.customer_phone),
      ...workerEvents.map(e => e.customer?.phone),
    ]),
    queued: toSet(proposals.filter(p => p.status !== 'sent' && p.status !== 'failed').map(p => p.customer_phone)),
    // One attempt per number: any failure counts, whatever its kind or status
    // (our own outages and resolved rows too). Reviewed by a person after 6 months.
    failed: toSet([
      ...proposals.filter(p => p.status === 'failed').map(p => p.customer_phone),
      ...suppressions.filter(s => s.failure_kind !== 'contacted').map(s => s.customer_phone),
    ]),
    recent: toSet((recentEvents as Array<{ customer: { phone: string } }>).map(e => e.customer?.phone)),
    booked: toSet((bookedEvents as Array<{ customer: { phone: string } }>).map(e => e.customer?.phone)),
  };
}

/**
 * Read-only: was this number ever sent to (any format)? The last check before
 * a queued message goes to the worker, so nothing queued earlier, or put back
 * by hand, can reach a number twice.
 */
export async function wasContactedBefore(db: Db, orgId: OrgId, phone: string): Promise<boolean> {
  const regexes = phoneKeyRegexes(keysOf(phone));
  if (regexes.length === 0) return false;
  const org = orgMatch(orgId);
  const anyPhone = (field: string) => ({ $or: regexes.map(r => ({ [field]: { $regex: r } })) });
  const [sent, ledger, event] = await Promise.all([
    db.collection('outreach_proposals').findOne({ org_id: org, type: { $ne: 'payment' }, status: 'sent', ...anyPhone('customer_phone') }, { projection: { _id: 1 } }),
    db.collection('outreach_suppressions').findOne({ org_id: org, failure_kind: 'contacted', ...anyPhone('customer_phone') }, { projection: { _id: 1 } }),
    db.collection('leads_events').findOne({ org_id: org, 'source.model': 'outreach-worker', deleted: { $ne: true }, ...anyPhone('customer.phone') }, { projection: { _id: 1 } }),
  ]);
  return Boolean(sent || ledger || event);
}

/**
 * Read-only: did a send to this number fail before (any format, any kind)?
 * One attempt per number, so a queued message for it is set aside at claim.
 */
export async function wasFailedBefore(db: Db, orgId: OrgId, phone: string): Promise<boolean> {
  const regexes = phoneKeyRegexes(keysOf(phone));
  if (regexes.length === 0) return false;
  const org = orgMatch(orgId);
  const anyPhone = (field: string) => ({ $or: regexes.map(r => ({ [field]: { $regex: r } })) });
  const [proposal, ledger] = await Promise.all([
    db.collection('outreach_proposals').findOne({ org_id: org, type: { $ne: 'payment' }, status: 'failed', ...anyPhone('customer_phone') }, { projection: { _id: 1 } }),
    db.collection('outreach_suppressions').findOne({ org_id: org, failure_kind: { $ne: 'contacted' }, ...anyPhone('customer_phone') }, { projection: { _id: 1 } }),
  ]);
  return Boolean(proposal || ledger);
}

/** Why a queued sales message may not go out any more, or null when it may. */
export async function triedBefore(db: Db, orgId: OrgId, phone: string): Promise<SkipReason | null> {
  if (isOwnerTestPhone(phone)) return null; // drafted only on purpose (see OWNER_TEST_PHONES)
  const [contacted, failed] = await Promise.all([wasContactedBefore(db, orgId, phone), wasFailedBefore(db, orgId, phone)]);
  if (contacted) return 'contacted before (one message per number)';
  if (failed) return 'send failed before (one attempt per number)';
  return null;
}

/**
 * Claims the next message the worker may send: a sales message for a number
 * sent to or failed before is set aside (skipped) and the next one is claimed.
 * Payment messages are not touched. At most `max` are set aside per claim.
 */
export async function claimNextSendable<P extends { customer_phone: string; type?: string }>(
  claim: () => Promise<P | null>,
  blockedReason: (p: P) => Promise<string | null>,
  setAside: (p: P, reason: string) => Promise<void>,
  max = 20
): Promise<P | null> {
  for (let i = 0; i <= max; i++) {
    const p = await claim();
    if (!p || (p.type ?? 'sales') !== 'sales') return p;
    const reason = await blockedReason(p);
    if (!reason) return p;
    await setAside(p, reason);
  }
  return null;
}

export function cutoffDateFor(staleDays: number, now: Date = new Date()): string {
  const d = new Date(now);
  d.setDate(d.getDate() - staleDays);
  return d.toISOString().slice(0, 10);
}
