// Exercise the real slideshow script against a small deterministic browser model.
// These tests cover async settings/image races without requiring a TV or a browser install.
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const Deck = require('../server/static/playlist.js');
const source = fs.readFileSync(path.join(__dirname, '../server/static/slideshow.js'), 'utf8');

function viewer() {
  const elements = new Map(), events = {}, timeouts = new Map(), intervals = [];
  let serial = 0;
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, tagName: 'DIV', hidden: false, textContent: '', listeners: {},
      classList: { add() {}, remove() {} }, setAttribute() {}, contains() { return false; },
      addEventListener(name, fn) { this.listeners[name] = fn; },
      click() { this.listeners.click?.(); },
      replaceChild(image) { elements.set('photo', image); }
    });
    return elements.get(id);
  }
  const state = {
    settings: { delay: 3, folder: '', recursive: true, show_path: true, revision: 'one' },
    library: { generation: 'one', scanning: false, error: null },
    total: 3
  };
  let items = ['a', 'b', 'c'].map(id => ({ id, path: '//NAS/Photos/' + id + '.jpg', url: '/photo/' + id }));
  let failAPI = false, deferImages = false;
  const broken = new Set(), pendingImages = [], requests = [];
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  const api = async (url, method) => {
    requests.push({ url, method });
    if (failAPI) throw new Error('Server nicht erreichbar.');
    if (url === '/api/status') return clone(state);
    if (url.startsWith('/api/library?')) return {
      ...clone(state.library), total: items.length, items: clone(items), warning: null
    };
    if (url === '/api/library/refresh') {
      state.library.generation += '-refresh';
      return { generation: state.library.generation };
    }
    throw new Error('Unexpected request: ' + url);
  };
  function settleImage(image, url) {
    queueMicrotask(() => { if (broken.has(url)) image.onerror?.(); else image.onload?.(); });
  }
  class FakeImage {
    set src(url) {
      this.url = url;
      if (!url) return;
      if (deferImages) pendingImages.push([this, url]); else settleImage(this, url);
    }
    get src() { return this.url; }
  }
  const document = {
    hidden: false, activeElement: null, documentElement: {},
    getElementById: element,
    addEventListener(name, fn) { events[name] = fn; }
  };
  vm.runInNewContext(source, {
    window: { PhotoAPI: api, PhotoDeck: Deck }, document, Image: FakeImage,
    Promise, Date, console,
    setTimeout(fn, delay) { const id = ++serial; timeouts.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    setInterval(fn, delay) { intervals.push({ fn, delay }); }
  });
  return {
    el: element, state, document, events, broken, requests,
    async flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); },
    async poll() { intervals.find(t => t.delay === 1000).fn(); await this.flush(); },
    async tickSlide() {
      const entry = [...timeouts.entries()].find(([, timer]) => timer.delay === state.settings.delay * 1000);
      assert.ok(entry, 'a visible photo has a running slideshow timer');
      timeouts.delete(entry[0]); entry[1].fn(); await this.flush();
    },
    hasSlideTimer() { return [...timeouts.values()].some(t => t.delay === state.settings.delay * 1000); },
    setItems(newItems) { items = newItems; state.total = items.length; },
    setOffline(value) { failAPI = value; },
    setDeferred(value) { deferImages = value; },
    releaseImages() { pendingImages.splice(0).forEach(([image, url]) => settleImage(image, url)); }
  };
}

test('defaults show the matching NAS path and each displayed photo gets a timer', async () => {
  const v = viewer(); await v.flush();
  assert.equal(v.el('image-path').hidden, false);
  assert.equal(v.el('image-path').textContent, v.el('photo').alt);
  assert.match(v.el('photo').alt, /^\/\/NAS\/Photos\//);
  const first = v.el('photo').alt;
  await v.tickSlide();
  assert.notEqual(v.el('photo').alt, first);
  assert.equal(v.el('image-path').textContent, v.el('photo').alt);
});

test('phone settings hide the path live and delay changes preserve pause', async () => {
  const v = viewer(); await v.flush();
  v.el('pause').click();
  const before = v.el('photo');
  v.state.settings.show_path = false; v.state.settings.delay = 7;
  await v.poll();
  assert.equal(v.el('image-path').hidden, true);
  assert.equal(v.el('photo'), before, 'settings do not replace the current photo');
  assert.equal(v.hasSlideTimer(), false);
  v.el('pause').click();
  assert.equal(v.hasSlideTimer(), true);
  v.state.settings.show_path = true;
  await v.poll();
  assert.equal(v.el('image-path').hidden, false);
});

test('new folder becomes visible while pause remains in effect', async () => {
  const v = viewer(); await v.flush(); v.el('pause').click();
  v.setItems([{ id: 'new', path: '//NAS/Other/new.png', url: '/photo/new' }]);
  v.state.settings.folder = 'Other'; v.state.library.generation = 'two';
  await v.poll();
  assert.equal(v.el('photo').alt, '//NAS/Other/new.png');
  assert.equal(v.el('image-path').textContent, '//NAS/Other/new.png');
  assert.equal(v.hasSlideTimer(), false);
  assert.equal(v.el('paused-label').hidden, false);
});

test('late image responses from an old folder cannot replace the new photo', async () => {
  const v = viewer(); v.setDeferred(true); await v.flush();
  v.setItems([{ id: 'new', path: '//NAS/Other/new.jpg', url: '/photo/new' }]);
  v.state.library.generation = 'two'; v.setDeferred(false);
  await v.poll();
  assert.equal(v.el('photo').alt, '//NAS/Other/new.jpg');
  v.releaseImages(); await v.flush();
  assert.equal(v.el('photo').alt, '//NAS/Other/new.jpg');
});

test('all corrupt photos stop with retry instead of an unbounded loop', async () => {
  const v = viewer();
  ['/photo/a', '/photo/b', '/photo/c'].forEach(url => v.broken.add(url));
  await v.flush();
  assert.equal(v.el('retry').hidden, false);
  assert.match(v.el('message-text').textContent, /Keine Bilder/);
  assert.equal(v.hasSlideTimer(), false);
  v.broken.clear(); v.el('retry').click(); await v.flush(); await v.poll();
  assert.equal(v.el('message').hidden, true);
  assert.equal(v.hasSlideTimer(), true);
});

test('empty folder and source errors offer recovery without advancing stale photos', async () => {
  const v = viewer(); await v.flush();
  v.setItems([]); v.state.library.generation = 'empty';
  await v.poll();
  assert.match(v.el('message-text').textContent, /Keine JPEG/);
  assert.equal(v.hasSlideTimer(), false);
  v.state.library.error = 'NAS nicht erreichbar';
  await v.poll();
  assert.match(v.el('message-text').textContent, /NAS/);
  assert.equal(v.el('retry').hidden, false);
});

test('network loss preserves the picture and resumes after the server returns', async () => {
  const v = viewer(); await v.flush(); const photo = v.el('photo');
  v.setOffline(true); await v.poll();
  assert.equal(v.el('photo'), photo);
  assert.equal(v.el('retry').hidden, false);
  assert.equal(v.hasSlideTimer(), false);
  v.setOffline(false); await v.poll();
  assert.equal(v.el('message').hidden, true);
  assert.equal(v.hasSlideTimer(), true);
});

test('hidden browser tabs do not run the slideshow timer', async () => {
  const v = viewer(); await v.flush();
  v.document.hidden = true; v.events.visibilitychange();
  assert.equal(v.hasSlideTimer(), false);
  v.state.settings.delay = 7; await v.poll();
  assert.equal(v.hasSlideTimer(), false);
  v.document.hidden = false; v.events.visibilitychange(); await v.flush();
  assert.equal(v.hasSlideTimer(), true);
});
