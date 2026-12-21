import type { DailySummaryDocument, LeadEventDocument } from '../database/models';
import type { AuditFinding } from './bulk-reason-audit';

/**
 * Turns audit findings into the writes that correct them. Pure: the script
 * (src/scripts/fix-bulk-reasons.ts) prints this plan and writes it only with
 * --apply.
 *
 * - A saved record with a missing or wrong reason, or J without its words:
 *   set reason_code and note to what the report says. The update only matches
 *   while the record still holds what the audit saw, so a later hand edit is
 *   never overwritten.
 * - A number in the report with no saved record: insert the record the bot
 *   would have saved, dated to when the report was entered, marked restored_by.
 * Web-page reports, deleted or hand-edited records, and skipped reports are
 * left alone.
 */

export const RESTORED_BY = 'bulk-audit-2026-12-21';

export interface PlannedUpdate {
  event_id: string;
  expect: { reason_code: string | null; note: string | null };
  set: { reason_code: string | null; note: string | null };
  finding: AuditFinding;
}

export interface PlannedInsert {
  doc: LeadEventDocument;
  finding: AuditFinding;
}

export interface FixPlan {
  updates: PlannedUpdate[];
  inserts: PlannedInsert[];
  skipped: Array<{ finding: AuditFinding; why: string }>;
}

export function planFixes(
  findings: AuditFinding[],
  summaries: Map<string, DailySummaryDocument>,
  skipSummaries: Set<string> = new Set(),
  now: Date = new Date()
): FixPlan {
  const plan: FixPlan = { updates: [], inserts: [], skipped: [] };
  const insertedIds = new Set<string>();
  for (const f of findings) {
    if (skipSummaries.has(f.summary_id)) { plan.skipped.push({ finding: f, why: 'report skipped on request' }); continue; }
    if (f.kind === 'missed_lead' || f.kind === 'report_no_leads') {
      const s = summaries.get(f.summary_id);
      const blocked = f.source !== 'bulk-telegram'
        ? 'entered on the web page, where rows can be edited before saving'
        : !s ? 'report not found' : !f.phone ? 'no number' : null;
      if (blocked) { plan.skipped.push({ finding: f, why: blocked }); continue; }
      const msgId = `bulk-tg-${new Date(s!.created_at).getTime()}-${f.slot}`;
      if (insertedIds.has(msgId)) { plan.skipped.push({ finding: f, why: 'same slot twice in one report' }); continue; }
      insertedIds.add(msgId);
      plan.inserts.push({
        finding: f,
        doc: {
          date: s!.date,
          customer: { name: f.customer_name, phone: f.phone! },
          page: f.draft_page || s!.page || null,
          destination: null,
          follower: s!.follower,
          status_text: null,
          reason_code: f.proposed_reason,
          note: f.proposed_note,
          promise_date: f.promise_date,
          promise_status: f.promise_date ? 'pending' : null,
          group_id: null,
          employee_id: s!.employee_id ?? null,
          entered_by: s!.entered_by,
          report_hash: s!.report_hash,
          source: { telegram_msg_id: msgId, model: 'bulk-telegram' },
          // The day it was entered, so daily/monthly reports count it there.
          created_at: new Date(s!.created_at),
          restored_by: RESTORED_BY,
          restored_at: now,
        } as LeadEventDocument,
      });
      continue;
    }
    if (!f.fixable || !f.event_id) { plan.skipped.push({ finding: f, why: f.why_not_fixable || 'not fixable' }); continue; }
    plan.updates.push({
      event_id: f.event_id,
      expect: { reason_code: f.saved_reason, note: f.saved_note },
      set: { reason_code: f.proposed_reason, note: f.proposed_note },
      finding: f,
    });
  }
  return plan;
}
