import test from 'node:test';
import assert from 'node:assert/strict';
import { addMonthsUtc, dueForReviewFilter, reviewAfter, reviewFrom } from '../../src/outreach/outreach-suppression-repository';
import { isOwnerTestPhone, loadCandidateBlocks, skipReason, triedBefore, wasContactedBefore, wasFailedBefore } from '../../src/outreach/outreach-candidate-rules';
import { phoneKeys } from '../../src/reports/dupe-flags';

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
  const from = { $cond: [{ $eq: ['$failure_kind', 'contacted'] }, '$contacted_at', '$last_failed_at'] };
  assert.deepEqual(dueForReviewFilter(now), { $expr: { $and: [
    { $ne: [{ $ifNull: [from, null] }, null] },
    { $lte: [{ $dateAdd: { startDate: from, unit: 'month', amount: 6 } }, now] },
  ] } });
});

// A fake db: one number sent to in 2020, failures of every kind in 2020 (years
// past review), a failed proposal with no ledger row, and a pending draft.
function fakeDb() {
  const rows: Record<string, any[]> = {
    outreach_proposals: [
      { customer_phone: '+85512000006', status: 'failed' },
      { customer_phone: '+85512000007', status: 'pending' },
    ],
    leads_events: [],
    outreach_suppressions: [
      { customer_phone: '+85512000001', failure_kind: 'contacted', status: 'active', contacted_at: d('2020-01-01'), last_failed_at: d('2020-01-01') },
      { customer_phone: '+85512000002', failure_kind: 'privacy', status: 'active', last_failed_at: d('2020-01-01') },
      { customer_phone: '+85512000003', failure_kind: 'transient', status: 'active', last_failed_at: d('2020-01-01') },
      { customer_phone: '+85512000004', failure_kind: 'deferred', status: 'resolved', last_failed_at: d('2020-01-01') },
    ],
  };
  // Just enough of the driver: the `failure_kind` and `status` filters the code uses, phones by key.
  const matches = (r: any, q: any) => {
    const fk = q.failure_kind;
    if (typeof fk === 'string' && r.failure_kind !== fk) return false;
    if (fk && fk.$ne && r.failure_kind === fk.$ne) return false;
    if (typeof q.status === 'string' && r.status !== q.status) return false;
    if (q.$or) return q.$or.some((o: any) => { const [f, v] = Object.entries(o)[0] as [string, any]; return new RegExp(v.$regex).test(r[f]); });
    return true;
  };
  return {
    collection: (name: string) => ({
      find: () => ({ project: () => ({ toArray: async () => rows[name] }) }),
      findOne: async (q: any) => rows[name].find(r => matches(r, q)) ?? null,
    }),
  } as any;
}

test('a number past its review date is still never messaged again (review is a label, not a gate)', async () => {
  const blocks = await loadCandidateBlocks(fakeDb(), 'company', '2026-11-13');
  assert.equal(skipReason({ phone: '012000001' }, blocks, { explicit: false }), 'contacted before (one message per number)');
  assert.equal(skipReason({ phone: '012000001' }, blocks, { explicit: true }), 'contacted before (one message per number)');
  assert.equal(skipReason({ phone: '012000002' }, blocks, { explicit: false }), 'send failed before (one attempt per number)');
  assert.equal(await wasContactedBefore(fakeDb(), 'company', '012000001'), true);
});

test('one attempt: every failure kind and status blocks, named phones too, and a failed proposal with no ledger row', async () => {
  for (const explicit of [false, true]) {
    const blocks = await loadCandidateBlocks(fakeDb(), 'company', '2026-11-13', { explicit });
    for (const phone of ['012000002', '012000003', '012000004', '012000006']) {
      assert.equal(skipReason({ phone }, blocks, { explicit }), 'send failed before (one attempt per number)', `${phone} explicit=${explicit}`);
    }
    assert.equal(skipReason({ phone: '012000007' }, blocks, { explicit }), 'already queued');
    assert.equal(skipReason({ phone: '012000009' }, blocks, { explicit }), null);
  }
});

test('claim guard: a queued message to a number that failed before is set aside; a fresh number goes', async () => {
  const db = fakeDb();
  assert.equal(await triedBefore(db, 'personal', '+85512000003'), 'send failed before (one attempt per number)');
  assert.equal(await triedBefore(db, 'personal', '012000006'), 'send failed before (one attempt per number)');
  assert.equal(await triedBefore(db, 'personal', '012000001'), 'contacted before (one message per number)');
  assert.equal(await triedBefore(db, 'personal', '012000009'), null);
  assert.equal(await wasFailedBefore(db, 'company', '012000001'), false);
});

test('owner test number: sent before, still allowed when named on purpose and at claim; the automatic scan and other numbers stay blocked', async () => {
  const owner = phoneKeys('+85570597666');
  const blocks = { contacted: new Set([...owner, ...phoneKeys('011228226')]), queued: new Set<string>(), failed: new Set<string>(), recent: new Set<string>(), booked: new Set<string>() };
  assert.equal(isOwnerTestPhone('070 597 666'), true);
  assert.equal(skipReason({ phone: '070597666' }, blocks, { explicit: true }), null);
  assert.equal(skipReason({ phone: '+85570597666' }, blocks, { explicit: false }), 'contacted before (one message per number)');
  assert.equal(skipReason({ phone: '011228226' }, blocks, { explicit: true }), 'contacted before (one message per number)');
  assert.equal(skipReason({ phone: '070597666' }, { ...blocks, queued: new Set(owner) }, { explicit: true }), 'already queued');
  assert.equal(await triedBefore(fakeDb(), 'company', '+85570597666'), null);
});
