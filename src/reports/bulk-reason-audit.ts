import type { DailySummaryDocument, LeadEventDocument } from '../database/models';
import { parseBulkReport, LeadEventDraft } from '../parser/bulk-report-parser';
import { phoneKeys } from './dupe-flags';

/**
 * Read-only audit of saved bulk reports: re-read each report's raw text with
 * today's parser and compare every Tel slot with the lead record saved for it.
 * Only reports saved with counters kept their raw text (daily_summaries), so
 * only those can be checked.
 */

export type FindingKind =
  | 'missed_lead'       // a Tel number in the report with no saved record
  | 'missing_reason'    // saved with no reason; the report marks one
  | 'wrong_reason'      // saved with a different reason than the report marks
  | 'missing_words'     // right reason, but the ផ្សេងៗ words were not saved
  | 'report_no_leads';  // the report has Tel numbers but no record of it was found

export interface AuditFinding {
  kind: FindingKind;
  j_related: boolean;     // the report or the saved record says J (ផ្សេងៗ)
  fixable: boolean;       // safe to correct automatically (not edited by hand, not deleted)
  why_not_fixable: string | null;
  summary_id: string;
  source: string;         // bulk-telegram (bot) or bulk-paste (web page)
  report_date: string;
  entered_at: Date;
  follower: string | null;
  page: string | null;
  slot: string;
  phone: string | null;
  event_id: string | null;
  saved_reason: string | null;
  saved_note: string | null;
  proposed_reason: string | null;
  proposed_note: string | null;
  // From the report, for restoring a record that was never saved.
  customer_name: string | null;
  promise_date: string | null;
  draft_page: string | null;
}

const LINK_WINDOW_MS = 5 * 60 * 1000;

/** `bulk-tg-1734567890123-Tel3` / `bulk-1734567890123-Tel3` → { ts, slot }. */
export function savedSlot(e: LeadEventDocument): { ts: number; slot: string } | null {
  const m = /^bulk(?:-tg)?-(\d{12,14})-(.+)$/.exec(e.source?.telegram_msg_id || '');
  return m ? { ts: Number(m[1]), slot: m[2] } : null;
}

/**
 * The records saved by the same confirm as `summary`: the same report hash
 * when both carry one; else the same source, saved in the 5 minutes before the
 * summary (events are written first, then the summary), from one confirm.
 */
export function linkEvents(summary: DailySummaryDocument, candidates: LeadEventDocument[]): LeadEventDocument[] {
  if (summary.report_hash) {
    const byHash = candidates.filter(e => e.report_hash === summary.report_hash);
    if (byHash.length) return byHash;
  }
  const at = new Date(summary.created_at).getTime();
  const near = candidates.filter(e => {
    const s = savedSlot(e);
    return e.source?.model === summary.source?.model && s && s.ts <= at + 1000 && at - s.ts <= LINK_WINDOW_MS;
  });
  if (!near.length) return [];
  // One confirm = one timestamp: take the latest confirm before the summary.
  const ts = Math.max(...near.map(e => savedSlot(e)!.ts));
  return near.filter(e => savedSlot(e)!.ts === ts);
}

function idOf(e: LeadEventDocument): string {
  return String((e as any)._id ?? '');
}

function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = new Set(phoneKeys(a));
  return phoneKeys(b).some(k => ka.has(k));
}

function noteHasWords(saved: string | null | undefined, draft: LeadEventDraft): boolean {
  // The J words are the note part that is not "Province: ..", "Also: .." or dating info.
  const words = (draft.note || '').split('; ')
    .filter(p => !/^(Province|Also|Appointment time|First-contact):/.test(p));
  return words.every(w => (saved || '').includes(w));
}

export function auditReport(
  summary: DailySummaryDocument,
  linked: LeadEventDocument[],
  handEdited: Set<string> = new Set()
): { findings: AuditFinding[]; drafts: number; unread: string[] } {
  const parsed = parseBulkReport(summary.raw_text || '');
  const drafts = parsed.drafts.filter(d => d.customer_phone && !d.slot.startsWith('dating-'));
  const unread = parsed.warnings.filter(w => (w.includes('line not read:') && !w.includes('number ignored')) || w.includes('(reasons):'));
  const base = {
    summary_id: String((summary as any)._id ?? ''),
    source: summary.source?.model || '',
    report_date: summary.date,
    entered_at: new Date(summary.created_at),
    follower: summary.follower,
    page: summary.page,
  };
  const findings: AuditFinding[] = [];

  const fromDraft = (d: LeadEventDraft) => ({
    slot: d.slot, phone: d.customer_phone, proposed_reason: d.reason_code, proposed_note: d.note,
    customer_name: d.customer_name, promise_date: d.promise_date, draft_page: d.page,
  });

  if (drafts.length && !linked.length) {
    for (const d of drafts) {
      findings.push({
        ...base, ...fromDraft(d), kind: 'report_no_leads', j_related: d.reason_code === 'J',
        fixable: false, why_not_fixable: 'needs a new record; not changed automatically',
        event_id: null, saved_reason: null, saved_note: null,
      });
    }
    return { findings, drafts: drafts.length, unread };
  }

  const used = new Set<LeadEventDocument>();
  for (const d of drafts) {
    const bySlot = linked.find(e => !used.has(e) && savedSlot(e)?.slot === d.slot && samePhone(e.customer?.phone, d.customer_phone));
    const event = bySlot ?? linked.find(e => !used.has(e) && samePhone(e.customer?.phone, d.customer_phone));
    if (event) used.add(event);
    const row = {
      ...base, ...fromDraft(d),
      event_id: event ? idOf(event) : null,
      saved_reason: event?.reason_code ?? null, saved_note: event?.note ?? null,
    };
    const jRelated = d.reason_code === 'J' || event?.reason_code === 'J';

    let kind: FindingKind | null = null;
    if (!event) kind = 'missed_lead';
    else if (d.reason_code && !event.reason_code) kind = 'missing_reason';
    else if (d.reason_code && event.reason_code !== d.reason_code) kind = 'wrong_reason';
    else if (d.reason_code === 'J' && event.reason_code === 'J' && !noteHasWords(event.note, d)) kind = 'missing_words';
    if (!kind) continue;

    let why: string | null = null;
    if (event?.deleted) why = 'record was deleted';
    else if (event && handEdited.has(idOf(event))) why = 'reason or note was edited by hand later';
    else if (base.source === 'bulk-paste') why = 'entered on the web page, where rows can be edited before saving';
    else if (kind === 'missed_lead') why = 'needs a new record; not changed automatically';
    findings.push({ ...row, kind, j_related: jRelated, fixable: why === null, why_not_fixable: why });
  }
  return { findings, drafts: drafts.length, unread };
}
