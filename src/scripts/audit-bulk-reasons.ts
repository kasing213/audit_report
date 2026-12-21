/**
 * READ-ONLY audit of saved bulk reports against today's parser.
 *
 *   railway run npx ts-node src/scripts/audit-bulk-reasons.ts <output-dir>
 *
 * Opens its own MongoDB client and only runs find() — it never writes, and it
 * does not use the app's connection (which creates indexes). Writes
 * findings.xlsx and findings.json to <output-dir>; they hold customer phone
 * numbers, so keep them out of the repo.
 */
import { MongoClient } from 'mongodb';
import * as ExcelJS from 'exceljs';
import * as fs from 'fs';
import * as path from 'path';
import type { DailySummaryDocument, LeadEventDocument } from '../database/models';
import { auditReport, auditCloseSell, linkEvents, AuditFinding, FindingKind } from '../reports/bulk-reason-audit';
import { cleanFollower } from '../reports/follower-daily';

const KIND_LABEL: Record<FindingKind, string> = {
  missing_reason: 'Saved with no reason',
  wrong_reason: 'Saved with a different reason',
  missing_words: 'J saved without its words',
  missed_lead: 'Number in the report, no record saved',
  report_no_leads: 'Report with numbers, no records found',
  cs_missing_reason: 'Close-sell saved with no reason',
  cs_missing_words: 'Close-sell problem words not saved',
};

async function main(): Promise<void> {
  const outDir = process.argv[2];
  if (!outDir) throw new Error('usage: audit-bulk-reasons.ts <output-dir>');
  const uri = process.env.DATABASE_URL;
  if (!uri) throw new Error('DATABASE_URL is not set (run through `railway run`)');
  fs.mkdirSync(outDir, { recursive: true });

  const client = new MongoClient(uri, { readPreference: 'secondaryPreferred', appName: 'audit-bulk-reasons-readonly' });
  await client.connect();
  try {
    const db = client.db();
    const summaries = await db.collection<DailySummaryDocument>('daily_summaries')
      .find({ raw_text: { $type: 'string', $ne: '' } }).sort({ created_at: 1 }).toArray();
    const events = await db.collection<LeadEventDocument>('leads_events')
      .find({ 'source.model': { $in: ['bulk-telegram', 'bulk-paste'] } },
        { projection: { _id: 1, date: 1, customer: 1, follower: 1, page: 1, reason_code: 1, note: 1, source: 1, created_at: 1, report_hash: 1, deleted: 1 } })
      .toArray();
    const edits = await db.collection('change_logs')
      .find({ action: 'update', 'changes.field': { $in: ['reason_code', 'note'] } }, { projection: { event_id: 1 } })
      .toArray();
    const allBulk = await db.collection('leads_events').countDocuments({ 'source.model': { $in: ['bulk-telegram', 'bulk-paste'] }, deleted: { $ne: true } });
    const firstSummary = summaries[0]?.created_at;
    const bulkBeforeFirst = firstSummary
      ? await db.collection('leads_events').countDocuments({ 'source.model': { $in: ['bulk-telegram', 'bulk-paste'] }, deleted: { $ne: true }, created_at: { $lt: firstSummary } })
      : allBulk;
    const handEdited = new Set(edits.map(e => String(e.event_id)));
    for (const e of events) (e as any)._id = String(e._id);
    for (const s of summaries) (s as any)._id = String(s._id);

    const findings: AuditFinding[] = [];
    const linkedIds = new Set<string>();
    let reports = 0, drafts = 0, unreadReports = 0;
    for (const s of summaries) {
      if (!['bulk-telegram', 'bulk-paste'].includes(s.source?.model)) continue;
      reports++;
      const linked = linkEvents(s, events);
      for (const e of linked) linkedIds.add(String(e._id));
      const r = auditReport(s, linked, handEdited);
      drafts += r.drafts;
      if (r.unread.length) unreadReports++;
      findings.push(...r.findings);
    }
    const uncheckable = events.filter(e => !e.deleted && !linkedIds.has(String(e._id))).length;

    // Close-sell: each saved record against its message in audit_logs.
    const csLogs = await db.collection('audit_logs')
      .find({ action: 'closesell-telegram', 'parsed_result.event_id': { $exists: true } }).toArray();
    const csEvents = new Map((await db.collection<LeadEventDocument>('leads_events')
      .find({ 'source.model': { $regex: '^closesell-telegram' } }).toArray()).map(e => [String(e._id), { ...e, _id: String(e._id) } as LeadEventDocument]));
    let csChecked = 0;
    for (const l of csLogs) {
      const ev = csEvents.get(String(l.parsed_result.event_id)) ?? null;
      if (!ev) continue;
      csChecked++;
      const f = auditCloseSell(l as any, ev, handEdited);
      if (f) findings.push(f);
    }
    console.log(`Close-sell records checked against their message: ${csChecked} (of ${csEvents.size})`);

    // ── console summary ──
    const count = (f: (x: AuditFinding) => boolean) => findings.filter(f).length;
    console.log(`Reports with raw text checked: ${reports} (from ${firstSummary?.toISOString() ?? '-'}); Tel numbers re-read: ${drafts}`);
    console.log(`Bulk records in the DB: ${allBulk}; not linked to any checked report (cannot be checked): ${uncheckable}; saved before the first kept report: ${bulkBeforeFirst}`);
    for (const k of Object.keys(KIND_LABEL) as FindingKind[]) {
      console.log(`${KIND_LABEL[k].padEnd(40)} total ${count(f => f.kind === k)}  J-related ${count(f => f.kind === k && f.j_related)}  auto-fixable ${count(f => f.kind === k && f.fixable)}`);
    }
    console.log(`Reports with lines no reader takes: ${unreadReports}`);

    // ── workbook ──
    const wb = new ExcelJS.Workbook();
    const sum = wb.addWorksheet('Summary');
    sum.addRow(['Bulk reason audit (read-only)', new Date().toISOString()]);
    sum.addRow(['Reports checked (saved with counters, so the text was kept)', reports]);
    sum.addRow(['Tel numbers re-read', drafts]);
    sum.addRow(['Bulk records not linked to a checked report (cannot be checked)', uncheckable]);
    sum.addRow([]);
    sum.addRow(['Finding', 'Total', 'J-related', 'Auto-fixable']).font = { bold: true };
    for (const k of Object.keys(KIND_LABEL) as FindingKind[]) {
      sum.addRow([KIND_LABEL[k], count(f => f.kind === k), count(f => f.kind === k && f.j_related), count(f => f.kind === k && f.fixable)]);
    }
    sum.addRow([]);
    sum.addRow(['Salesperson', 'Findings', 'J-related', 'Missed leads']).font = { bold: true };
    const people = new Map<string, AuditFinding[]>();
    for (const f of findings) {
      const k = cleanFollower(f.follower) || 'Unassigned';
      people.set(k, [...(people.get(k) || []), f]);
    }
    for (const [p, fs_] of Array.from(people.entries()).sort((a, b) => b[1].length - a[1].length)) {
      sum.addRow([p, fs_.length, fs_.filter(f => f.j_related).length, fs_.filter(f => f.kind === 'missed_lead').length]);
    }
    sum.getColumn(1).width = 60;

    const sheet = wb.addWorksheet('Findings');
    const cols: Array<[keyof AuditFinding | 'kind_label', string, number]> = [
      ['kind_label', 'Finding', 30], ['j_related', 'J?', 5], ['fixable', 'Auto-fix?', 9], ['why_not_fixable', 'Why not', 34],
      ['report_date', 'Report date', 11], ['entered_at', 'Entered', 18], ['follower', 'Salesperson', 14], ['page', 'Page', 20],
      ['slot', 'Slot', 6], ['phone', 'Phone', 15], ['saved_reason', 'Saved reason', 8], ['saved_note', 'Saved note', 30],
      ['proposed_reason', 'Report says', 8], ['proposed_note', 'Report note', 30], ['source', 'Source', 12],
      ['event_id', 'Record id', 26], ['summary_id', 'Report id', 26],
    ];
    sheet.addRow(cols.map(c => c[1])).font = { bold: true };
    cols.forEach((c, i) => { sheet.getColumn(i + 1).width = c[2]; });
    for (const f of findings) {
      sheet.addRow(cols.map(([k]) => k === 'kind_label' ? KIND_LABEL[f.kind] : (f as any)[k] ?? ''));
    }
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1 + findings.length, column: cols.length } };

    await wb.xlsx.writeFile(path.join(outDir, 'findings.xlsx'));
    fs.writeFileSync(path.join(outDir, 'findings.json'), JSON.stringify(findings, null, 1));
    console.log(`Wrote ${findings.length} finding(s) to ${outDir}`);
  } finally {
    await client.close();
  }
}

main().catch(err => { console.error(err); process.exit(1); });
