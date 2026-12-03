const test = require('node:test');
const assert = require('node:assert/strict');
const Deck = require('../server/static/playlist.js');

test('every cycle contains every photo exactly once, with no boundary repeat', () => {
  const items = Array.from({ length: 19 }, (_, id) => ({ id }));
  const deck = new Deck(items);
  let last;
  for (let cycle = 0; cycle < 100; cycle++) {
    const seen = new Set();
    for (let i = 0; i < items.length; i++) {
      const peeked = deck.peek();
      const item = deck.next();
      assert.equal(item, peeked);
      if (i === 0 && last !== undefined) assert.notEqual(item.id, last);
      assert.ok(!seen.has(item.id));
      seen.add(item.id); last = item.id;
    }
    assert.equal(seen.size, items.length);
  }
  assert.ok(deck.history.length <= 256, 'history stays bounded during long playback');
});

test('previous and next retrace history without consuming a new shuffle item', () => {
  const deck = new Deck([{ id: 'a' }, { id: 'b' }, { id: 'c' }], () => .5);
  const first = deck.next();
  const second = deck.next();
  const upcoming = deck.peek();
  assert.equal(deck.previous(), first);
  assert.equal(deck.peek(), second);
  assert.equal(deck.next(), second);
  assert.equal(deck.next(), upcoming);
});

test('empty and single-photo collections remain usable', () => {
  const empty = new Deck([]);
  assert.equal(empty.next(), null);
  assert.equal(empty.previous(), null);
  const single = new Deck([{ id: 1 }]);
  assert.equal(single.next().id, 1);
  assert.equal(single.next().id, 1);
  assert.equal(single.previous().id, 1);
});
