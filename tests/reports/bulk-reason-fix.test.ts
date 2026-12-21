import test from 'node:test';
import assert from 'node:assert/strict';
import type { DailySummaryDocument } from '../../src/database/models';
import type { AuditFinding } from '../../src/reports/bulk-reason-audit';
import { planFixes, RESTORED_BY } from '../../src/reports/bulk-reason-fix';

const AT = new Date('2026-12-10T03:00:10Z');
const sum: DailySummaryDocument = {
  _id: 's1', date: '2026-12-09', follower: 'Biry', page: 'Page Sun Tv (Biry)', counters: {}, raw_text: 'x',
  employee_id: 'E7', report_hash: 'h1', source: { model: 'bulk-telegram' }, created_at: AT,
};
function f(kind: AuditFinding['kind'], extra: Partial<AuditFinding> = {}): AuditFinding {
  return {
    kind, j_related: false, fixable: kind === 'missing_reason', why_not_fixable: kind === 'missing_reason' ? null : 'needs a new record; not changed automatically',
    summary_id: 's1', source: 'bulk-telegram', report_date: '2026-12-09', entered_at: AT, follower: 'Biry', page: 'Page Sun Tv (Biry)',
    slot: 'Tel2', phone: '+85510558669', event_id: kind === 'missing_reason' ? 'e1' : null, saved_reason: null, saved_note: null,
    proposed_reason: 'I', proposed_note: null, customer_name: 'Dara', promise_date: null, draft_page: null, ...extra,
  };
}
const sums = new Map([['s1', sum]]);

test('fix plan: a missing reason becomes a guarded update', () => {
  const p = planFixes([f('missing_reason', { proposed_reason: 'J', proposed_note: 'មើលហើយគិតសិន' })], sums);
  assert.deepEqual(p.updates.map(u => [u.event_id, u.expect, u.set]), [['e1', { reason_code: null, note: null }, { reason_code: 'J', note: 'មើលហើយគិតសិន' }]]);
  assert.equal(p.inserts.length, 0);
});

test('fix plan: a missed number is restored as the bot would have saved it, on the entry day', () => {
  const now = new Date('2026-12-21T05:00:00Z');
  const p = planFixes([f('missed_lead')], sums, new Set(), now);
  const d = p.inserts[0].doc;
  assert.equal(d.source.telegram_msg_id, `bulk-tg-${AT.getTime()}-Tel2`);
  assert.equal(d.source.model, 'bulk-telegram');
  assert.deepEqual([d.date, d.follower, d.employee_id, d.report_hash, d.reason_code, d.customer.phone, d.customer.name], ['2026-12-09', 'Biry', 'E7', 'h1', 'I', '+85510558669', 'Dara']);
  assert.equal(d.created_at.getTime(), AT.getTime());
  assert.equal(d.restored_by, RESTORED_BY);
  assert.equal(d.restored_at, now);
});

test('fix plan: web-page reports, skipped reports, hand-edited records are left alone', () => {
  const p = planFixes([
    f('missed_lead', { source: 'bulk-paste' }),
    f('report_no_leads', { summary_id: 's1', slot: 'Tel1' }),
    f('missing_reason', { summary_id: 's2', fixable: false, why_not_fixable: 'reason or note was edited by hand later' }),
  ], sums, new Set(['s1']));
  assert.equal(p.updates.length + p.inserts.length, 0);
  assert.deepEqual(p.skipped.map(s => s.why), [
    'report skipped on request', 'report skipped on request', 'reason or note was edited by hand later',
  ]);
});

test('fix plan: one slot is never restored twice', () => {
  const p = planFixes([f('missed_lead'), f('missed_lead')], sums);
  assert.equal(p.inserts.length, 1);
});

test('fix plan: a number missed on a web-page report is not restored', () => {
  const p = planFixes([f('missed_lead', { source: 'bulk-paste' })], sums);
  assert.deepEqual([p.inserts.length, p.skipped[0].why], [0, 'entered on the web page, where rows can be edited before saving']);
});
