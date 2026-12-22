import * as ExcelJS from 'exceljs';
import type { LeadEventDocument } from '../database/models';
import { ReportDataService } from './data-service';
import { closeSellInfo, groupByFollower, isCloseSell } from './follower-daily';
import { dupeEventId, dupeFlag, dupeOrdinals, phoneKeyRegexes, phoneKeys } from './dupe-flags';
import { uniqueSheetBase } from './excel-report';
import { formatReasonDisplay } from '../constants/reason-codes';
import { FINANCIAL_LABELS, OBSTACLE_LABELS } from '../parser/close-sell-parser';
import { Logger } from '../utils/logger';

/**
 * Daily Excel: one sheet per salesperson with each of their sales entries made
 * that day. Same entries as the 10:00 pictures (entered that day, staff entries
 * only), so the two always agree.
 */

const COLUMNS: Array<{ header: string; width: number }> = [
  { header: '#', width: 5 },
  { header: 'Entered at', width: 11 },
  { header: 'Case date', width: 12 },
  { header: 'Type', width: 18 },
  { header: 'Customer', width: 20 },
  { header: 'Phone', width: 16 },
  { header: 'Page', width: 22 },
  { header: 'Reason', width: 26 },
  { header: 'Note', width: 50 },
  { header: 'Promise date', width: 12 },
  { header: 'Times reported', width: 9 },
  { header: 'Closer', width: 16 },
  { header: 'Booked', width: 8 },
  { header: 'Not booked', width: 10 },
  // Close-sell only: the saved note's parts, one kind per column.
  { header: 'Lot wanted', width: 18 },
  { header: 'House wanted', width: 14 },
  { header: 'Other wanted', width: 18 },
  { header: 'First contact', width: 14 },
  { header: 'Customer from', width: 16 },
  { header: 'Problems', width: 20 },
  { header: 'Finance', width: 34 },
  { header: 'Tour leaders', width: 30 },
  { header: 'Other notes', width: 30 },
];

export interface CloseSellNoteParts {
  other_words: string;   // the ផ្សេងៗ (J) words: what the Note column shows for close-sell
  lot: string;
  house: string;
  other_wanted: string;
  first_contact: string;
  customer_from: string;
  problems: string;      // the other problem-list lines (ថ្លៃពេក=1 …)
  finance: string;
  tour_leaders: string;
  other_notes: string;   // the result note and anything without a known label
}

const OTHER_LABELS = new Set(OBSTACLE_LABELS.filter(([, letter]) => letter === 'i').map(([l]) => l));
const PROBLEM_LABELS = new Set(OBSTACLE_LABELS.filter(([, letter]) => letter !== 'i').map(([l]) => l));
const FINANCE_LABELS = new Set<string>(Object.values(FINANCIAL_LABELS));

/**
 * A close-sell record's saved note (close-sell-parser packNote: parts joined
 * by "; ") split back into its parts, for the daily Excel only. Booked counts
 * and the closer are left out: they have their own columns.
 */
export function splitCloseSellNote(note: string | null | undefined, statusText?: string | null): CloseSellNoteParts {
  const out: Record<keyof CloseSellNoteParts, string[]> = {
    other_words: [], lot: [], house: [], other_wanted: [], first_contact: [], customer_from: [],
    problems: [], finance: [], tour_leaders: [], other_notes: [],
  };
  for (const part of (note || '').split('; ').map(p => p.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    const label = eq > 0 ? part.slice(0, eq).trim() : '';
    const value = eq > 0 ? part.slice(eq + 1).trim() : '';
    if (/^(?:មិនទាន់)?កក់=/.test(part) || part.startsWith('អ្នកបិទលក់៖')) continue;
    if (part.startsWith('អ្នកដឹកនាំ៖')) out.tour_leaders.push(part.slice('អ្នកដឹកនាំ៖'.length).trim());
    else if (label === 'ចង់បានដីឡូត៍លេខ') out.lot.push(value);
    else if (label === 'ចង់បានផ្ទះលេខ') out.house.push(value);
    else if (label.startsWith('ចង់បាន')) out.other_wanted.push(part);
    else if (label === 'ទាក់ទងដំបូង') out.first_contact.push(value);
    else if (part.startsWith('ភ្ញៀវមកពី') && part !== statusText) out.customer_from.push(part.slice('ភ្ញៀវមកពី'.length).trim());
    else if (OTHER_LABELS.has(label)) out.other_words.push(value);
    else if (PROBLEM_LABELS.has(label)) out.problems.push(part);
    else if (FINANCE_LABELS.has(label)) out.finance.push(part);
    else out.other_notes.push(part);
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.join('; ')])) as unknown as CloseSellNoteParts;
}

const FLAG_FILL: Record<'yellow' | 'red', string> = { yellow: 'FFFFF3B0', red: 'FFFFC7CE' };

export function entryType(e: LeadEventDocument): string {
  if (e.source?.model === 'closesell-telegram:potential') return 'Customer potential';
  return isCloseSell(e) ? 'Close sell' : 'Follow-up';
}

function timeOf(date: Date, timezone: string): string {
  return new Date(date).toLocaleTimeString('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit' });
}

export interface DailyExcelResult {
  workbook: ExcelJS.Workbook;
  salespeople: string[];
  entries: number;
}

/**
 * `events` are the day's entries; `ordinals` maps an event id to the time its
 * number was reported (from dupeOrdinals). Salespeople with no entries get no
 * sheet.
 */
export function buildDailyExcelWorkbook(
  events: LeadEventDocument[],
  date: string,
  ordinals: Map<string, number> = new Map(),
  timezone: string = process.env.REPORT_TIMEZONE || 'Asia/Phnom_Penh'
): DailyExcelResult {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Audit Sales System';
  workbook.created = new Date();
  const used = new Set<string>();
  const salespeople: string[] = [];
  let entries = 0;

  for (const g of groupByFollower(events)) {
    const rows = [...g.followUps, ...g.closings]
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    if (rows.length === 0) continue;
    salespeople.push(g.follower);
    entries += rows.length;

    const sheet = workbook.addWorksheet(uniqueSheetBase(g.follower, used));
    const last = sheet.getColumn(COLUMNS.length).letter;
    sheet.mergeCells(`A1:${last}1`);
    sheet.getCell('A1').value = `Sales entries - ${g.follower} - ${date}`;
    sheet.getCell('A1').font = { size: 14, bold: true };
    sheet.mergeCells(`A2:${last}2`);
    sheet.getCell('A2').value =
      `Entries: ${rows.length} (follow-up ${g.followUps.length}, close sell / potential ${g.closings.length})`;
    sheet.getCell('A2').font = { bold: true };

    const header = sheet.getRow(4);
    COLUMNS.forEach((c, i) => {
      sheet.getColumn(i + 1).width = c.width;
      const cell = header.getCell(i + 1);
      cell.value = c.header;
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    });

    rows.forEach((e, i) => {
      const close = isCloseSell(e) ? closeSellInfo(e) : null;
      const parts = close ? splitCloseSellNote(e.note, e.status_text) : null;
      const times = ordinals.get(dupeEventId(e));
      const row = sheet.getRow(5 + i);
      row.values = [
        i + 1,
        timeOf(e.created_at, timezone),
        e.date || '',
        entryType(e),
        e.customer?.name || '',
        e.customer?.phone || '',
        e.page || '',
        e.reason_code || e.status_text ? formatReasonDisplay(e.reason_code ?? null, e.status_text) : '',
        parts ? parts.other_words : e.note || '',
        e.promise_date || '',
        times ?? '',
        close?.closer || '',
        close ? close.booked : '',
        close ? close.not_booked : '',
        parts?.lot ?? '', parts?.house ?? '', parts?.other_wanted ?? '', parts?.first_contact ?? '',
        parts?.customer_from ?? '', parts?.problems ?? '', parts?.finance ?? '', parts?.tour_leaders ?? '',
        parts?.other_notes ?? '',
      ];
      row.getCell(9).alignment = { wrapText: true, vertical: 'top' };
      const flag = dupeFlag(times);
      if (flag) {
        row.getCell(11).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FLAG_FILL[flag] } };
      }
    });

    sheet.views = [{ state: 'frozen', ySplit: 4 }];
    sheet.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4 + rows.length, column: COLUMNS.length } };
  }

  return { workbook, salespeople, entries };
}

export function dailyExcelFilename(date: string): string {
  return `daily-sales-entries-${date}.xlsx`;
}

export function dailyExcelCaption(date: string, salespeople: string[], entries: number): string {
  return [`📊 Daily sales entries - ${date}`, `${entries} entries, ${salespeople.length} salespeople (one sheet each)`].join('\n');
}

export class DailyExcelReportGenerator {
  private _dataService?: ReportDataService;

  // Lazy: the repository needs a live DB connection at construction time.
  private get dataService(): ReportDataService {
    return this._dataService ??= new ReportDataService();
  }

  /** The day's workbook, or null when nobody entered anything that day. */
  public async generate(date: string, timezone?: string): Promise<{ buffer: Buffer; filename: string; caption: string; salespeople: string[] } | null> {
    const tz = timezone || process.env.REPORT_TIMEZONE || 'Asia/Phnom_Penh';
    const events = await this.dataService.getLeadEventsByEntryDay(date, undefined, tz);
    const keys = Array.from(new Set(events.flatMap(e => phoneKeys(e.customer?.phone))));
    const history = keys.length ? await this.dataService.getLeadEventsByPhoneRegexes(phoneKeyRegexes(keys)) : [];
    const { workbook, salespeople, entries } = buildDailyExcelWorkbook(events, date, dupeOrdinals(events, history), tz);
    Logger.info(`Daily Excel for ${date}: ${entries} entries, ${salespeople.length} sheet(s)`);
    if (entries === 0) return null;
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    return { buffer, filename: dailyExcelFilename(date), caption: dailyExcelCaption(date, salespeople, entries), salespeople };
  }
}
