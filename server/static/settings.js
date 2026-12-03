(function () {
  'use strict';
  var api = window.PhotoAPI;
  function el(id) { return document.getElementById(id); }
  var settings, displayRoot = '', browsePath = '', browseParent = null, browseToken = 0;
  var dirty = false, saving = false, browsing = false;

  function feedback(message, kind) {
    el('save-status').textContent = message;
    el('save-status').className = kind || '';
  }
  function selectedLabel() {
    return displayRoot + (settings && settings.folder ? '/' + settings.folder : '');
  }
  function preview() {
    el('path-preview').textContent = selectedLabel() + '/Foto.jpg';
    el('path-preview').parentNode.classList.toggle('is-off', !el('show-path').checked);
  }
  function markDirty() {
    dirty = true;
    feedback('Noch nicht gespeichert.');
    preview();
  }
  function browse(path) {
    var token = ++browseToken;
    browsing = true;
    el('select-folder').disabled = true;
    el('folder-up').disabled = true;
    el('folder-message').textContent = 'Ordner werden geladen …';
    el('folder-list').textContent = '';
    api('/api/folders?path=' + encodeURIComponent(path)).then(function (result) {
      if (token !== browseToken) return;
      browsePath = result.path;
      browseParent = result.parent;
      displayRoot = result.display_path.slice(0, result.display_path.length - (result.path ? result.path.length + 1 : 0));
      el('browse-path').textContent = result.display_path;
      el('folder-up').disabled = browseParent === null;
      el('select-folder').disabled = false;
      el('folder-message').textContent = result.folders.length ? '' : 'Keine weiteren Unterordner.';
      result.folders.forEach(function (folder) {
        var li = document.createElement('li');
        var button = document.createElement('button');
        button.type = 'button'; button.textContent = folder.name;
        button.addEventListener('click', function () { browse(folder.path); });
        li.appendChild(button); el('folder-list').appendChild(li);
      });
      el('selected-folder').textContent = selectedLabel();
      preview();
      browsing = false;
    }).catch(function (error) {
      if (token !== browseToken) return;
      browsing = false;
      el('browse-path').textContent = path || displayRoot;
      el('folder-message').textContent = error.message;
      // Root is always a recovery destination, even if a saved folder disappeared.
      browseParent = path ? '' : null;
      el('folder-up').disabled = browseParent === null;
    });
  }
  function load() {
    if (saving) return;
    el('settings-fields').disabled = true;
    el('save').disabled = true;
    api('/api/settings').then(function (result) {
      settings = result;
      el('delay').value = String(result.delay);
      el('recursive').checked = result.recursive;
      el('show-path').checked = result.show_path;
      el('settings-fields').disabled = false;
      el('save').disabled = false;
      el('load-error').hidden = true;
      dirty = false;
      feedback('Gespeicherte Einstellungen geladen.');
      el('selected-folder').textContent = selectedLabel();
      preview();
      browse(result.folder);
    }).catch(function (error) {
      el('load-error').hidden = false;
      el('load-error').textContent = error.message + ' Mit „Einstellungen neu laden“ erneut versuchen.';
      feedback('Einstellungen konnten nicht geladen werden.', 'error');
    });
  }
  function status() {
    api('/api/status').then(function (result) {
      displayRoot = result.display_root;
      var library = result.library;
      el('library-status').textContent = library.scanning ? 'Bilder werden eingelesen …' :
        library.error || (result.total + ' Bilder in der aktuellen Auswahl.' + (library.warning ? ' ' + library.warning : ''));
      el('refresh-library').disabled = library.scanning;
      if (settings) { el('selected-folder').textContent = selectedLabel(); preview(); }
      if (settings && result.settings.revision !== settings.revision && !saving) {
        feedback('Einstellungen wurden an anderer Stelle geändert. Bitte neu laden.', 'error');
      }
    }).catch(function (error) { el('library-status').textContent = error.message; });
  }
  el('folder-up').addEventListener('click', function () { if (browseParent !== null) browse(browseParent === '.' ? '' : browseParent); });
  el('select-folder').addEventListener('click', function () {
    if (browsing || !settings) return;
    settings.folder = browsePath;
    el('selected-folder').textContent = selectedLabel();
    markDirty();
  });
  ['delay', 'recursive', 'show-path'].forEach(function (id) { el(id).addEventListener('change', markDirty); });
  el('settings-form').addEventListener('submit', function (event) {
    event.preventDefault();
    if (!settings || saving) return;
    saving = true;
    el('save').disabled = true;
    el('settings-fields').disabled = true;
    feedback('Wird gespeichert …');
    api('/api/settings', 'PUT', {
      folder: settings.folder, recursive: el('recursive').checked,
      delay: Number(el('delay').value), show_path: el('show-path').checked, revision: settings.revision
    }).then(function (result) {
      settings = result; dirty = false;
      feedback('Gespeichert. Die laufende Diashow übernimmt die Änderung.', 'success');
      status();
    }).catch(function (error) { feedback(error.message, 'error'); })
      .then(function () { saving = false; el('save').disabled = false; el('settings-fields').disabled = false; });
  });
  el('reload-settings').addEventListener('click', function () {
    if (!dirty || window.confirm('Ungespeicherte Änderungen verwerfen?')) load();
  });
  el('refresh-library').addEventListener('click', function () {
    el('refresh-library').disabled = true;
    api('/api/library/refresh', 'POST', {}).then(status).catch(function (error) {
      el('library-status').textContent = error.message; el('refresh-library').disabled = false;
    });
  });
  window.addEventListener('beforeunload', function (event) {
    if (dirty) { event.preventDefault(); event.returnValue = ''; }
  });
  load(); status();
  setInterval(status, 5000);
}());
