import test from 'node:test';
import assert from 'node:assert/strict';
import { addMonthsUtc, dueForReviewFilter, reviewAfter, reviewFrom } from '../../src/outreach/outreach-suppression-repository';
import { loadCandidateBlocks, skipReason, wasContactedBefore } from '../../src/outreach/outreach-candidate-rules';

const d = (s: string) => new Date(s);
const iso = (x: Date | null) => x?.toISOString().slice(0, 10) ?? null;

test('review after: 6 calendar months from the send for sent numbers', () => {
  assert.equal(iso(reviewAfter({ failure_kind: 'contacted', contacted_at: d('2026-08-01T00:00:29Z'), last_failed_at: d('2026-12-01T00:00:00Z') })), '2027-02-01');
});

test('review after: from the last failure for failed numbers', () => {
  assert.equal(iso(reviewAfter({ failure_kind: 'privacy', contacted_at: null, last_failed_at: d('2026-07-13T03:21:45Z') })), '2027-01-13');
  assert.equal(iso(reviewFrom({ failure_kind: 'deferred', last_failed_at: d('2026-10-07T04:58:33Z') })), '2026-10-07');
});

test('review after: month ends stay in the month (like Mongo $dateAdd)', () => {
  assert.equal(iso(addMonthsUtc(d('2026-08-31T10:00:00Z'), 6)), '2027-02-28');
  assert.equal(iso(addMonthsUtc(d('2027-08-31T10:00:00Z'), 6)), '2028-02-29');
  assert.equal(iso(addMonthsUtc(d('2026-07-31T10:00:00Z'), 6)), '2027-01-31');
});

test('review after: no date when the row has none', () => {
  assert.equal(reviewAfter({ failure_kind: 'contacted', contacted_at: null, last_failed_at: d('2026-08-01T00:00:00Z') }), null);
});

test('due filter: sent rows count from the send, others from the last failure, 6 months', () => {
  const now = d('2027-01-20T00:00:00Z');
  assert.deepEqual(dueForReviewFilter(now), { $expr: { $lte: [{ $dateAdd: {
    startDate: { $cond: [{ $eq: ['$failure_kind', 'contacted'] }, '$contacted_at', '$last_failed_at'] }, unit: 'month', amount: 6 } }, now] } });
});

// A fake db holding one number sent to in 2020 and one that failed in 2020: years past review.
function fakeDb() {
  const rows: Record<string, any[]> = {
    outreach_proposals: [],
    leads_events: [],
    outreach_suppressions: [
      { customer_phone: '+85512000001', failure_kind: 'contacted', status: 'active', contacted_at: d('2020-01-01'), last_failed_at: d('2020-01-01') },
      { customer_phone: '+85512000002', failure_kind: 'privacy', status: 'active', last_failed_at: d('2020-01-01') },
    ],
  };
  return {
    collection: (name: string) => ({
      find: (q: any) => ({ project: () => ({ toArray: async () => (q.failure_kind === 'contacted' ? rows[name].filter(r => r.failure_kind === 'contacted') : rows[name]) }) }),
      findOne: async (q: any) => (name === 'outreach_suppressions' && q.failure_kind === 'contacted' ? rows[name][0] : null),
    }),
  } as any;
}

test('a number past its review date is still never messaged again (review is a label, not a gate)', async () => {
  const blocks = await loadCandidateBlocks(fakeDb(), 'company', '2026-11-13');
  assert.equal(skipReason({ phone: '012000001' }, blocks, { explicit: false }), 'contacted before (one message per number)');
  assert.equal(skipReason({ phone: '012000001' }, blocks, { explicit: true }), 'contacted before (one message per number)');
  assert.equal(skipReason({ phone: '012000002' }, blocks, { explicit: false }), 'send failed before (unreachable)');
  assert.equal(await wasContactedBefore(fakeDb(), 'company', '012000001'), true);
});
