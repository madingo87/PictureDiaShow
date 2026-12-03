(function () {
  'use strict';
  var api = window.PhotoAPI;
  function el(id) { return document.getElementById(id); }
  var settings, deck, current, generation = null, libraryEpoch = 0, imageEpoch = 0;
  var timer = null, controlsTimer, toastTimer, paused = false, busy = false, waiting = true;
  var polling = false, loadingLibrary = false, offline = false, blocked = false;
  var failed = {}, preloaded = null, total = 0, lastRecovery = 0;

  function message(text, retry) {
    el('message-text').textContent = text;
    el('retry').hidden = !retry;
    el('message').hidden = false;
  }
  function clearTimer() { clearTimeout(timer); timer = null; }
  function schedule() {
    clearTimer();
    if (!paused && !waiting && !offline && !blocked && !busy && current && settings && !document.hidden) {
      timer = setTimeout(function () { advance(false); }, settings.delay * 1000);
    }
  }
  function updatePath() {
    el('image-path').textContent = current ? current.path : '';
    el('image-path').hidden = !!settings && !settings.show_path;
  }
  function showControls() {
    el('controls').classList.remove('is-hidden');
    clearTimeout(controlsTimer);
    controlsTimer = setTimeout(function () {
      if (!el('controls').contains(document.activeElement)) el('controls').classList.add('is-hidden');
    }, 5000);
  }
  function toast(text) {
    el('toast').textContent = text; el('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el('toast').hidden = true; }, 5000);
  }
  function loadImage(item) {
    return new Promise(function (resolve, reject) {
      var image = new Image();
      var timeout = setTimeout(function () { finish(false); }, 12000);
      function finish(ok) {
        clearTimeout(timeout); image.onload = null; image.onerror = null;
        if (ok) resolve(image);
        else { image.src = ''; reject(new Error('Bild konnte nicht geladen werden.')); }
      }
      image.onload = function () { finish(true); };
      image.onerror = function () { finish(false); };
      image.src = item.url;
    });
  }
  function preloadNext() {
    if (!deck) return;
    var item = deck.peek();
    if (!item || failed[item.id]) { preloaded = null; return; }
    if (preloaded && preloaded.id === item.id && preloaded.url === item.url) return;
    // Catch immediately so a failed prefetch never creates an unhandled rejection.
    preloaded = { id: item.id, url: item.url, promise: loadImage(item).catch(function () { return null; }) };
  }
  function advance(backwards) {
    if (!deck || !deck.items.length || busy || waiting) return;
    clearTimer(); busy = true;
    var token = ++imageEpoch, attempts = 0;
    function attempt() {
      if (token !== imageEpoch) return;
      var item = null;
      while (attempts < deck.items.length) {
        item = backwards && attempts === 0 ? deck.previous() : deck.next();
        attempts++;
        if (item && !failed[item.id]) break;
        item = null;
      }
      if (!item) {
        busy = false; blocked = true;
        message('Keine Bilder konnten geladen werden. NAS-Verbindung und Bilddateien prüfen.', true);
        return;
      }
      var promise = preloaded && preloaded.id === item.id && preloaded.url === item.url ? preloaded.promise : loadImage(item);
      preloaded = null;
      Promise.resolve(promise).then(function (image) {
        if (token !== imageEpoch) return;
        if (!image) throw new Error('Bild konnte nicht geladen werden.');
        image.id = 'photo'; image.className = 'photo'; image.alt = item.path;
        el('stage').replaceChild(image, el('photo'));
        current = item; busy = false; blocked = false;
        el('message').hidden = true;
        el('counter').textContent = total + (total === 1 ? ' Bild' : ' Bilder');
        updatePath(); preloadNext(); schedule();
      }).catch(function () {
        if (token !== imageEpoch) return;
        failed[item.id] = true;
        toast('Ein Bild wurde übersprungen.');
        attempt();
      });
    }
    attempt();
  }
  function loadLibrary(snapshot) {
    var token = libraryEpoch, items = [];
    loadingLibrary = true;
    function page(offset) {
      return api('/api/library?generation=' + encodeURIComponent(snapshot.generation) + '&offset=' + offset + '&limit=500').then(function (result) {
        if (token !== libraryEpoch) return;
        if (result.scanning) return;
        if (result.error) throw new Error(result.error);
        items = items.concat(result.items);
        if (items.length < result.total) return page(items.length);
        total = items.length;
        deck = new window.PhotoDeck(items);
        waiting = false;
        if (total) { advance(false); if (result.warning) toast(result.warning); }
        else message('Keine JPEG- oder PNG-Bilder gefunden. Bitte den Bilderordner in den Einstellungen wählen.', true);
      });
    }
    page(0).catch(function (error) {
      if (token === libraryEpoch) message(error.message, true);
    }).then(function () { if (token === libraryEpoch) loadingLibrary = false; });
  }
  function recover() {
    lastRecovery = Date.now();
    return api('/api/library/refresh', 'POST', {}).then(function () {
      // The next status poll installs the new library generation.
      poll();
    });
  }
  function poll() {
    if (polling) return;
    polling = true;
    api('/api/status').then(function (result) {
      var wasOffline = offline;
      offline = false;
      var delayChanged = !settings || settings.delay !== result.settings.delay;
      settings = result.settings;
      updatePath();
      var library = result.library;
      if (generation !== library.generation) {
        generation = library.generation; libraryEpoch++; imageEpoch++;
        clearTimer(); deck = null; failed = {}; preloaded = null;
        waiting = true; busy = false; blocked = false; loadingLibrary = false;
      }
      if (library.scanning) message('Bilder werden eingelesen …', false);
      else if (library.error) {
        message(library.error, true);
        if (Date.now() - lastRecovery > 10000) recover().catch(function () {});
      } else if (!deck && !loadingLibrary) loadLibrary(library);
      else if (wasOffline && current && !waiting && !blocked) {
        el('message').hidden = true; schedule();
      } else if (delayChanged) schedule();
      if (wasOffline && blocked) recover().catch(function () {});
    }).catch(function (error) {
      offline = true; clearTimer(); message(error.message, true);
    }).then(function () { polling = false; });
  }
  el('pause').addEventListener('click', function () {
    paused = !paused;
    el('pause').textContent = paused ? 'Fortsetzen' : 'Pause';
    el('pause').setAttribute('aria-pressed', String(paused));
    el('paused-label').hidden = !paused;
    if (paused) clearTimer(); else schedule();
    showControls();
  });
  el('previous').addEventListener('click', function () { advance(true); showControls(); });
  el('next').addEventListener('click', function () { advance(false); showControls(); });
  el('retry').addEventListener('click', function () {
    message('Verbindung und Bilder werden geprüft …', false);
    recover().catch(function (error) { message(error.message, true); });
  });
  var target = document.documentElement;
  var fullscreen = target.requestFullscreen || target.webkitRequestFullscreen || target.webkitRequestFullScreen;
  el('fullscreen').addEventListener('click', function () {
    if (!fullscreen) { toast('Bitte die Vollbildansicht im Browser-Menü aktivieren.'); return; }
    try {
      var promise = fullscreen.call(target);
      if (promise && promise.catch) promise.catch(function () { toast('Bitte die Vollbildansicht im Browser-Menü aktivieren.'); });
    } catch (error) { toast('Bitte die Vollbildansicht im Browser-Menü aktivieren.'); }
  });
  ['mousemove', 'touchstart', 'focusin', 'keydown'].forEach(function (name) { document.addEventListener(name, showControls); });
  document.addEventListener('keydown', function (event) {
    if (event.target.tagName === 'BUTTON' || event.target.tagName === 'A') return;
    if (event.key === 'ArrowRight') { event.preventDefault(); advance(false); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); advance(true); }
    if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); el('pause').click(); }
  });
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) clearTimer();
    else { poll(); schedule(); }
  });
  poll(); setInterval(poll, 1000); showControls();
}());
