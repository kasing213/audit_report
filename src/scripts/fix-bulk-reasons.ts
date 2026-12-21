/**
 * Corrects bulk records the old parser got wrong (see bulk-reason-fix.ts).
 *
 *   railway run npx ts-node src/scripts/fix-bulk-reasons.ts <output-dir> [--skip <summaryId,...>] [--apply]
 *
 * Without --apply it is a DRY RUN: it re-runs the audit on live data, writes
 * plan.json / plan.xlsx to <output-dir> and changes nothing. With --apply it
 * makes exactly those writes, each guarded (an update only matches the record
 * as the audit saw it; an insert is skipped if its id already exists), and
 * logs each one in change_logs with actor RESTORED_BY.
 */
import { MongoClient, ObjectId } from 'mongodb';
import * as ExcelJS from 'exceljs';
import * as fs from 'fs';
import * as path from 'path';
import type { DailySummaryDocument, LeadEventDocument } from '../database/models';
import { auditReport, auditCloseSell, linkEvents, AuditFinding } from '../reports/bulk-reason-audit';
import { planFixes, RESTORED_BY } from '../reports/bulk-reason-fix';

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? '' : null;
}

async function main(): Promise<void> {
  const outDir = process.argv[2];
  if (!outDir || outDir.startsWith('--')) throw new Error('usage: fix-bulk-reasons.ts <output-dir> [--skip ids] [--apply]');
  const apply = process.argv.includes('--apply');
  const skip = new Set((arg('--skip') || '').split(',').map(s => s.trim()).filter(Boolean));
  const uri = process.env.DATABASE_URL;
  if (!uri) throw new Error('DATABASE_URL is not set (run through `railway run`)');
  fs.mkdirSync(outDir, { recursive: true });

  const client = new MongoClient(uri, { appName: apply ? 'fix-bulk-reasons-APPLY' : 'fix-bulk-reasons-dryrun' });
  await client.connect();
  try {
    const db = client.db();
    const events = db.collection<LeadEventDocument>('leads_events');
    const summaries = await db.collection<DailySummaryDocument>('daily_summaries')
      .find({ raw_text: { $type: 'string', $ne: '' }, 'source.model': { $in: ['bulk-telegram', 'bulk-paste'] } })
      .sort({ created_at: 1 }).toArray();
    const bulk = await events.find({ 'source.model': { $in: ['bulk-telegram', 'bulk-paste'] } }).toArray();
    const edits = await db.collection('change_logs')
      .find({ action: 'update', 'changes.field': { $in: ['reason_code', 'note'] } }, { projection: { event_id: 1 } }).toArray();
    const handEdited = new Set(edits.map(e => String(e.event_id)));
    for (const e of bulk) (e as any)._id = String(e._id);
    for (const s of summaries) (s as any)._id = String(s._id);

    const findings: AuditFinding[] = [];
    for (const s of summaries) findings.push(...auditReport(s, linkEvents(s, bulk), handEdited).findings);
    const csLogs = await db.collection('audit_logs')
      .find({ action: 'closesell-telegram', 'parsed_result.event_id': { $exists: true } }).toArray();
    const csEvents = new Map((await events.find({ 'source.model': { $regex: '^closesell-telegram' } }).toArray())
      .map(e => [String(e._id), { ...e, _id: String(e._id) } as LeadEventDocument]));
    for (const l of csLogs) {
      const f = auditCloseSell(l as any, csEvents.get(String(l.parsed_result.event_id)) ?? null, handEdited);
      if (f) findings.push(f);
    }
    const plan = planFixes(findings, new Map(summaries.map(s => [String(s._id), s])), skip);

    console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${plan.updates.length} record(s) to correct, ${plan.inserts.length} missed record(s) to restore, ${plan.skipped.length} left alone`);
    const why = new Map<string, number>();
    for (const s of plan.skipped) why.set(s.why, (why.get(s.why) ?? 0) + 1);
    for (const [w, n] of why) console.log(`  left alone: ${n} — ${w}`);

    // ── plan files ──
    fs.writeFileSync(path.join(outDir, 'plan.json'), JSON.stringify(plan, null, 1));
    const wb = new ExcelJS.Workbook();
    const cols = ['Action', 'Report date', 'Entered', 'Salesperson', 'Slot', 'Phone', 'Customer', 'Reason now', 'Note now', 'Reason after', 'Note after', 'Record id', 'Report id'];
    const ws = wb.addWorksheet('Plan');
    ws.addRow(cols).font = { bold: true };
    const row = (action: string, f: AuditFinding, before: [unknown, unknown], after: [unknown, unknown], id: string | null) =>
      ws.addRow([action, f.report_date, f.entered_at, f.follower, f.slot, f.phone, f.customer_name, before[0] ?? '', before[1] ?? '', after[0] ?? '', after[1] ?? '', id ?? '', f.summary_id]);
    for (const u of plan.updates) row('Correct', u.finding, [u.expect.reason_code, u.expect.note], [u.set.reason_code, u.set.note], u.event_id);
    for (const i of plan.inserts) row('Restore', i.finding, ['(no record)', ''], [i.doc.reason_code, i.doc.note], null);
    for (const s of plan.skipped) row(`Leave: ${s.why}`, s.finding, [s.finding.saved_reason, s.finding.saved_note], ['', ''], s.finding.event_id);
    ws.columns.forEach((c, i) => { c.width = [30, 11, 20, 14, 7, 15, 18, 8, 24, 8, 24, 26, 26][i]; });
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    await wb.xlsx.writeFile(path.join(outDir, 'plan.xlsx'));
    console.log(`Plan written to ${outDir}`);

    if (!apply) { console.log('Nothing was changed. Re-run with --apply to make these writes.'); return; }

    // ── writes (only with --apply) ──
    const logs = db.collection('change_logs');
    let updated = 0, inserted = 0, unchanged = 0, exists = 0;
    for (const u of plan.updates) {
      const res = await events.updateOne(
        { _id: new ObjectId(u.event_id) as any, reason_code: u.expect.reason_code, note: u.expect.note, deleted: { $ne: true } },
        { $set: { reason_code: u.set.reason_code, note: u.set.note, restored_by: RESTORED_BY, restored_at: new Date() } }
      );
      if (!res.modifiedCount) { unchanged++; continue; }
      updated++;
      await logs.insertOne({
        timestamp: new Date(), action: 'update', event_id: u.event_id, actor: RESTORED_BY,
        event_summary: { customer_name: u.finding.customer_name, customer_phone: u.finding.phone, date: u.finding.report_date, follower: u.finding.follower },
        changes: [
          { field: 'reason_code', old_value: u.expect.reason_code, new_value: u.set.reason_code },
          { field: 'note', old_value: u.expect.note, new_value: u.set.note },
        ],
      });
    }
    for (const i of plan.inserts) {
      if (await events.findOne({ 'source.telegram_msg_id': i.doc.source.telegram_msg_id })) { exists++; continue; }
      const res = await events.insertOne(i.doc as any);
      inserted++;
      await logs.insertOne({
        timestamp: new Date(), action: 'create', event_id: String(res.insertedId), actor: RESTORED_BY,
        event_summary: { customer_name: i.doc.customer.name, customer_phone: i.doc.customer.phone, date: i.doc.date, follower: i.doc.follower },
      });
    }
    console.log(`APPLIED: corrected ${updated}, restored ${inserted}; skipped ${unchanged} changed since the audit, ${exists} already restored`);
  } finally {
    await client.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
