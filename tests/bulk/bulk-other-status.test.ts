import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBulkReport } from '../../src/parser/bulk-report-parser';
import { FULL_FORMAT_REPORT } from './full-format-fixture';

// "ផ្សេងៗ = មើលហើយគិតសិន" (other: saw it, still thinking) in a Tel slot was
// read only when typed exactly `j.ផ្សេងៗ=<text>`; the other ways staff type it
// saved the lead with no reason and no note, and the preview said nothing.

const STATUS = 'មើលហើយគិតសិន';

function report(jLine: string): string {
  return [
    '💞Follow up',
    '#របាយការណ៍ថ្ងៃទី 20/12/26',
    '🚩Page name : Sun Tv(Biry)',
    'A.Follow (Boots Page)',
    '   1.សរុបMessege=5',
    '   7.Other(ផ្សេងៗ)=2',
    '',
    'C.ទាក់ទងតាមប្រពន្ឋ័ផ្សេងៗ:',
    '   f Other=1',
    '',
    '👉Tel1=012345678',
    '   a.ថ្លៃពេក=',
    '   I.ចាំរកថ្ងៃទំនេរមកមើល=',
    jLine,
    '',
    '👉Tel2=098765432',
    '   a.ថ្លៃពេក=1',
    '   j.ផ្សេងៗ=',
    '',
  ].join('\n');
}

const tel1 = (text: string) => parseBulkReport(text).drafts.find(d => d.slot === 'Tel1')!;

const SHAPES: Array<[string, string]> = [
  ['the template line', `   j.ផ្សេងៗ=${STATUS}`],
  ['spaces around =', `   j.ផ្សេងៗ = ${STATUS}`],
  ['no letter, as the status is said', `   ផ្សេងៗ = ${STATUS}`],
  ['no letter, no spaces', `   ផ្សេងៗ=${STATUS}`],
  ['a space instead of =', `   j.ផ្សេងៗ ${STATUS}`],
  ['a colon instead of =', `   j.ផ្សេងៗ:${STATUS}`],
  ['a full-width ＝', `   j.ផ្សេងៗ＝${STATUS}`],
  ['the J️⃣ key emoji from the reason list', `   J️⃣ ផ្សេងៗ = ${STATUS}`],
  ['j: as the letter mark', `   j:ផ្សេងៗ=${STATUS}`],
  ['j/ as the letter mark', `   j/ផ្សេងៗ=${STATUS}`],
  ['j- as the letter mark', `   j-ផ្សេងៗ=${STATUS}`],
  ['a non-breaking space indent', `  j.ផ្សេងៗ=${STATUS}`],
  ['hidden zero-width spaces', `   j.ផ្សេងៗ​=​${STATUS}`],
];

for (const [shape, line] of SHAPES) {
  test(`other status is saved: ${shape}`, () => {
    const lead = tel1(report(line));
    assert.equal(lead.reason_code, 'J');
    assert.equal(lead.note, STATUS);
  });
}

test('other status: =1 with the words after it keeps the words', () => {
  const lead = tel1(report(`   j.ផ្សេងៗ=1 ${STATUS}`));
  assert.equal(lead.reason_code, 'J');
  assert.match(lead.note ?? '', new RegExp(STATUS));
});

test('other status: plain j=1 is still reason J with no note', () => {
  const lead = tel1(report('   j.ផ្សេងៗ=1'));
  assert.equal(lead.reason_code, 'J');
  assert.equal(lead.note, null);
});

test('other status: the other slot keeps its own reason', () => {
  const drafts = parseBulkReport(report(`   ផ្សេងៗ = ${STATUS}`)).drafts;
  const tel2 = drafts.find(d => d.slot === 'Tel2')!;
  assert.equal(tel2.reason_code, 'A');
  assert.equal(tel2.note, null);
});

test('other status: header counters 7.Other and f Other are unchanged', () => {
  const r = parseBulkReport(report(`   ផ្សេងៗ = ${STATUS}`));
  assert.equal(r.summary.counters.follow_other, 2);
  assert.equal(r.summary.counters.other, 1);
});

test('other status: a line with no a-j label is warned about, not silently dropped', () => {
  const r = parseBulkReport(report(`   ${STATUS}`));
  assert.equal(tel1(report(`   ${STATUS}`)).reason_code, null);
  assert.ok(r.warnings.some(w => w.includes('Tel1') && w.includes(STATUS)), r.warnings.join(' | '));
});

test('other status: text on the line under an empty j= is warned about', () => {
  const r = parseBulkReport(report(`   j.ផ្សេងៗ=\n   ${STATUS}`));
  assert.ok(r.warnings.some(w => w.includes(STATUS)), r.warnings.join(' | '));
});

test('other status: a clean template paste gives no new warnings', () => {
  const r = parseBulkReport(report('   j.ផ្សេងៗ='));
  assert.deepEqual(r.warnings, []);
});

test('other status: the full format reads ផ្សេងៗ text in its second list', () => {
  const before = '      j.ផ្សេងៗ\nTel2=0';
  assert.ok(FULL_FORMAT_REPORT.includes(before));
  const text = FULL_FORMAT_REPORT.replace(before, `      j.ផ្សេងៗ ${STATUS}\nTel2=0`);
  const lead = parseBulkReport(text).drafts[0];
  assert.equal(lead.customer_phone, '+855889475139');
  assert.equal(lead.reason_code, 'A'); // first marked reason stays the code
  assert.match(lead.note ?? '', new RegExp(`J \\(ផ្សេងៗ\\): ${STATUS}`));
});

test('other status: the Telegram preview shows the words next to J', () => {
  const { BulkEntryFlow } = require('../../src/bot/flows/bulk-entry-flow');
  const flow = new BulkEntryFlow({} as any, {} as any);
  const preview: string = flow.buildPreview(parseBulkReport(report(`   ផ្សេងៗ = ${STATUS}`)), null);
  assert.match(preview, new RegExp(`J - ផ្សេងៗ: ${STATUS}`));
});

test('other status: the preview warns about a line it could not place', () => {
  const { BulkEntryFlow } = require('../../src/bot/flows/bulk-entry-flow');
  const flow = new BulkEntryFlow({} as any, {} as any);
  const preview: string = flow.buildPreview(parseBulkReport(report(`   j.ផ្សេងៗ=\n   ${STATUS}`)), null);
  assert.match(preview, new RegExp(`⚠️.*Tel1: line not read: ${STATUS}`));
});

test('other status: I.ផ្សេងៗ (the close-sell list letter) is J, words kept', () => {
  const lead = tel1(report(`   I.ផ្សេងៗ=${STATUS}`));
  assert.equal(lead.reason_code, 'J');
  assert.equal(lead.note, STATUS);
});

test('other status: the Khmer colon ៖ works like =', () => {
  const lead = tel1(report(`   j.ផ្សេងៗ៖ ${STATUS}`));
  assert.equal(lead.reason_code, 'J');
  assert.equal(lead.note, STATUS);
});

test('other status: a misspelt label with words after a space is warned about', () => {
  const r = parseBulkReport(report(`   j.ផ្សេង ${STATUS}`));
  assert.ok(r.warnings.some(w => w.includes('Tel1') && w.includes(STATUS)), r.warnings.join(' | '));
});

test('other status: a label=words line no reader knows is warned about', () => {
  const r = parseBulkReport(report(`   ផ្សេង = ${STATUS}`));
  assert.ok(r.warnings.some(w => w.includes('Tel1') && w.includes(STATUS)), r.warnings.join(' | '));
});

// Seen in live reports (Nov–Dec 2026): the second (reason) list's Tel lines are
// indented with no-break spaces from a Telegram copy. The Tel line was not
// found, so its slot's reasons were never attached (17 records saved with no
// reason, mostly I.ចាំរកថ្ងៃទំនេរមកមើល=1).
test('full format: Tel lines indented with no-break spaces still get their reasons', () => {
  const NB = ' ';
  const text = [
    '💞Follow up', '#របាយការណ៍ថ្ងៃទី20/12/26', '🚩Page Sun Tv (Biry)', 'A.Follow (Boots Page)',
    `${NB.repeat(3)} 1.Messege=16`,
    '☎️9.Phone (ចំនួនលេខទូរស័ព្ទ)=2',
    'Tel1=069608808', `${NB.repeat(6)} Name=Pan`,
    'Tel2=010558669', `${NB.repeat(6)} Name=Dara`,
    '',
    '  👉 g.ភ្ញៀវឆ្លើយតបដូចខាងក្រោម ',
    `${NB.repeat(3)} Tel1= 069608808`,
    '      b.ទីតាំងមិនត្រូវ=',
    '      I.ចាំរកថ្ងៃទំនេរមកមើល=1',
    '      j.ផ្សេងៗ=',
    `${NB} Tel2=`,
    `      j.ផ្សេងៗ=${STATUS}`,
  ].join('\n');
  const drafts = parseBulkReport(text).drafts;
  assert.deepEqual(drafts.map(d => [d.slot, d.reason_code, d.note]), [['Tel1', 'I', null], ['Tel2', 'J', STATUS]]);
});

// Seen in a live report (4 Nov 2026): the reason list's Tel2 line repeats
// Tel1's number. Which customer was meant is a guess, so staff are told.
test('full format: a reason block that repeats an earlier number is warned about', () => {
  const text = [
    '#របាយការណ៍ថ្ងៃទី4/11/26', '🚩Page Sun Tv (Srey)',
    'Tel1=069608808', 'Tel2=010558669', '',
    '  👉 g.ភ្ញៀវឆ្លើយតបដូចខាងក្រោម',
    '    Tel1= 069608808', '      a.ថ្លៃពេក=1',
    '    Tel2= 069608808', '      I.ចាំរកថ្ងៃទំនេរមកមើល=1',
  ].join('\n');
  const r = parseBulkReport(text);
  assert.deepEqual(r.drafts.map(d => [d.slot, d.reason_code]), [['Tel1', 'A'], ['Tel2', null]]);
  assert.ok(r.warnings.some(w => /\+85569608808 already has reasons \(Tel1\); these were not used/.test(w)), r.warnings.join(' | '));
});

test('full format: reasons that cannot go to any number are warned about, not dropped silently', () => {
  const text = [
    '#របាយការណ៍ថ្ងៃទី4/11/26', '🚩Page Sun Tv (Srey)',
    'Tel1=069608808', '',
    '  👉 g.ភ្ញៀវឆ្លើយតបដូចខាងក្រោម',
    '    Tel1= 069608808', '      a.ថ្លៃពេក=1',
    '    Tel1= 069608808', '      I.ចាំរកថ្ងៃទំនេរមកមើល=1',
  ].join('\n');
  const r = parseBulkReport(text);
  assert.equal(r.drafts[0].reason_code, 'A');
  assert.ok(r.warnings.some(w => /already has reasons \(Tel1\)/.test(w)), r.warnings.join(' | '));
});

test('full format: reasons ticked on an empty slot give no warning', () => {
  const text = [
    '#របាយការណ៍ថ្ងៃទី4/11/26', '🚩Page Sun Tv (Srey)', 'T el &', 'Tel 2=0', '',
    '👉 g.ភ្ញៀវឆ្លើយតបដូចខាងក្រោម', 'Tel=0', '  a.ថ្លៃពេក=1',
  ].join('\n');
  assert.deepEqual(parseBulkReport(text).warnings.filter(w => w.includes('(reasons)')), []);
});

test('full format: a number only in the reason list is warned about', () => {
  const text = [
    '#របាយការណ៍ថ្ងៃទី4/11/26', '🚩Page Sun Tv (Srey)', 'T el &', '',
    '👉 g.ភ្ញៀវឆ្លើយតបដូចខាងក្រោម', 'Tel= 069608808', '  a.ថ្លៃពេក=1',
  ].join('\n');
  assert.ok(parseBulkReport(text).warnings.some(w => /\+85569608808 is not in the Tel list; not saved/.test(w)));
});

// The live audit found 29 of 34 such numbers already saved a day or so before:
// left over from yesterday's report copied forward. Not saved; staff are told.
test('full format: a number written only in the reason list is warned about, not saved', () => {
  const text = [
    '#របាយការណ៍ថ្ងៃទី4/11/26', '🚩Page Sun Tv (Srey)', 'Tel1=069608808', 'Tel2=', '',
    '👉 g.ភ្ញៀវឆ្លើយតបដូចខាងក្រោម',
    'Tel1= 069608808', '  a.ថ្លៃពេក=1',
    'Tel2= 010558669', '  I.ចាំរកថ្ងៃទំនេរមកមើល=1',
  ].join('\n');
  const r = parseBulkReport(text);
  assert.deepEqual(r.drafts.map(d => [d.slot, d.customer_phone, d.reason_code]), [['Tel1', '+85569608808', 'A']]);
  assert.ok(r.warnings.some(w => /Tel2 \(reasons\): \+85510558669 is not in the Tel list; not saved/.test(w)), r.warnings.join(' | '));
});
