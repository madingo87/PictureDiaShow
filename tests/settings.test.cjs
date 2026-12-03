const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../server/static/settings.js'), 'utf8');

function settingsPage() {
  const elements = new Map(), writes = [], intervals = [];
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      id, hidden: false, disabled: false, checked: false, value: '', children: [],
      parentNode: { classList: { toggle() {} } }, listeners: {},
      addEventListener(name, fn) { this.listeners[name] = fn; },
      appendChild(child) { this.children.push(child); },
      fire(name) { this.listeners[name]?.({ preventDefault() {} }); },
      set textContent(value) { this.text = value; this.children = []; },
      get textContent() { return this.text || ''; }
    });
    return elements.get(id);
  }
  const saved = { folder: '', recursive: true, delay: 3, show_path: true, revision: 'one' };
  let unavailable = false;
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  const api = async (url, method, data) => {
    if (url === '/api/settings' && method === 'PUT') {
      writes.push(clone(data));
      if (data.revision !== saved.revision) throw new Error('Die Einstellungen wurden inzwischen geändert. Bitte neu laden.');
      Object.assign(saved, data, { revision: saved.revision + '-saved' });
      return clone(saved);
    }
    if (url === '/api/settings') return clone(saved);
    if (url === '/api/status') return {
      settings: clone(saved), display_root: '//NAS/SSD/Bilder', total: 3,
      library: { scanning: false, error: null, warning: null }
    };
    if (url.startsWith('/api/folders')) {
      const current = decodeURIComponent(url.split('path=')[1]);
      if (unavailable && current) throw new Error('Ordner nicht erreichbar.');
      return { path: current, parent: current ? '.' : null,
        display_path: '//NAS/SSD/Bilder' + (current ? '/' + current : ''),
        folders: current ? [] : [{ name: 'Urlaub ä', path: 'Urlaub ä' }] };
    }
    if (url === '/api/library/refresh') return {};
    throw new Error('Unexpected request: ' + url);
  };
  vm.runInNewContext(source, {
    document: { getElementById: element, createElement: id => element('created-' + id + '-' + Math.random()) },
    window: { PhotoAPI: api, addEventListener() {}, confirm: () => true },
    setInterval(fn) { intervals.push(fn); }, console, Promise
  });
  return {
    el: element, writes, saved,
    async flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); },
    setUnavailable(value) { unavailable = value; },
    async status() { intervals.forEach(fn => fn()); await this.flush(); }
  };
}

test('phone settings load defaults and browsing alone does not save', async () => {
  const p = settingsPage(); await p.flush();
  assert.equal(p.el('settings-fields').disabled, false);
  assert.equal(p.el('show-path').checked, true);
  assert.equal(p.el('delay').value, '3');
  assert.equal(p.el('selected-folder').textContent, '//NAS/SSD/Bilder');
  p.el('folder-list').children[0].children[0].fire('click'); await p.flush();
  assert.equal(p.el('browse-path').textContent, '//NAS/SSD/Bilder/Urlaub ä');
  assert.equal(p.el('selected-folder').textContent, '//NAS/SSD/Bilder');
  assert.equal(p.writes.length, 0);
});

test('selecting a folder and saving sends one shared revisioned configuration', async () => {
  const p = settingsPage(); await p.flush();
  p.el('folder-list').children[0].children[0].fire('click'); await p.flush();
  p.el('select-folder').fire('click');
  p.el('show-path').checked = false; p.el('delay').value = '10';
  p.el('settings-form').fire('submit'); await p.flush();
  assert.deepEqual(p.writes[0], { folder: 'Urlaub ä', recursive: true, delay: 10, show_path: false, revision: 'one' });
  assert.equal(p.saved.folder, 'Urlaub ä');
  assert.match(p.el('save-status').textContent, /Gespeichert/);
  assert.equal(p.el('settings-fields').disabled, false);
  assert.equal(p.el('save').disabled, false);
});

test('a concurrent edit reports a conflict and preserves the unsaved form', async () => {
  const p = settingsPage(); await p.flush();
  p.el('delay').value = '7'; p.el('delay').fire('change');
  p.saved.revision = 'another-phone';
  await p.status();
  assert.match(p.el('save-status').textContent, /anderer Stelle/);
  assert.equal(p.el('delay').value, '7');
  p.el('settings-form').fire('submit'); await p.flush();
  assert.match(p.el('save-status').textContent, /neu laden/);
  assert.equal(p.el('save').disabled, false);
  assert.equal(p.saved.delay, 3);
});

test('a removed saved folder can recover by browsing back to the root', async () => {
  const p = settingsPage(); await p.flush();
  p.setUnavailable(true); p.saved.folder = 'removed';
  p.el('reload-settings').fire('click'); await p.flush();
  assert.match(p.el('folder-message').textContent, /nicht erreichbar/);
  assert.equal(p.el('folder-up').disabled, false);
  p.el('folder-up').fire('click'); await p.flush();
  p.el('select-folder').fire('click');
  p.el('settings-form').fire('submit'); await p.flush();
  assert.equal(p.saved.folder, '');
  assert.match(p.el('save-status').textContent, /Gespeichert/);
});
