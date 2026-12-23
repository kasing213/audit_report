import { randomUUID } from 'crypto';
import { SalesCaseRepository } from '../database/repository';
import { CustomerCase } from '../database/models';
import { Logger } from '../utils/logger';
import { toInternationalPhone } from '../utils/phone-utils';
import { OutreachRepository, OutreachProposalDocument } from './outreach-repository';
import DatabaseConnection from '../database/connection';
import {
  capSalesList, cutoffDateFor, filterCandidates, isSalesListOnly, listSourceModels, loadCandidateBlocks,
  salesEntriesListOn, salesListDailyLimit,
} from './outreach-candidate-rules';
import { getTodayDate, getZonedDayRangeUtc } from '../utils/time';
import { getStaticOutreachMessage } from './static-template';
import { OrgId, DEFAULT_ORG, normalizeOrg } from './orgs';

const DEFAULT_STALE_DAYS = 45;
const DEFAULT_BATCH_LIMIT = 20;

export interface GenerateOptions {
  limit?: number;
  followerFilter?: string;
  phones?: string[];
  staleDays?: number;
  /** Skip the suppression filter (used by the explicit backup-retry path). */
  bypassSuppression?: boolean;
  /** Create proposals as 'approved' (workspace auto-approve is on) instead of 'pending'. */
  autoApprove?: boolean;
  /** Outreach workspace to draft for. Defaults to 'company'. */
  orgId?: OrgId;
}

export interface GenerateResult {
  generation_id: string;
  requested: number;
  created: number;
  skipped: number;
  errored: number;
  details: Array<{
    phone: string;
    outcome: 'created' | 'skipped' | 'errored' | 'duplicate';
    reason?: string;
  }>;
}

function daysSince(dateString: string | null | undefined): number | null {
  if (!dateString) return null;
  const parsed = new Date(dateString).getTime();
  if (Number.isNaN(parsed)) return null;
  return Math.floor((Date.now() - parsed) / (1000 * 60 * 60 * 24));
}

/** Held sales-entry drafts already made today (report timezone). */
async function heldToday(orgId: OrgId): Promise<number> {
  const tz = process.env.REPORT_TIMEZONE || 'Asia/Phnom_Penh';
  const range = getZonedDayRangeUtc(getTodayDate(tz), tz);
  // No day range (bad REPORT_TIMEZONE): prepare none rather than lose the cap.
  return range ? new OutreachRepository().countHeldSince(orgId, range.start) : Number.POSITIVE_INFINITY;
}

async function selectCandidates(
  salesRepo: SalesCaseRepository,
  opts: GenerateOptions,
  orgId: OrgId,
  details: GenerateResult['details']
): Promise<CustomerCase[]> {
  const staleDays = opts.staleDays ?? DEFAULT_STALE_DAYS;
  // Read-only: who was ever sent to, who is queued, who failed for good, and
  // who was active since the cutoff in any phone format (outreach-candidate-rules).
  const named = Boolean(opts.phones && opts.phones.length > 0);
  const blocks = await loadCandidateBlocks(DatabaseConnection.getInstance().getDb(), orgId, cutoffDateFor(staleDays), { explicit: named });
  const record = (skipped: Array<{ phone: string; reason: string }>) =>
    skipped.forEach(s => details.push({ phone: s.phone, outcome: 'skipped', reason: s.reason }));

  if (opts.phones && opts.phones.length > 0) {
    const wanted = new Set(opts.phones.map((p) => toInternationalPhone(p.trim())));
    const all = await salesRepo.getAllCustomers(undefined, orgId);
    const named = all.filter((c) => c.phone && wanted.has(toInternationalPhone(c.phone.trim())));
    // Which named numbers came from a QuickBook import: the rest are the
    // sales-entry list, held for approval when that list is on.
    if (salesEntriesListOn(orgId)) {
      const qb = new Set((await DatabaseConnection.getInstance().getDb().collection('leads_events')
        .distinct('customer.phone', { 'source.model': 'csv-import', 'customer.phone': { $in: named.map(c => c.phone!) } })) as string[]);
      for (const c of named) c.import_models = qb.has(c.phone!) ? ['csv-import'] : [];
    }
    // Named phones (manual generate, QuickBook import) still keep the
    // one-message-per-number rule and skip what is already queued.
    const { keep, skipped } = filterCandidates(named, blocks, { explicit: true });
    record(skipped);
    return keep;
  }

  // QuickBook-import numbers at the 45-day mark; sales entries join only when
  // OUTREACH_SALES_ENTRIES=on (company workspace).
  const candidates = await salesRepo.getStaleCustomers(
    staleDays, opts.followerFilter, orgId, { sourceModels: listSourceModels(orgId) });
  // Pool numbers that may not be messaged are dropped silently, as before:
  // listing every already-contacted number would flood each scan's result.
  // Backup-retry path (bypassSuppression): failures may be retried, but never
  // a number already sent to.
  const usable = opts.bypassSuppression ? { ...blocks, failed: new Set<string>() } : blocks;
  const allowed = filterCandidates(candidates, usable, { explicit: false }).keep;
  // Sales-entry list: at most salesListDailyLimit() prepared per day, all held
  // for a person's Approve (manual test week).
  const capped = salesEntriesListOn(orgId)
    ? capSalesList(allowed, salesListDailyLimit() - await heldToday(orgId))
    : allowed;
  return capped.slice(0, opts.limit ?? DEFAULT_BATCH_LIMIT);
}

// One generation per workspace at a time (single app instance): the scan, a
// top-up and a dashboard Generate must not both use the day's sales-entry budget.
const orgLocks = new Map<string, Promise<unknown>>();

export async function generateBatch(opts: GenerateOptions): Promise<GenerateResult> {
  const key = normalizeOrg(opts.orgId ?? DEFAULT_ORG);
  const previous = orgLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => generateBatchUnlocked(opts));
  orgLocks.set(key, run.catch(() => undefined));
  return run;
}

async function generateBatchUnlocked(opts: GenerateOptions): Promise<GenerateResult> {
  const salesRepo = new SalesCaseRepository();
  const outreachRepo = new OutreachRepository();
  const orgId = normalizeOrg(opts.orgId ?? DEFAULT_ORG);
  const generationId = randomUUID();
  const details: GenerateResult['details'] = [];
  const toInsert: OutreachProposalDocument[] = [];

  const candidates = await selectCandidates(salesRepo, opts, orgId, details);
  Logger.info(`outreach.generateBatch(${generationId}) org=${orgId}: ${candidates.length} candidates`);
  const staticMessage = await getStaticOutreachMessage(orgId);

  for (const customer of candidates) {
    if (!customer.phone) {
      details.push({ phone: '(none)', outcome: 'skipped', reason: 'no phone' });
      continue;
    }

    const intlPhone = toInternationalPhone(customer.phone.trim());

    if (await outreachRepo.hasRecentProposalForPhone(intlPhone, orgId)) {
      details.push({ phone: intlPhone, outcome: 'duplicate', reason: 'proposal within 14 days' });
      continue;
    }

    // AI generation disabled: send a fixed Khmer template, held for manual approval
    // (or auto-approved when this is an automated backup retry). Sales-entry
    // list drafts are always held for a person's Approve (manual test week).
    const now = new Date();
    const held = salesEntriesListOn(orgId) && isSalesListOnly(customer);
    const autoApprove = Boolean(opts.autoApprove) && !held;
    toInsert.push({
      org_id: orgId,
      generation_id: generationId,
      customer_phone: intlPhone,
      customer_name: customer.name,
      reason_code: customer.current_reason_code ?? null,
      days_since_contact: daysSince(customer.last_update_date),
      follower: customer.follower,
      message: staticMessage,
      reasoning: held
        ? 'sales-entry list, 45 days (test week: approve by hand)'
        : autoApprove
          ? 'static template (auto-approved by workspace setting)'
          : 'static template (AI generation disabled)',
      status: autoApprove ? 'approved' : 'pending',
      skipped_reason: null,
      failed_reason: null,
      custom_image_id: null,
      created_at: now,
      approved_at: autoApprove ? now : null,
      approved_by: autoApprove ? 'auto-approve' : null,
      sent_at: null,
      lease_expires_at: null,
      model: 'static',
      ...(held ? { hold_for_approval: true } : {}),
    });
    details.push({ phone: intlPhone, outcome: 'created' });
  }

  if (toInsert.length > 0) {
    await outreachRepo.insertMany(toInsert);
  }

  return {
    generation_id: generationId,
    requested: candidates.length,
    created: details.filter((d) => d.outcome === 'created').length,
    skipped: details.filter((d) => d.outcome === 'skipped' || d.outcome === 'duplicate').length,
    errored: details.filter((d) => d.outcome === 'errored').length,
    details,
  };
}
