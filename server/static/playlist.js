(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PhotoDeck = factory();
}(this, function () {
  'use strict';
  function Deck(items, random) {
    this.items = items.slice();
    this.random = random || Math.random;
    this.queue = [];
    this.history = [];
    this.cursor = -1;
  }
  Deck.prototype.fill = function () {
    if (this.queue.length || !this.items.length) return;
    this.queue = this.items.slice();
    for (var i = this.queue.length - 1; i > 0; i--) {
      var j = Math.floor(this.random() * (i + 1));
      var swap = this.queue[i]; this.queue[i] = this.queue[j]; this.queue[j] = swap;
    }
    var last = this.history[this.history.length - 1];
    if (this.queue.length > 1 && last && this.queue[0].id === last.id) {
      var first = this.queue[0]; this.queue[0] = this.queue[1]; this.queue[1] = first;
    }
  };
  Deck.prototype.peek = function () {
    if (this.cursor < this.history.length - 1) return this.history[this.cursor + 1];
    this.fill();
    return this.queue[0] || null;
  };
  Deck.prototype.next = function () {
    if (this.cursor < this.history.length - 1) return this.history[++this.cursor];
    this.fill();
    var item = this.queue.shift();
    if (!item) return null;
    this.history.push(item);
    if (this.history.length > 256) this.history.shift();
    this.cursor = this.history.length - 1;
    return item;
  };
  Deck.prototype.previous = function () {
    if (this.cursor > 0) this.cursor--;
    return this.history[this.cursor] || null;
  };
  return Deck;
}));
