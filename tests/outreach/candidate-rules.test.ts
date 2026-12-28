import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CandidateBlocks, claimNextSendable, cutoffDateFor, filterCandidates, listSourceModels, salesEntriesListOn, skipReason,
} from '../../src/outreach/outreach-candidate-rules';
import { buildStaleCustomersPipeline } from '../../src/database/aggregations';
import { phoneKeys } from '../../src/reports/dupe-flags';

const keys = (...phones: string[]) => new Set(phones.flatMap(p => phoneKeys(p)));
const none = (): CandidateBlocks => ({ contacted: new Set(), queued: new Set(), failed: new Set(), recent: new Set(), booked: new Set() });
const qb = (phone: string) => ({ phone, import_models: ['csv-import'] });
const sales = (phone: string, extra: object = {}) => ({ phone, import_models: ['bulk-telegram'], ...extra });

// ── the switch ──

test('new list: off unless OUTREACH_SALES_ENTRIES=on, and never for the personal workspace', () => {
  assert.equal(salesEntriesListOn('company', {}), false);
  assert.equal(salesEntriesListOn('company', { OUTREACH_SALES_ENTRIES: 'off' }), false);
  assert.equal(salesEntriesListOn('company', { OUTREACH_SALES_ENTRIES: 'on' }), true);
  assert.equal(salesEntriesListOn('personal', { OUTREACH_SALES_ENTRIES: 'on' }), false);
  assert.equal(salesEntriesListOn('payment_tracker' as any, { OUTREACH_SALES_ENTRIES: 'on' }), false);
});

test('new list off: the selection filter is exactly the old QuickBook-only one', () => {
  assert.deepEqual(listSourceModels('company', {}), ['csv-import']);
  const off = buildStaleCustomersPipeline(45, undefined, 'company', listSourceModels('company', {}));
  const old = buildStaleCustomersPipeline(45, undefined, 'company', true);
  assert.deepEqual(JSON.parse(JSON.stringify(off)).filter((s: any) => s.$match?.import_models),
    [{ $match: { import_models: { $in: ['csv-import'] } } }]);
  assert.deepEqual(JSON.stringify(off).replace(/"\$date":"[^"]+"/g, ''), JSON.stringify(old).replace(/"\$date":"[^"]+"/g, ''));
});

test('new list on: sales entries (bulk reports and close-sells) join the QuickBook numbers', () => {
  assert.deepEqual(listSourceModels('company', { OUTREACH_SALES_ENTRIES: 'on' }),
    ['csv-import', 'bulk-telegram', 'bulk-paste', 'closesell-telegram', 'closesell-telegram:potential']);
});

test('the CRM stale view still covers every customer (no source filter)', () => {
  const crm = buildStaleCustomersPipeline(45, undefined, 'company', false);
  assert.ok(!crm.some((s: any) => s.$match?.import_models));
});

// ── one message per number ──

test('once only: a number sent to before is never drafted again, whatever its format', () => {
  const blocks = { ...none(), contacted: keys('+85512345678') };
  for (const phone of ['012345678', '+85512345678', '85512345678', '012 345 678']) {
    assert.equal(skipReason(qb(phone), blocks, { explicit: false }), 'contacted before (one message per number)', phone);
    assert.equal(skipReason(qb(phone), blocks, { explicit: true }), 'contacted before (one message per number)', phone);
  }
});

test('once only: a number already queued is not queued twice, on any path', () => {
  const blocks = { ...none(), queued: keys('0987654321') };
  assert.equal(skipReason(qb('+855987654321'), blocks, { explicit: false }), 'already queued');
  assert.equal(skipReason(qb('+855987654321'), blocks, { explicit: true }), 'already queued');
});

test('one batch never holds the same number twice, even written two ways', () => {
  const r = filterCandidates([qb('012345678'), qb('+85512345678'), qb('015555555')], none(), { explicit: false });
  assert.deepEqual(r.keep.map(c => c.phone), ['012345678', '015555555']);
  assert.deepEqual(r.skipped, [{ phone: '+85512345678', reason: 'same number twice in this batch' }]);
});

test('one attempt: a number that failed before is skipped on every path, named phones too; recent activity only limits the pool', () => {
  const blocks = { ...none(), failed: keys('011111111'), recent: keys('+85522222222') };
  assert.equal(skipReason(qb('011111111'), blocks, { explicit: false }), 'send failed before (one attempt per number)');
  assert.equal(skipReason(qb('+85511111111'), blocks, { explicit: true }), 'send failed before (one attempt per number)');
  assert.equal(skipReason(qb('022222222'), blocks, { explicit: false }), 'active in the last 45 days');
  assert.equal(skipReason(qb('022222222'), blocks, { explicit: true }), null);
});

test('sales-entry list leaves out booked customers (booking in any phone format) and two-number fields; QuickBook numbers are judged as before', () => {
  const booked = { ...none(), booked: keys('+85512345678/098765432') };
  assert.equal(skipReason(sales('012345678'), booked, { explicit: false }), 'booked already');
  assert.equal(skipReason(sales('+85598765432'), booked, { explicit: false }), 'booked already');
  assert.equal(skipReason(sales('012345678/098765432'), none(), { explicit: false }), 'two numbers in one field');
  assert.equal(skipReason(sales('012345678'), none(), { explicit: false }), null);
  assert.equal(skipReason(qb('012345678'), booked, { explicit: false }), null);
});

// ── last check when the worker claims a message ──

test('claim: a queued sales message for a number sent to or failed before is set aside with its reason, the next one is claimed', async () => {
  const queue = [{ customer_phone: '+85511111111' }, { customer_phone: '+85533333333' }, { customer_phone: '+85522222222' }];
  const setAside: string[] = [];
  const got = await claimNextSendable(
    async () => queue.shift() ?? null,
    async p => (p.customer_phone === '+85511111111' ? 'contacted before (one message per number)'
      : p.customer_phone === '+85533333333' ? 'send failed before (one attempt per number)' : null),
    async (p, reason) => { setAside.push(`${p.customer_phone} ${reason}`); },
  );
  assert.equal(got?.customer_phone, '+85522222222');
  assert.deepEqual(setAside, ['+85511111111 contacted before (one message per number)', '+85533333333 send failed before (one attempt per number)']);
});

test('claim: payment messages are never set aside; an empty queue gives nothing', async () => {
  const pay = { customer_phone: '+85511111111', type: 'payment' };
  assert.equal(await claimNextSendable(async () => pay, async () => 'x', async () => { throw new Error('no'); }), pay);
  assert.equal(await claimNextSendable(async () => null, async () => 'x', async () => {}), null);
});

test('claim: stops after setting aside a bounded number in one claim', async () => {
  let claimed = 0;
  const got = await claimNextSendable(async () => ({ customer_phone: `+8551000000${claimed++}` }), async () => 'x', async () => {}, 3);
  assert.equal(got, null);
  assert.equal(claimed, 4);
});

test('no phone is never drafted', () => {
  assert.equal(skipReason({ phone: null }, none(), { explicit: false }), 'no phone');
  assert.equal(skipReason({ phone: '  ' }, none(), { explicit: true }), 'no phone');
});

test('the batch limit counts only numbers that may be messaged', () => {
  const blocks = { ...none(), contacted: keys('011111111', '012222222') };
  const r = filterCandidates([qb('011111111'), qb('012222222'), qb('013333333'), qb('014444444'), qb('015555555')], blocks, { explicit: false, limit: 2 });
  assert.deepEqual(r.keep.map(c => c.phone), ['013333333', '014444444']);
});

test('cutoff date is 45 days back as YYYY-MM-DD', () => {
  assert.equal(cutoffDateFor(45, new Date('2026-12-23T08:00:00Z')), '2026-11-08');
});

// ── manual test week (Bud, 23 Dec): sales-entry drafts held, capped per day ──
import { capSalesList, isSalesListOnly, salesListDailyLimit } from '../../src/outreach/outreach-candidate-rules';

test('manual week: only numbers with no QuickBook import count as the sales-entry list', () => {
  assert.equal(isSalesListOnly(sales('012345678')), true);
  assert.equal(isSalesListOnly({ phone: '012345678', import_models: ['bulk-telegram', 'csv-import'] }), false);
  assert.equal(isSalesListOnly(qb('012345678')), false);
});

test('manual week: at most the day\'s remaining sales-entry drafts; QuickBook numbers are not capped', () => {
  const list = [sales('011111111'), qb('012222222'), sales('013333333'), sales('014444444'), qb('015555555')];
  assert.deepEqual(capSalesList(list, 2).map(c => c.phone), ['011111111', '012222222', '013333333', '015555555']);
  assert.deepEqual(capSalesList(list, 0).map(c => c.phone), ['012222222', '015555555']);
  assert.deepEqual(capSalesList(list, -3).map(c => c.phone), ['012222222', '015555555']);
});

test('manual week: 15 a day unless OUTREACH_SALES_ENTRIES_DAILY says otherwise', () => {
  assert.equal(salesListDailyLimit({}), 15);
  assert.equal(salesListDailyLimit({ OUTREACH_SALES_ENTRIES_DAILY: '5' }), 5);
  assert.equal(salesListDailyLimit({ OUTREACH_SALES_ENTRIES_DAILY: '0' }), 0);
  assert.equal(salesListDailyLimit({ OUTREACH_SALES_ENTRIES_DAILY: 'lots' }), 15);
});

test('named phones: the QuickBook lookup stays in this workspace and skips deleted records', () => {
  const { quickBookImportFilter } = require('../../src/outreach/outreach-candidate-rules');
  assert.deepEqual(quickBookImportFilter('company', ['+85512345678']), {
    org_id: { $in: [null, 'company'] }, deleted: { $ne: true },
    'source.model': { $in: ['csv-import'] }, 'customer.phone': { $in: ['+85512345678'] },
  });
  assert.equal(quickBookImportFilter('personal', []).org_id, 'personal');
});
