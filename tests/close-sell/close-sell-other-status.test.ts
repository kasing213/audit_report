import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCloseSellReport } from '../../src/parser/close-sell-parser';

// Live close-sell messages (Nov–Dec 2026) wrote the problem list's last line as
// `I ផ្សេងៗ សុំគិតសិនថាដីថ្លៃ` — a space, no `=` — and every one was saved with
// no reason and without the words.

function report(problemLine: string, extra = ''): string {
  return [
    '💯Close sell', '#របាយការណ៍ថ្ងៃទី 14/12/26', '', '🚩page TestPage (Biry)', 'B/Close sell', '1.Date visited',
    '   4/លេខទូរស័ព្ទ = 012345678', '       a ថ្ងៃ.ខែ.ឆ្នាំ.ម៉ោង= 14/12/26',
    '2.លទ្ឋផលការបិទលក់ខាងក្រោម', '   1/ចំនួនកក់=', '   2/មិនទាន់កក់=1', '   3/ផ្សេងៗ=',
    '   ទីតាំងដូចខាងក្រោម', '   2/ឈ្មោះអ្នកបិទលក់=Biry', '   3/ភ្ញៀវមកពី=',
    '   4/បញ្ហាភ្ញៀវដូចខាងក្រោម', '      a.ថ្លៃពេក=', '      b.ទីតាំងមិនត្រូវ=' + extra, '      h.ដីរឺផ្ទះតូចពេក=',
    problemLine,
    '4.ស្ថានភាពហិរញ្ញវត្ថុ=', '5.បរិយាយផ្សេងៗ=',
  ].join('\n');
}

const WORDS = 'សុំគិតសិនថាដីថ្លៃ';

const SHAPES: Array<[string, string]> = [
  ['a space, no = (the live shape)', `      I ផ្សេងៗ ${WORDS}`],
  ['I. and a space', `      I.ផ្សេងៗ ${WORDS}`],
  ['the template =', `      I.ផ្សេងៗ=${WORDS}`],
  ['the Khmer colon ៖', `      I.ផ្សេងៗ៖ ${WORDS}`],
  ['a colon', `      I.ផ្សេងៗ: ${WORDS}`],
  ['no-break-space indent', `   I ផ្សេងៗ ${WORDS}`],
  ['ផ្សេង without ៗ', `      I.ផ្សេង ${WORDS}`],
  ['no letter', `      ផ្សេងៗ = ${WORDS}`],
];

for (const [shape, line] of SHAPES) {
  test(`close-sell other status is saved: ${shape}`, () => {
    const p = parseCloseSellReport(report(line))!;
    assert.equal(p.primary_reason_code, 'J');
    assert.match(p.packed_note, new RegExp(WORDS));
  });
}

test('close-sell other status: the words are kept when another problem is the reason', () => {
  const p = parseCloseSellReport(report(`      I ផ្សេងៗ ${WORDS}`, '1'))!;
  assert.equal(p.primary_reason_code, 'B');
  assert.match(p.packed_note, new RegExp(WORDS));
});

test('close-sell other status: an empty I line is still nothing', () => {
  const p = parseCloseSellReport(report('      I.ផ្សេងៗ='))!;
  assert.equal(p.primary_reason_code, null);
  assert.deepEqual(p.obstacles, []);
});

test('close-sell other status: a bare I ផ្សេងៗ label line with no words is nothing', () => {
  const p = parseCloseSellReport(report('      I ផ្សេងៗ'))!;
  assert.deepEqual(p.obstacles, []);
});
