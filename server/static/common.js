(function (root) {
  'use strict';
  // XMLHttpRequest works on the TV's older browser and has a bounded timeout.
  root.PhotoAPI = function (path, method, data) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open(method || 'GET', path, true);
      xhr.timeout = 12000;
      xhr.setRequestHeader('Accept', 'application/json');
      if (data !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.onload = function () {
        var result;
        try { result = JSON.parse(xhr.responseText); }
        catch (error) { reject(new Error('Ungültige Serverantwort.')); return; }
        if (xhr.status >= 200 && xhr.status < 300) resolve(result);
        else {
          var problem = new Error(result.error || 'Anfrage fehlgeschlagen.');
          problem.status = xhr.status;
          reject(problem);
        }
      };
      xhr.onerror = xhr.ontimeout = function () {
        reject(new Error('Server nicht erreichbar. Verbindung zum Raspberry Pi prüfen.'));
      };
      xhr.send(data === undefined ? null : JSON.stringify(data));
    });
  };
}(window));
