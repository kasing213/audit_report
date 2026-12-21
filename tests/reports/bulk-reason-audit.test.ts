import test from 'node:test';
import assert from 'node:assert/strict';
import type { DailySummaryDocument, LeadEventDocument } from '../../src/database/models';
import { auditReport, linkEvents, savedSlot } from '../../src/reports/bulk-reason-audit';

const STATUS = 'មើលហើយគិតសិន';
const AT = new Date('2026-12-10T03:00:10Z');
const TS = AT.getTime() - 3000; // the confirm's timestamp, a few seconds before the summary

const RAW = [
  '💞Follow up', '#របាយការណ៍ថ្ងៃទី 10/12/26', '🚩Page name : Sun Tv(Biry)', '   1.សរុបMessege=5', '',
  '👉Tel1=012345678', `   ផ្សេងៗ = ${STATUS}`, '',
  '👉Tel2=098765432', '   a.ថ្លៃពេក=1', '',
  '👉Tel3=011223344', `   j.ផ្សេងៗ ${STATUS}`, '',
].join('\n');

function summary(extra: Partial<DailySummaryDocument> = {}): DailySummaryDocument {
  return {
    _id: 'sum1', date: '2026-12-10', follower: 'Biry', page: 'Page Sun Tv(Biry)', counters: { messege: 5 },
    raw_text: RAW, source: { model: 'bulk-telegram' }, created_at: AT, ...extra,
  };
}

function saved(slot: string, phone: string, reason: string | null, note: string | null = null, extra: Partial<LeadEventDocument> = {}): LeadEventDocument {
  return {
    _id: `ev-${slot}`, date: '2026-12-10', customer: { name: null, phone }, page: 'Page Sun Tv(Biry)', follower: 'Biry',
    status_text: null, reason_code: reason, note,
    source: { telegram_msg_id: `bulk-tg-${TS}-${slot}`, model: 'bulk-telegram' }, created_at: new Date(TS), ...extra,
  };
}

const asSaved = () => [
  saved('Tel1', '+85512345678', null),
  saved('Tel2', '+85598765432', 'A'),
  saved('Tel3', '+85511223344', null),
];

test('audit: reads the slot and timestamp from the saved message id', () => {
  assert.deepEqual(savedSlot(saved('Tel3', '0', null)), { ts: TS, slot: 'Tel3' });
});

test('audit: J the old reader missed is found, with the words to restore', () => {
  const { findings } = auditReport(summary(), asSaved());
  assert.deepEqual(findings.map(f => [f.slot, f.kind, f.proposed_reason, f.proposed_note, f.fixable]), [
    ['Tel1', 'missing_reason', 'J', STATUS, true],
    ['Tel3', 'missing_reason', 'J', STATUS, true],
  ]);
  assert.ok(findings.every(f => f.j_related && f.event_id));
});

test('audit: records already right give no finding', () => {
  const ok = [saved('Tel1', '+85512345678', 'J', STATUS), saved('Tel2', '+85598765432', 'A'), saved('Tel3', '+85511223344', 'J', STATUS)];
  assert.deepEqual(auditReport(summary(), ok).findings, []);
});

test('audit: J saved without its words is missing_words', () => {
  const events = [saved('Tel1', '+85512345678', 'J'), saved('Tel2', '+85598765432', 'A'), saved('Tel3', '+85511223344', 'J', STATUS)];
  const { findings } = auditReport(summary(), events);
  assert.deepEqual(findings.map(f => [f.slot, f.kind]), [['Tel1', 'missing_words']]);
});

test('audit: a reason other than J is wrong_reason', () => {
  const events = [saved('Tel1', '+85512345678', 'I', null), saved('Tel2', '+85598765432', 'A'), saved('Tel3', '+85511223344', 'J', STATUS)];
  const { findings } = auditReport(summary(), events);
  assert.deepEqual(findings.map(f => [f.slot, f.kind, f.saved_reason, f.proposed_reason]), [['Tel1', 'wrong_reason', 'I', 'J']]);
});

test('audit: a number with no saved record is a missed lead, never fixed automatically', () => {
  const events = asSaved().filter(e => !e.source.telegram_msg_id.endsWith('Tel2'));
  const miss = auditReport(summary(), events).findings.find(f => f.slot === 'Tel2')!;
  assert.equal(miss.kind, 'missed_lead');
  assert.equal(miss.fixable, false);
});

test('audit: a record edited by hand later, or deleted, is flagged but not fixable', () => {
  const events = asSaved();
  events[2].deleted = true;
  const { findings } = auditReport(summary(), events, new Set(['ev-Tel1']));
  assert.deepEqual(findings.map(f => [f.slot, f.fixable, f.why_not_fixable]), [
    ['Tel1', false, 'reason or note was edited by hand later'],
    ['Tel3', false, 'record was deleted'],
  ]);
});

test('audit: web-page reports are flagged, not fixed (rows can be edited before saving)', () => {
  const events = asSaved().map(e => ({ ...e, source: { ...e.source, model: 'bulk-paste', telegram_msg_id: e.source.telegram_msg_id.replace('bulk-tg-', 'bulk-') } }));
  const { findings } = auditReport(summary({ source: { model: 'bulk-paste' } }), events);
  assert.ok(findings.length === 2 && findings.every(f => !f.fixable));
});

test('audit link: by report hash when both have one', () => {
  const a = saved('Tel1', '1', null, null, { report_hash: 'h1' });
  const b = saved('Tel1', '1', null, null, { report_hash: 'h2' });
  assert.deepEqual(linkEvents(summary({ report_hash: 'h1' }), [a, b]), [a]);
});

test('audit link: without a hash, the latest confirm in the 5 minutes before the summary', () => {
  const mine = asSaved();
  const earlier = saved('Tel1', '1', null, null, { source: { telegram_msg_id: `bulk-tg-${TS - 120000}-Tel1`, model: 'bulk-telegram' } });
  const after = saved('Tel1', '1', null, null, { source: { telegram_msg_id: `bulk-tg-${TS + 60000}-Tel1`, model: 'bulk-telegram' } });
  const old = saved('Tel1', '1', null, null, { source: { telegram_msg_id: `bulk-tg-${TS - 600000}-Tel1`, model: 'bulk-telegram' } });
  const web = saved('Tel1', '1', null, null, { source: { telegram_msg_id: `bulk-${TS}-Tel1`, model: 'bulk-paste' } });
  assert.deepEqual(linkEvents(summary(), [...mine, earlier, after, old, web]), mine);
});

test('audit: a report whose records cannot be found is reported for a hand check', () => {
  const { findings } = auditReport(summary(), []);
  assert.deepEqual(findings.map(f => [f.kind, f.slot, f.fixable]), [
    ['report_no_leads', 'Tel1', false], ['report_no_leads', 'Tel2', false], ['report_no_leads', 'Tel3', false],
  ]);
});

// ── close-sell ──
import { auditCloseSell } from '../../src/reports/bulk-reason-audit';
import { parseCloseSellReport } from '../../src/parser/close-sell-parser';

const CS = [
  '💯Close sell', '#របាយការណ៍ថ្ងៃទី 14/12/26', '', '🚩page TestPage (Biry)', 'B/Close sell', '1.Date visited',
  '   4/លេខទូរស័ព្ទ = 012345678', '2.លទ្ឋផលការបិទលក់ខាងក្រោម', '   2/មិនទាន់កក់=1',
  '   ទីតាំងដូចខាងក្រោម', '   2/ឈ្មោះអ្នកបិទលក់=Biry', '   4/បញ្ហាភ្ញៀវដូចខាងក្រោម', '      a.ថ្លៃពេក=',
  `      I ផ្សេងៗ ${'សុំគិតសិន'}`, '4.ស្ថានភាពហិរញ្ញវត្ថុ=', '5.បរិយាយផ្សេងៗ=',
].join('\n');
const csLog = { _id: 'log1', timestamp: AT, original_message: CS };
function csSaved(extra: Partial<LeadEventDocument> = {}): LeadEventDocument {
  return {
    _id: 'cs1', date: '2026-12-14', customer: { name: null, phone: '+85512345678' }, page: 'page TestPage (Biry)', follower: 'Biry',
    status_text: null, reason_code: null, note: 'មិនទាន់កក់=1; អ្នកបិទលក់៖ Biry',
    source: { telegram_msg_id: 'closesell-tg-1', model: 'closesell-telegram' }, created_at: AT, ...extra,
  };
}

test('close-sell audit: the lost ផ្សេងៗ words and reason J are found and fixable', () => {
  const f = auditCloseSell(csLog, csSaved())!;
  assert.equal(f.kind, 'cs_missing_reason');
  assert.equal(f.proposed_reason, 'J');
  assert.equal(f.proposed_note, parseCloseSellReport(CS)!.packed_note);
  assert.match(f.proposed_note!, /ផ្សេងៗ=សុំគិតសិន/);
  assert.ok(f.fixable && f.j_related);
});

test('close-sell audit: a record already right gives nothing', () => {
  const p = parseCloseSellReport(CS)!;
  assert.equal(auditCloseSell(csLog, csSaved({ reason_code: 'J', note: p.packed_note })), null);
});

test('close-sell audit: another saved reason keeps it, only the words are added', () => {
  const withB = CS.replace('a.ថ្លៃពេក=', 'b.ទីតាំងមិនត្រូវ=1');
  const f = auditCloseSell({ ...csLog, original_message: withB }, csSaved({ reason_code: 'B', note: 'មិនទាន់កក់=1; អ្នកបិទលក់៖ Biry; ទីតាំងមិនត្រូវ=1' }))!;
  assert.deepEqual([f.kind, f.proposed_reason, f.fixable], ['cs_missing_words', 'B', true]);
});

test('close-sell audit: a note changed since saving is not fixed', () => {
  const f = auditCloseSell(csLog, csSaved({ note: 'typed by a manager' }))!;
  assert.equal(f.fixable, false);
  assert.equal(f.why_not_fixable, 'saved note differs from the message; check by hand');
});

test('close-sell audit: hand-edited or deleted records are not fixed', () => {
  assert.equal(auditCloseSell(csLog, csSaved(), new Set(['cs1']))!.fixable, false);
  assert.equal(auditCloseSell(csLog, csSaved({ deleted: true }))!.fixable, false);
});
