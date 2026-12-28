/**
 * READ-ONLY count of who the 45-day follow-up would draft, with the
 * sales-entry list off (as it runs) and on (OUTREACH_SALES_ENTRIES=on).
 *
 *   railway run npx ts-node --transpile-only src/scripts/count-outreach-candidates.ts
 *
 * Own MongoDB client, find/aggregate only; prints counts, never numbers or
 * names. Same pipeline and filter as outreach-agent's selectCandidates.
 */
import { MongoClient } from 'mongodb';
import { buildStaleCustomersPipeline } from '../database/aggregations';
import type { CustomerCase } from '../database/models';
import { cutoffDateFor, filterCandidates, listSourceModels, loadCandidateBlocks, salesListDailyLimit } from '../outreach/outreach-candidate-rules';
import { DEFAULT_STATIC_MESSAGE } from '../outreach/static-template';
import { REVIEW_AFTER_MONTHS, dueForReviewFilter, reviewAfter } from '../outreach/outreach-suppression-repository';
import { orgMatch } from '../outreach/orgs';

async function main(): Promise<void> {
  const uri = process.env.DATABASE_URL;
  if (!uri) throw new Error('DATABASE_URL is not set (run through `railway run`)');
  const staleDays = Number(process.env.OUTREACH_STALE_DAYS) || 45;
  const client = new MongoClient(uri, { readPreference: 'secondaryPreferred', appName: 'count-outreach-candidates-readonly' });
  await client.connect();
  try {
    const db = client.db();
    const blocks = await loadCandidateBlocks(db, 'company', cutoffDateFor(staleDays));
    console.log(`Never message again (sent before): ${blocks.contacted.size} numbers; failed before: ${blocks.failed.size}; queued now: ${blocks.queued.size}`);
    // Review after (6 months): a label for the person deciding, never a gate.
    const ledger = db.collection('outreach_suppressions');
    for (const [label, kind] of [['sent', { failure_kind: 'contacted' }], ['failed', { failure_kind: { $ne: 'contacted' }, status: { $ne: 'resolved' } }]] as const) {
      const match = { org_id: orgMatch('company'), ...kind };
      const [rows, due, next] = await Promise.all([
        ledger.countDocuments(match),
        ledger.countDocuments({ ...match, ...dueForReviewFilter() }),
        ledger.find(match).project({ failure_kind: 1, contacted_at: 1, last_failed_at: 1 }).toArray(),
      ]);
      const dates = next.map(d => reviewAfter(d as any)).filter((d): d is Date => !!d && d > new Date()).sort((a, b) => +a - +b);
      console.log(`Review after ${REVIEW_AFTER_MONTHS} months, ${label}: ${rows} in the list, ${due} due now, next comes due ${dates[0]?.toISOString().slice(0, 10) ?? 'none'}`);
    }
    for (const [label, env] of [['list OFF (as it runs)', {}], ['list ON (OUTREACH_SALES_ENTRIES=on)', { OUTREACH_SALES_ENTRIES: 'on' }]] as const) {
      const pool = await db.collection('leads_events')
        .aggregate<CustomerCase>(buildStaleCustomersPipeline(staleDays, undefined, 'company', listSourceModels('company', env as NodeJS.ProcessEnv)))
        .toArray();
      const { keep, skipped } = filterCandidates(pool, blocks, { explicit: false });
      const why: Record<string, number> = {};
      for (const s of skipped) why[s.reason] = (why[s.reason] ?? 0) + 1;
      const fromSales = keep.filter(c => !(c.import_models || []).includes('csv-import'));
      const closeSell = fromSales.filter(c => (c.import_models || []).some(m => m.startsWith('closesell-telegram')));
      console.log(`${label}: would message ${keep.length} (QuickBook ${keep.length - fromSales.length}, sales entries ${fromSales.length}, of which close-sell ${closeSell.length}); left out: ${JSON.stringify(why)}`);
    }
    console.log(`This is the whole backlog. With the list on, at most ${salesListDailyLimit()} sales-entry numbers are prepared per day, each waiting in the CRM's Pending tab for Approve.`);
    // The company workspace's text (DB → env → built-in default), read without the app's connection.
    const saved = await db.collection('outreach_settings').findOne({ _id: 'default:company' as any });
    const text = (saved?.static_message as string | undefined)?.trim() || process.env.OUTREACH_STATIC_MESSAGE?.trim() || DEFAULT_STATIC_MESSAGE;
    console.log(`Message they would get:\n${text}`);
  } finally {
    await client.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
