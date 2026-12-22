import test from 'node:test';
import assert from 'node:assert/strict';
import * as ExcelJS from 'exceljs';
import type { LeadEventDocument } from '../../src/database/models';
import { buildDailyExcelWorkbook, entryType } from '../../src/reports/daily-excel-report';
import { dupeEventId } from '../../src/reports/dupe-flags';
import { DailyScheduler } from '../../src/scheduler/daily-scheduler';

let seq = 0;
function ev(follower: string | null, extra: Partial<LeadEventDocument> = {}): LeadEventDocument {
  seq++;
  return {
    date: '2026-12-20',
    customer: { name: `C${seq}`, phone: `01234${String(seq).padStart(4, '0')}` },
    page: 'Sun Tv',
    follower,
    status_text: null,
    reason_code: null,
    note: null,
    source: { telegram_msg_id: `m${seq}`, model: 'bulk-telegram' },
    created_at: new Date(`2026-12-20T0${seq % 9}:00:00Z`),
    ...extra
  };
}

async function readBack(wb: ExcelJS.Workbook): Promise<ExcelJS.Workbook> {
  const out = new ExcelJS.Workbook();
  await out.xlsx.load(await wb.xlsx.writeBuffer());
  return out;
}

const header = (ws: ExcelJS.Worksheet) => (ws.getRow(4).values as unknown[]).slice(1);
function rowsOf(ws: ExcelJS.Worksheet): Record<string, unknown>[] {
  const h = header(ws) as string[];
  const out: Record<string, unknown>[] = [];
  for (let r = 5; r <= ws.rowCount; r++) {
    const vals = (ws.getRow(r).values as unknown[]).slice(1);
    out.push(Object.fromEntries(h.map((k, i) => [k, vals[i]])));
  }
  return out;
}

test('daily Excel: one sheet per salesperson, each with only their own entries', async () => {
  const events = [
    ev('Biry', { reason_code: 'J', note: 'មើលហើយគិតសិន' }),
    ev('Sophea'),
    ev('biry '),  // same person, different spacing/case
    ev('Sophea', { source: { telegram_msg_id: 'cs1', model: 'closesell-telegram' }, closer: 'Dara', booked: 1, not_booked: 0 }),
  ];
  const { workbook, salespeople, entries } = buildDailyExcelWorkbook(events, '2026-12-20', new Map(), 'Asia/Phnom_Penh');
  assert.deepEqual(salespeople, ['Biry', 'Sophea']);
  assert.equal(entries, 4);
  const wb = await readBack(workbook);
  assert.deepEqual(wb.worksheets.map(w => w.name), ['Biry', 'Sophea']);

  const biry = rowsOf(wb.getWorksheet('Biry')!);
  assert.equal(biry.length, 2);
  assert.deepEqual(biry.map(r => r['Customer']), ['C1', 'C3']);
  assert.equal(biry[0]['Reason'], 'J - ផ្សេងៗ');
  assert.equal(biry[0]['Note'], 'មើលហើយគិតសិន');

  const sophea = rowsOf(wb.getWorksheet('Sophea')!);
  assert.deepEqual(sophea.map(r => r['Type']), ['Follow-up', 'Close sell']);
  assert.equal(sophea[1]['Closer'], 'Dara');
  assert.equal(sophea[1]['Booked'], 1);
});

test('daily Excel: title names the salesperson and the day; header has a Note column', async () => {
  const wb = await readBack(buildDailyExcelWorkbook([ev('Biry')], '2026-12-20').workbook);
  const ws = wb.worksheets[0];
  assert.equal(ws.getCell('A1').value, 'Sales entries - Biry - 2026-12-20');
  assert.ok(header(ws).includes('Note'));
  assert.ok(header(ws).includes('Times reported'));
});

test('daily Excel: entry time is Cambodia time, entries in the order they were made', async () => {
  const late = ev('Biry', { created_at: new Date('2026-12-20T10:30:00Z') });
  const early = ev('Biry', { created_at: new Date('2026-12-20T02:05:00Z') });
  const wb = await readBack(buildDailyExcelWorkbook([late, early], '2026-12-20', new Map(), 'Asia/Phnom_Penh').workbook);
  const rows = rowsOf(wb.worksheets[0]);
  assert.deepEqual(rows.map(r => r['Entered at']), ['09:05', '17:30']);
  assert.deepEqual(rows.map(r => r['#']), [1, 2]);
});

test('daily Excel: imports, outreach, Meta and Payment Tracker records are left out, like the pictures', () => {
  const events = ['csv-import', 'outreach-worker', 'meta-webhook', 'payment-tracker']
    .map(model => ev('Biry', { source: { telegram_msg_id: model, model } }));
  const r = buildDailyExcelWorkbook(events, '2026-12-20');
  assert.equal(r.entries, 0);
  assert.equal(r.workbook.worksheets.length, 0);
});

test('daily Excel: entries with no salesperson go on an Unassigned sheet, last', async () => {
  const wb = await readBack(buildDailyExcelWorkbook([ev(null), ev('Biry')], '2026-12-20').workbook);
  assert.deepEqual(wb.worksheets.map(w => w.name), ['Biry', 'Unassigned']);
});

test('daily Excel: long or clashing names still make valid, distinct sheet names', async () => {
  const long = 'A very long salesperson name / with [bad] chars';
  const wb = await readBack(buildDailyExcelWorkbook([ev(long), ev(long.toUpperCase() + ' 2')], '2026-12-20').workbook);
  const names = wb.worksheets.map(w => w.name);
  assert.equal(new Set(names.map(n => n.toLowerCase())).size, 2);
  for (const n of names) {
    assert.ok(n.length <= 31);
    assert.doesNotMatch(n, /[\\/?*[\]:]/);
  }
});

test('daily Excel: a repeat number shows how many times it was reported', async () => {
  const e = ev('Biry');
  const wb = await readBack(buildDailyExcelWorkbook([e], '2026-12-20', new Map([[dupeEventId(e), 3]])).workbook);
  assert.equal(rowsOf(wb.worksheets[0])[0]['Times reported'], 3);
});

test('daily Excel: potential records are typed as such', () => {
  assert.equal(entryType(ev('x', { source: { telegram_msg_id: 'p', model: 'closesell-telegram:potential' } })), 'Customer potential');
});

// ── Scheduler: Excel after the pictures, never stopping them ──

function scheduler(generate: () => Promise<unknown>, pictures: () => Promise<number> = async () => 1) {
  const s = new DailyScheduler('-100');
  const sent: string[] = [];
  (s as any).excelGenerator = { generate };
  (s as any).sendFollowerReports = async () => { sent.push('pictures'); return pictures(); };
  s.setSendDocumentCallback(async (_c, _b, filename) => { sent.push(filename); });
  return { s, sent };
}

test('daily scheduler: sends the Excel after the pictures', async () => {
  const { s, sent } = scheduler(async () => ({ buffer: Buffer.from('x'), filename: 'daily.xlsx', caption: 'c', salespeople: ['Biry'] }));
  await (s as any).generateAndSendDailyReport();
  assert.deepEqual(sent, ['pictures', 'daily.xlsx']);
});

test('daily scheduler: sends no Excel on a day with no entries', async () => {
  const { s, sent } = scheduler(async () => null);
  await (s as any).generateAndSendDailyReport();
  assert.deepEqual(sent, ['pictures']);
});

test('daily scheduler: an Excel failure is logged and does not throw', async () => {
  const { s, sent } = scheduler(async () => { throw new Error('db down'); });
  await (s as any).generateAndSendDailyReport();
  assert.deepEqual(sent, ['pictures']);
});

test('daily scheduler: a picture failure still sends the Excel', async () => {
  const { s, sent } = scheduler(
    async () => ({ buffer: Buffer.from('x'), filename: 'daily.xlsx', caption: 'c', salespeople: [] }),
    async () => { throw new Error('render failed'); }
  );
  await (s as any).generateAndSendDailyReport();
  assert.deepEqual(sent, ['pictures', 'daily.xlsx']);
});

test('daily scheduler: ENABLE_DAILY_EXCEL=false turns the Excel off', async () => {
  const { s, sent } = scheduler(async () => ({ buffer: Buffer.from('x'), filename: 'daily.xlsx', caption: 'c', salespeople: [] }));
  process.env.ENABLE_DAILY_EXCEL = 'false';
  try {
    await (s as any).generateAndSendDailyReport();
  } finally {
    delete process.env.ENABLE_DAILY_EXCEL;
  }
  assert.deepEqual(sent, ['pictures']);
});

// ── close-sell rows: the packed note split into columns (Bud, 22 Dec) ──
import { splitCloseSellNote } from '../../src/reports/daily-excel-report';

// The saved note of Biry's 21 Dec close-sell record, as stored.
const CS_NOTE = [
  'អ្នកបិទលក់៖ គ្រូប៊ឺរី', 'ចង់បានដីឡូត៍លេខ=ដីឡូតិ JL326', 'ទាក់ទងដំបូង=1-3day (01)', 'ភ្ញៀវមកពីកំពងស្ពឺ',
  'ផ្សេងៗ=សុំពិភាក្សានិងកូនសិន', 'លទ្ឋភាព=មធ្យម', 'អ្នករកសុី=1', 'អត្តចរិត=មធ្យម',
  'អ្នកដឹកនាំ៖ គ្រូប៊ឺរី, ស្រី ភក្រ័, អ្នកគ្រូ ហួត យ៉ាង',
].join('; ');

test('close-sell note split: each part goes to its own field, J words alone', () => {
  assert.deepEqual(splitCloseSellNote(CS_NOTE, null), {
    other_words: 'សុំពិភាក្សានិងកូនសិន',
    lot: 'ដីឡូតិ JL326', house: '', other_wanted: '',
    first_contact: '1-3day (01)', customer_from: 'កំពងស្ពឺ',
    problems: '', finance: 'លទ្ឋភាព=មធ្យម; អ្នករកសុី=1; អត្តចរិត=មធ្យម',
    tour_leaders: 'គ្រូប៊ឺរី, ស្រី ភក្រ័, អ្នកគ្រូ ហួត យ៉ាង', other_notes: '',
  });
});

test('close-sell note split: booked counts and closer are left to their columns; other problems, result note and unknown text are kept', () => {
  const note = ['កក់=1', 'មិនទាន់កក់=2', 'អ្នកបិទលក់៖ Dara', 'ចង់បានផ្ទះលេខ=B12', 'ចង់បានផ្សេងៗ=តូប',
    'មកមើលហើយ', 'ទីតាំងមិនត្រូវ=1', 'ផ្សង=សុំគិតសិន', 'ចំណូល/ខែ=500$', 'បរិយាយ ខ្លះៗ'].join('; ');
  const s = splitCloseSellNote(note, 'មកមើលហើយ');
  assert.equal(s.other_words, 'សុំគិតសិន');
  assert.equal(s.house, 'B12');
  assert.equal(s.other_wanted, 'ចង់បានផ្សេងៗ=តូប');
  assert.equal(s.problems, 'ទីតាំងមិនត្រូវ=1');
  assert.equal(s.finance, 'ចំណូល/ខែ=500$');
  assert.equal(s.other_notes, 'មកមើលហើយ; បរិយាយ ខ្លះៗ');
  assert.ok(!Object.values(s).some(v => /កក់=|អ្នកបិទលក់/.test(v)));
});

test('daily Excel: a close-sell row shows only the ផ្សេងៗ words in Note, the rest in its own columns', async () => {
  const e = ev('Biry', {
    reason_code: 'J', note: CS_NOTE, closer: 'គ្រូប៊ឺរី', booked: 0, not_booked: 0,
    source: { telegram_msg_id: 'cs-21', model: 'closesell-telegram' },
  });
  const rows = rowsOf((await readBack(buildDailyExcelWorkbook([e], '2026-12-21').workbook)).worksheets[0]);
  assert.equal(rows[0]['Note'], 'សុំពិភាក្សានិងកូនសិន');
  assert.equal(rows[0]['Reason'], 'J - ផ្សេងៗ');
  assert.equal(rows[0]['Closer'], 'គ្រូប៊ឺរី');
  assert.equal(rows[0]['Lot wanted'], 'ដីឡូតិ JL326');
  assert.equal(rows[0]['First contact'], '1-3day (01)');
  assert.equal(rows[0]['Customer from'], 'កំពងស្ពឺ');
  assert.equal(rows[0]['Finance'], 'លទ្ឋភាព=មធ្យម; អ្នករកសុី=1; អត្តចរិត=មធ្យម');
  assert.equal(rows[0]['Tour leaders'], 'គ្រូប៊ឺរី, ស្រី ភក្រ័, អ្នកគ្រូ ហួត យ៉ាង');
});

test('daily Excel: follow-up rows keep their whole note and leave the close-sell columns empty', async () => {
  const e = ev('Biry', { reason_code: 'J', note: 'Province: Kandal; មើលហើយគិតសិន' });
  const rows = rowsOf((await readBack(buildDailyExcelWorkbook([e], '2026-12-21').workbook)).worksheets[0]);
  assert.equal(rows[0]['Note'], 'Province: Kandal; មើលហើយគិតសិន');
  assert.ok(!rows[0]['Lot wanted'] && !rows[0]['Finance'] && !rows[0]['Other notes']);
});
