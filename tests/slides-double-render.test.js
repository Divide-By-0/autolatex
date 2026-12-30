const assert = require('node:assert/strict');
const test = require('node:test');
const { createDeck } = require('./helpers/slides-lag-harness');

// User report, December 2026: every long equation in Slides came out as two images.
// See helpers/slides-lag-harness.js for what the simulated lag does and does not prove.
const LONG = String.raw`\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}`;
const box = (text, id = 'box') => ({ id, text });
const eq = source => `$$${source}$$`;
const squash = text => text.replace(/ +/g, ' ').trim();

async function run(options) {
  const deck = createDeck(options);
  await deck.render();
  assert.deepEqual(deck.unexpectedErrors, []);
  assert.equal(deck.ui.buttonEnabled, true, 'Render button is usable again');
  return deck;
}

for (const renderer of ['auto', 'mathjax']) {
  // 0: fresh. 1200: the rescan is stale but placement is fresh. 3000: both are stale (two
  // images before the fix). 60000: never catches up within the run.
  for (const lagMs of [0, 1200, 3000, 60000]) {
    const name = `${renderer}, reads ${lagMs}ms behind`;

    test(`Slides places an equation once (${name})`, async () => {
      const deck = await run({ renderer, lagMs, boxes: [box(eq(LONG))] });
      assert.deepEqual(deck.images(), [LONG]);
      assert.equal(deck.text('box'), null, 'equation-only box is removed');
      assert.equal(deck.ui.error, null);
      assert.equal(deck.ui.status, 'Status: 1 equation rendered');
    });

    test(`Slides keeps surrounding prose intact (${name})`, async () => {
      const deck = await run({ renderer, lagMs, boxes: [box(`Before ${eq(LONG)} and after, with more words to protect.`)] });
      assert.deepEqual(deck.images(), [LONG]);
      assert.equal(squash(deck.text('box')), 'Before and after, with more words to protect.');
      assert.equal(deck.ui.error, null);
    });

    test(`Slides places an equation in a table cell once (${name})`, async () => {
      const deck = await run({ renderer, lagMs, boxes: [{ id: 'table', cells: ['label', eq(LONG)] }] });
      assert.deepEqual(deck.images(), [LONG]);
      assert.equal(deck.text('table')[0], 'label');
      assert.equal(deck.text('table')[1].trim(), '');
    });
  }

  for (const lagMs of [0, 1200, 3000]) {
    const name = `${renderer}, reads ${lagMs}ms behind`;

    test(`Slides renders an equation added while rendering (${name})`, async () => {
      const deck = await run({ renderer, lagMs, boxes: [box(eq(LONG))],
        edits: [{ at: 1200, edit: state => state.boxes.push({ id: 'new', cells: [eq('a+b')] }) }] });
      assert.deepEqual(deck.images().sort(), [LONG, 'a+b'].sort());
      assert.equal(deck.text('new'), null);
    });

    test(`Slides renders repeated equations once each (${name})`, async () => {
      const deck = await run({ renderer, lagMs, boxes: [box(`${eq('x')} ${eq('x')} ${eq('x')} end`), box(eq('x'), 'other')] });
      assert.deepEqual(deck.images(), ['x', 'x', 'x', 'x']);
      assert.equal(squash(deck.text('box')), 'end');
    });
  }

  test(`Slides does not overwrite text edited while rendering (${renderer})`, async () => {
    // The user types in front of the equation after the scan, so the scanned offsets are wrong.
    const deck = await run({ renderer, boxes: [box(`Before ${eq(LONG)} after`)],
      edits: [{ at: 900, edit: state => { state.boxes[0].cells[0] = 'New words. ' + state.boxes[0].cells[0]; } }] });
    assert.deepEqual(deck.images(), [LONG]);
    assert.equal(squash(deck.text('box')), 'New words. Before after');
  });
}

test('Slides server fallback also places an equation once when reads lag', async () => {
  const deck = await run({ lagMs: 3000, failMathJax: () => true, boxes: [box(eq(LONG))] });
  assert.equal(deck.images().length, 1);
});

test('Slides gives up on a permanently stale document instead of looping', async () => {
  const deck = await run({ lagMs: Infinity, boxes: [box(eq(LONG))] });
  assert.equal(deck.images().length, 1);
  assert.ok(deck.calls.filter(c => c.name === 'replaceEquations').length <= 6);
});

test('Slides retries a skipped equation even when another one fails MathJax', async () => {
  const deck = await run({ failMathJax: source => source === 'bad', boxes: [box(eq('bad'), 'bad'), box(`Before ${eq(LONG)}`)],
    edits: [{ at: 900, edit: state => { state.boxes[1].cells[0] = 'New ' + state.boxes[1].cells[0]; } }] });
  assert.ok(deck.images().includes(LONG));
  assert.equal(squash(deck.text('box')), 'New Before');
});
