/* FEEDER APP v15 — fonctions du firmware V3.21 :
 *  version du distributeur, journal des repas, alertes (repas raté ou manqué, programmation terminée, pile de l'horloge,
 *  redémarrage anormal), heure UTC + fuseau (heure d'été automatique), mise à jour du firmware par Bluetooth,
 *  blocage du code PIN après 5 erreurs.
 * Les nouvelles trames du distributeur (0x47, 0x4B, 0x4C, 0x4D, 0x61, 0x63, 0x65) sont lues ICI et ne passent jamais
 * par lotus-ble.js (qui ne les connaît pas). Avec un firmware ≤ V3.20, l'app marche comme la v14.
 */
(function () {
  'use strict';
  var app = window.feederBle;
  if (!app || !app.client) return;
  var c = app.client;
  var APP_VERSION = '15';
  var MEAL = { 0: 'Repas en cours', 1: 'Repas servi', 2: 'Repas servi en retard', 3: 'Repas RATÉ', 4: 'Repas manqué',
               5: 'Coupure pendant un repas', 6: 'Redémarrage anormal', 7: 'Programmation reçue', 8: 'Programmation annulée',
               9: "Heure perdue (pile de l'horloge)", 10: 'Firmware mis à jour', 11: 'Code remis à 1234', 12: 'Programmation terminée' };
  var ICON = { 0: 'hourglass_top', 1: 'check_circle', 2: 'schedule', 3: 'error', 4: 'event_busy', 5: 'power_off', 6: 'restart_alt',
               7: 'event_available', 8: 'event_busy', 9: 'battery_alert', 10: 'system_update', 11: 'pin', 12: 'inventory_2' };
  var FAIL = { 1: "capteur d'angle illisible", 2: 'carrousel bloqué (55° sans arrêt)', 3: 'verrou pas retenu après le mur',
               4: 'verrou sorti du logement', 5: 'jeu trop grand dans le logement', 6: 'sens du capteur inconnu',
               7: 'pas de blocage en fin de case', 8: 'carrousel bloqué', 9: 'case visée dépassée', 10: 'arrêté à la demande',
               254: 'cause inconnue', 255: 'rotation impossible à lancer' };
  var RESET = { 4: 'plantage', 5: 'chien de garde', 6: 'chien de garde', 7: 'chien de garde', 9: 'baisse de tension (alimentation)' };
  var IMPORTANT = { 3: 1, 4: 1, 5: 1, 6: 1, 9: 1, 12: 1 };

  // ------------------------------------------------------------------ trames
  var NEW_LEN = { 0x32: 17, 0x47: 12, 0x4B: 16, 0x4C: 4, 0x4D: 3, 0x61: 4, 0x63: 2, 0x65: 2 };
  var NEW_CMDS = [0x16, 0x17, 0x1B, 0x1C, 0x81, 0x60, 0x62, 0x64, 0x66];
  var waiters = [];             // { test(frame) → bool, resolve, reject, timer }
  var logBuf = null;            // entrées reçues pendant une lecture du journal
  var otaErr = null;
  var pinLock = { until: 0 };
  var fw = null;                // dernière trame 0x47 décodée (null = pas lue, { old: true } = firmware ≤ V3.20)

  function u32(b, i) { return ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3]; }
  function entryOf(f) {
    return { seq: (f[1] << 8) | f[2], kind: f[3], slot: f[4], at: u32(f, 5), due: u32(f, 9), code: f[13], pos: f[14], extra: f[15] };
  }
  function onFrame(f) {
    var op = f[0];
    if (op === 0x4B) {
      var e = entryOf(f);
      if (logBuf) logBuf.push(e); else onLiveEntry(e);
    } else if (op === 0x4D) {
      pinLock.until = Date.now() + ((f[1] << 8) | f[2]) * 1000;
    } else if (op === 0x63) {
      otaErr = f[1];
    }
    for (var i = 0; i < waiters.length; i++) {
      var w = waiters[i];
      if (w.test(f)) { waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(f); return; }
    }
  }
  function onUnsupported(op) {
    for (var i = 0; i < waiters.length; i++) {
      var w = waiters[i];
      if (w.cmd === op) { waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(null); return; }
    }
  }
  // les trames nouvelles sont prises avant le décodeur de lotus-ble.js (qui avalerait des octets au hasard)
  var origChunk = c.handleChunk.bind(c);
  c.handleChunk = function (chunk) {
    if (chunk && chunk.length) {
      var op = chunk[0];
      if (NEW_LEN[op] === chunk.length) { try { onFrame(chunk); } catch (x) {} return; }
      if (op === 0x20 && chunk.length === 2 && NEW_CMDS.indexOf(chunk[1]) >= 0) { onUnsupported(chunk[1]); return; }
    }
    origChunk(chunk);
  };
  function wait(cmd, test, ms) {
    return new Promise(function (res, rej) {
      var w = { cmd: cmd, test: test, resolve: res, reject: rej };
      w.timer = setTimeout(function () { var k = waiters.indexOf(w); if (k >= 0) waiters.splice(k, 1); rej(new Error('Pas de réponse du distributeur')); }, ms);
      waiters.push(w);
    });
  }
  function send(bytes) { return c.writeFrame(Uint8Array.from(bytes)); }
  function authed() { return c.state === 'authenticated'; }

  // ------------------------------------------------------------------ commandes
  function info() {
    if (!authed()) return Promise.resolve(null);
    var p = wait(0x17, function (f) { return f[0] === 0x47; }, 4000);
    return send([0x17]).then(function () { return p; }).then(function (f) {
      if (!f) return { old: true };
      return { maj: f[1], min: f[2], patch: f[3], flags: f[4], served: f[5], missed: f[6], slots: f[7], seq: (f[8] << 8) | f[9],
               reset: f[10], graceH: f[11], version: f[1] + '.' + f[2] + '.' + f[3] };
    });
  }
  function readLog(from) {
    if (!authed()) return Promise.reject(new Error('Non connecté'));
    logBuf = [];
    var p = wait(0x1B, function (f) { return f[0] === 0x4C; }, 8000);
    return send([0x1B, (from >> 8) & 255, from & 255]).then(function () { return p; })
      .then(function (f) { var l = logBuf || []; logBuf = null; return f ? l : null; },
            function (e) { logBuf = null; throw e; });
  }
  // fuseau : décalage d'hiver + règle d'heure d'été, vérifiée sur toute l'année avec l'heure du téléphone
  function tzRule() {
    var y = new Date().getFullYear();
    var jan = -new Date(y, 0, 1).getTimezoneOffset(), jul = -new Date(y, 6, 1).getTimezoneOffset();
    var cur = -new Date().getTimezoneOffset();
    if (jan === jul) return { std: cur, rule: 0 };
    if (jan > jul) return { std: cur, rule: 0 };                    // hémisphère sud : décalage actuel, remis à chaque connexion
    var std = jan, rule = (-new Date(Date.UTC(y, 2, 20, 12)).getTimezoneOffset() === jul) ? 2 : 1;
    function days(yy, m, d) { return Math.floor(Date.UTC(yy, m - 1, d) / 86400000); }
    function wd(d) { return ((d + 4) % 7 + 7) % 7; }
    function lastSun(yy, m) { var last = days(m === 12 ? yy + 1 : yy, m === 12 ? 1 : m + 1, 1) - 1; return last - wd(last); }
    function nthSun(yy, m, n) { var f = days(yy, m, 1); return f + (7 - wd(f)) % 7 + 7 * (n - 1); }
    function offAt(t) {                                              // même calcul que le firmware
      var o = std * 60, a, b;
      if (rule === 1) { a = lastSun(y, 3) * 86400 + 3600; b = lastSun(y, 10) * 86400 + 3600; }
      else { a = nthSun(y, 3, 2) * 86400 + 7200 - o; b = nthSun(y, 11, 1) * 86400 + 7200 - (o + 3600); }
      return (t >= a && t < b) ? o + 3600 : o;
    }
    var t0 = Date.UTC(y, 0, 1) / 1000;
    for (var k = 0; k < 365 * 4; k++) {                              // toutes les 6 h de l'année
      var t = t0 + k * 21600;
      if (offAt(t) !== -new Date(t * 1000).getTimezoneOffset() * 60) return { std: cur, rule: 0 };
    }
    return { std: std, rule: rule };
  }
  function sendTz() {
    var z = tzRule(), utc = Math.floor(Date.now() / 1000), s = z.std & 0xFFFF;
    return send([0x81, (utc >>> 24) & 255, (utc >>> 16) & 255, (utc >>> 8) & 255, utc & 255, (s >> 8) & 255, s & 255, z.rule]);
  }
  function ackClock() {
    var p = wait(0x1C, function (f) { return f[0] === 0x24 && f.length === 1; }, 4000);
    return send([0x1C]).then(function () { return p; });
  }

  // ------------------------------------------------------------------ mise en forme
  function esc(v) { return String(v).replace(/[&<>"']/g, function (ch) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]; }); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  // heures du distributeur = heure locale du distributeur (secondes « murales »)
  function when(t) {
    if (!t) return 'heure inconnue';
    var d = new Date(t * 1000), now = new Date(), today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000;
    var day = Math.floor(t / 86400), hm = pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
    if (day === today) return "aujourd'hui " + hm;
    if (day === today - 1) return 'hier ' + hm;
    return pad(d.getUTCDate()) + '/' + pad(d.getUTCMonth() + 1) + ' ' + hm;
  }
  function describe(e) {
    var t = MEAL[e.kind] || ('Événement ' + e.kind);
    var d = [];
    if (e.slot !== 255) d.push('repas ' + (e.slot + 1) + (e.due ? ' (prévu ' + when(e.due).replace("aujourd'hui ", '') + ')' : ''));
    if (e.kind === 2) d.push(e.extra >= 255 ? 'plus de 4 h de retard' : e.extra + ' min de retard');
    if (e.kind === 3) d.push(FAIL[e.code] || ('cause ' + e.code));
    if (e.kind === 4) d.push(e.extra === 1 ? 'un repas plus récent a été servi à sa place' : 'plus de ' + ((fw && fw.graceH) || 3) + ' h après l\'heure (courant coupé ou heure perdue)');
    if (e.kind === 5) d.push('rotation terminée au retour du courant');
    if (e.kind === 6) d.push(RESET[e.code] || ('raison ' + e.code));
    if (e.kind === 7) d.push(e.extra + ' repas');
    if (e.kind === 9) d.push('changer la pile CR2032 de l\'horloge');
    if (e.kind === 10) d.push('version ' + e.pos + '.' + e.code + '.' + e.extra);
    if (e.kind === 12) d.push('toutes les cases sont passées : recharger');
    if ((e.kind === 1 || e.kind === 2) && e.pos) d.push('case ' + e.pos);
    return { title: t, detail: d.join(' · ') };
  }
  function tone(k) { return k === 3 || k === 9 || k === 6 ? 'red' : k === 4 || k === 5 || k === 2 ? 'amber' : 'green'; }
  function rowHtml(e) {
    var x = describe(e), tn = tone(e.kind);
    var col = tn === 'red' ? 'bg-red-50 text-red-600' : tn === 'amber' ? 'bg-amber-50 text-amber-800' : 'bg-[#EAF1EA] text-[#26532B]';
    return '<div class="bg-white rounded-xl border border-[#ECEEE4] p-2.5 flex items-start gap-2.5">' +
      '<div class="w-8 h-8 rounded-full ' + col + ' flex items-center justify-center shrink-0"><span class="material-symbols-outlined text-[18px]">' + (ICON[e.kind] || 'info') + '</span></div>' +
      '<div class="min-w-0"><p class="text-[13px] font-bold text-[#1A1C19] leading-snug">' + esc(x.title) + '</p>' +
      '<p class="text-[11.5px] text-[#556056] leading-snug">' + esc(when(e.at)) + (x.detail ? ' · ' + esc(x.detail) : '') + '</p></div></div>';
  }

  // ------------------------------------------------------------------ fenêtre (même style que « Programmation du distributeur »)
  var sheet = null;
  function ensureSheet() {
    if (sheet) return sheet;
    var tpl = document.getElementById('devprog-modal');
    if (!tpl) return null;
    var wrap = document.createElement('div');
    wrap.innerHTML = tpl.outerHTML.replace(/devprog-/g, 'fp-');
    var m = wrap.firstElementChild;
    document.body.appendChild(m);
    sheet = { modal: m, panel: m.querySelector('#fp-panel'), body: m.querySelector('#fp-body'), title: m.querySelector('h3'),
              sub: m.querySelector('p'), icon: m.querySelector('.material-symbols-outlined'), done: m.querySelector('#fp-done'), onClose: null };
    sheet.sub.removeAttribute('data-device-name');
    function close() { closeSheet(); }
    m.querySelector('#fp-backdrop').addEventListener('click', close);
    m.querySelector('#fp-close').addEventListener('click', close);
    sheet.done.addEventListener('click', close);
    return sheet;
  }
  function openSheet(icon, title, sub, html, doneLabel, onClose) {
    var s = ensureSheet(); if (!s) return;
    s.icon.textContent = icon; s.title.textContent = title; s.sub.textContent = sub || ''; s.body.innerHTML = html;
    s.done.textContent = doneLabel || 'Fermer'; s.onClose = onClose || null;
    s.modal.classList.remove('hidden');
    setTimeout(function () { s.modal.classList.remove('opacity-0', 'pointer-events-none'); s.panel.classList.remove('translate-y-full'); }, 10);
  }
  function closeSheet() {
    if (!sheet || otaRunning) return;
    sheet.modal.classList.add('opacity-0', 'pointer-events-none'); sheet.panel.classList.add('translate-y-full');
    setTimeout(function () { sheet.modal.classList.add('hidden'); }, 300);
    var cb = sheet.onClose; sheet.onClose = null; if (cb) cb();
  }

  // ------------------------------------------------------------------ mémoire du téléphone (par distributeur)
  function devKey() { try { var d = JSON.parse(localStorage.getItem('trustedAddr') || 'null'); return d && d.deviceId ? d.deviceId : 'x'; } catch (e) { return 'x'; } }
  function load(k, def) { try { var v = JSON.parse(localStorage.getItem('fp_' + k + '_' + devKey()) || 'null'); return v == null ? def : v; } catch (e) { return def; } }
  function save(k, v) { try { localStorage.setItem('fp_' + k + '_' + devKey(), JSON.stringify(v)); } catch (e) {} }
  function mergeLog(list) {
    var all = load('log', []), seen = {};
    all.concat(list).forEach(function (e) { seen[e.seq] = e; });          // une entrée revue (repas terminé) remplace l'ancienne
    var out = Object.keys(seen).map(function (k) { return seen[k]; }).sort(function (a, b) { return a.seq - b.seq; });
    if (out.length > 60) out = out.slice(-60);
    save('log', out);
    return out;
  }
  function onLiveEntry(e) {
    var all = mergeLog([e]);
    if (journalOpen) renderJournal(all, false);
    if (IMPORTANT[e.kind] && e.kind !== 0) {
      save('ack', Math.max(load('ack', 0), e.seq));
      var x = describe(e);
      if (window.feederToast) window.feederToast(x.title, x.detail || '', e.kind === 12 ? 'inventory_2' : 'error', false);
    }
  }

  // ------------------------------------------------------------------ alertes à la connexion
  function showAlerts(list) {
    var nowWall = Date.now() / 1000 - new Date().getTimezoneOffset() * 60;       // heure locale « murale », comme le distributeur
    var ack = load('ack', 0), fresh = list.filter(function (e) {
      return e.seq > ack && IMPORTANT[e.kind] && (!e.at || nowWall - e.at < 7 * 86400);   // 7 derniers jours seulement
    });
    var html = '', red = false;
    if (fw && (fw.flags & 0x08)) {
      red = true;
      html += '<div class="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2.5 mb-3 leading-snug">' +
        "<b>Pile de l'horloge à changer.</b> À la dernière coupure de courant, le distributeur a perdu l'heure : les repas ont été suspendus jusqu'à la reconnexion. " +
        'Changez la pile CR2032 du distributeur, puis appuyez sur « Pile changée ».' +
        '<button type="button" id="fp-bat" class="mt-2 w-full h-10 rounded-xl bg-[#26532B] text-white text-sm font-semibold">Pile changée</button></div>';
    }
    if (fresh.length) {
      fresh.forEach(function (e) { if (e.kind === 3 || e.kind === 6 || e.kind === 9) red = true; });
      html += '<p class="text-[12px] text-[#556056] mb-2">Depuis votre dernière connexion :</p><div class="space-y-2">' + fresh.map(rowHtml).join('') + '</div>';
    }
    if (!html) return;
    openSheet(red ? 'warning' : 'notifications', 'À signaler', feederName(), html, 'J\'ai compris', function () {
      if (fresh.length) save('ack', fresh[fresh.length - 1].seq);
    });
    var b = document.getElementById('fp-bat');
    if (b) b.addEventListener('click', function () {
      b.disabled = true; b.textContent = 'Envoi…';
      ackClock().then(function () { fw.flags &= ~0x08; b.parentNode.innerHTML = "Alerte de la pile effacée. Merci !"; }, function () { b.disabled = false; b.textContent = 'Pile changée'; });
    });
  }
  function feederName() { return (window.feederState && window.feederState.name) || 'Lotus V7'; }

  // ------------------------------------------------------------------ journal
  var journalOpen = false;
  function renderJournal(all, loading) {
    if (!sheet) return;
    var html = '';
    if (loading) html += '<div class="flex flex-col items-center py-6 text-[#556056]"><span class="material-symbols-outlined text-[26px] animate-spin mb-1">autorenew</span><p class="text-[12px] font-semibold">Lecture du distributeur…</p></div>';
    if (fw && fw.slots) {
      var served = 0, missed = 0;
      for (var i = 0; i < fw.slots; i++) { if (fw.served & (1 << i)) served++; else if (fw.missed & (1 << i)) missed++; }
      html += '<div class="grid grid-cols-3 gap-2 mb-3">' +
        stat('Servis', served + ' / ' + fw.slots) + stat('Manqués', missed) + stat('À venir', fw.slots - served - missed) + '</div>';
      if (fw.flags & 0x10) html += '<p class="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mb-3 leading-snug"><b>Programmation terminée</b> : toutes les cases sont passées. Rechargez le distributeur (écran Recharge).</p>';
    }
    if (!all.length && !loading) html += '<p class="text-[12.5px] text-[#556056] text-center py-6">Aucun événement pour l\'instant.</p>';
    html += '<div class="space-y-2">' + all.slice().reverse().map(rowHtml).join('') + '</div>';
    if (fw && fw.old) html = '<p class="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 leading-snug">Ce distributeur a un firmware ancien (V3.20 ou avant) : il ne garde pas de journal. Mettez-le à jour (V3.21) pour voir l\'historique des repas.</p>';
    sheet.body.innerHTML = html;
  }
  function stat(l, v) { return '<div class="bg-white rounded-xl border border-[#ECEEE4] p-2.5"><p class="text-[10px] font-bold uppercase tracking-wider text-[#556056]">' + l + '</p><p class="text-[13px] font-bold text-[#1A1C19] mt-0.5 leading-snug">' + v + '</p></div>'; }
  function openJournal() {
    journalOpen = true;
    openSheet('history', 'Journal des repas', feederName(), '', 'Fermer', function () { journalOpen = false; });
    var all = load('log', []);
    if (!authed()) { renderJournal(all, false); sheet.body.insertAdjacentHTML('afterbegin', '<p class="text-[11.5px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 mb-3">Distributeur non connecté : dernière lecture connue.</p>'); return; }
    renderJournal(all, true);
    info().then(function (f) { if (f) fw = f; return fw && !fw.old ? readLog(0) : null; })
      .then(function (l) { if (l) all = mergeLog(l); if (l && l.length) save('ack', Math.max(load('ack', 0), l[l.length - 1].seq)); renderJournal(all, false); },
            function () { renderJournal(all, false); });
  }

  // ------------------------------------------------------------------ mise à jour du firmware
  var otaRunning = false, bundled = null;
  function cmpVer(a, b) { a = String(a).split('.').map(Number); b = String(b).split('.').map(Number); for (var i = 0; i < 3; i++) { var d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; }
  function loadManifest() {
    return fetch('firmware/manifest.json', { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
      .then(function (m) { bundled = m && m.version && m.file ? m : null; return bundled; });
  }
  var CRC_T = (function () { var t = new Uint32Array(256); for (var n = 0; n < 256; n++) { var k = n; for (var j = 0; j < 8; j++) k = k & 1 ? 0xEDB88320 ^ (k >>> 1) : k >>> 1; t[n] = k >>> 0; } return t; })();
  function crc32(b) { var crc = 0xFFFFFFFF; for (var i = 0; i < b.length; i++) crc = CRC_T[(crc ^ b[i]) & 255] ^ (crc >>> 8); return (crc ^ 0xFFFFFFFF) >>> 0; }
  var BEGIN_ERR = { 1: 'le distributeur est occupé (mouvement en cours) : réessayez dans un instant', 2: "pas de place pour la mise à jour dans ce distributeur (schéma de partition)", 3: 'code PIN non saisi', 4: 'mémoire du distributeur refusée', 5: 'trame incomplète' };
  var END_ERR = { 5: 'morceau perdu', 6: 'transfert incomplet', 7: 'données abîmées pendant le transfert (CRC)', 8: "le distributeur a refusé l'image (fichier qui n'est pas un firmware Lotus)", 9: 'annulée', 10: 'aucune mise à jour en cours' };
  function ota(bin, ver, progress) {
    var crc = crc32(bin), n = bin.length, v = String(ver).split('.').map(Number);
    otaErr = null;
    var p = wait(0x60, function (f) { return f[0] === 0x61; }, 8000);
    return send([0x60, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255, (crc >>> 24) & 255, (crc >>> 16) & 255, (crc >>> 8) & 255, crc & 255, v[0] || 0, v[1] || 0, v[2] || 0])
      .then(function () { return p; })
      .then(function (f) {
        if (!f) throw new Error('ce distributeur ne connaît pas la mise à jour par Bluetooth (firmware ≤ V3.20 : passer par le câble USB)');
        if (f[1] !== 0) throw new Error(BEGIN_ERR[f[1]] || ('refus ' + f[1]));
        var mtu = (f[2] << 8) | f[3], size = Math.max(16, Math.min(mtu - 3, 509) - 5), off = 0, t0 = Date.now();
        function next() {
          if (otaErr != null) return Promise.reject(new Error(END_ERR[otaErr] || ('erreur ' + otaErr)));
          if (!authed()) return Promise.reject(new Error('liaison Bluetooth perdue'));
          if (off >= n) return Promise.resolve();
          var len = Math.min(size, n - off), fr = new Uint8Array(5 + len);
          fr[0] = 0x62; fr[1] = (off >>> 24) & 255; fr[2] = (off >>> 16) & 255; fr[3] = (off >>> 8) & 255; fr[4] = off & 255;
          fr.set(bin.subarray(off, off + len), 5);
          return c.writeFrame(fr).then(function () { off += len; progress(off, n, Date.now() - t0); return next(); });
        }
        return next();
      })
      .then(function () {
        var q = wait(0x64, function (f) { return f[0] === 0x65; }, 20000);
        return send([0x64]).then(function () { return q; });
      })
      .then(function (f) { if (!f || f[1] !== 0) throw new Error(END_ERR[f && f[1]] || 'refusée'); return true; })
      .catch(function (e) { send([0x66]).catch(function () {}); throw e; });
  }
  function fmtDur(ms) { var s = Math.max(0, Math.round(ms / 1000)); return s >= 60 ? Math.floor(s / 60) + ' min ' + pad(s % 60) + ' s' : s + ' s'; }
  function openUpdate() {
    var html = '<div class="space-y-3">';
    var devV = fw && !fw.old ? fw.version : (fw && fw.old ? '3.20 ou plus ancien' : '—');
    html += '<div class="grid grid-cols-2 gap-2">' + stat('Distributeur', authed() ? 'V' + devV : 'non connecté') + stat('App FEEDER', 'v' + APP_VERSION + (bundled ? ' · firmware V' + bundled.version : '')) + '</div>';
    var canUpdate = authed() && bundled && fw && !fw.old && cmpVer(bundled.version, fw.version) > 0;
    if (!authed()) html += '<p class="text-[12.5px] text-[#556056] leading-snug">Connectez-vous au distributeur pour vérifier sa version.</p>';
    else if (fw && fw.old) html += '<p class="text-[12px] text-amber-800 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 leading-snug">Ce distributeur a un firmware ancien : la mise à jour par Bluetooth n\'existe qu\'à partir de la V3.21. Mettez-le à jour une fois par le câble USB.</p>';
    else if (!bundled) html += '<p class="text-[12.5px] text-[#556056] leading-snug">Le distributeur est à jour avec cette version de l\'app (aucun nouveau firmware inclus).</p>';
    else if (!canUpdate) html += '<div class="flex items-center gap-1.5 text-[12.5px] font-semibold text-emerald-700"><span class="material-symbols-outlined text-[16px]">check_circle</span>Le distributeur est à jour.</div>';
    else {
      html += '<p class="text-[12.5px] text-[#1A1C19] leading-snug"><b>Nouvelle version V' + esc(bundled.version) + '</b>' + (bundled.notes ? ' : ' + esc(bundled.notes) : '') + '</p>' +
        '<p class="text-[11.5px] text-[#556056] leading-snug">Durée : 1 à 4 minutes. Gardez le téléphone près du distributeur et l\'app ouverte. Les réglages, la programmation et le journal sont gardés. En cas de coupure, le distributeur garde sa version actuelle.</p>' +
        '<div id="fp-ota-bar" class="hidden"><div class="w-full h-2.5 rounded-full bg-[#ECEEE4] overflow-hidden"><div id="fp-ota-fill" style="height:100%;width:0%;background:#26532B;transition:width .2s"></div></div><p id="fp-ota-txt" class="text-[11.5px] text-[#556056] mt-1.5"></p></div>' +
        '<button type="button" id="fp-ota-go" class="w-full h-11 rounded-xl bg-[#26532B] text-white text-sm font-bold">Mettre à jour le distributeur</button>';
    }
    html += '</div>';
    openSheet('system_update', 'Mise à jour du distributeur', feederName(), html, 'Fermer');
    var go = document.getElementById('fp-ota-go');
    if (go) go.addEventListener('click', function () { startOta(go); });
  }
  function startOta(go) {
    var bar = document.getElementById('fp-ota-bar'), fill = document.getElementById('fp-ota-fill'), txt = document.getElementById('fp-ota-txt');
    go.disabled = true; go.textContent = 'Préparation…'; bar.classList.remove('hidden'); txt.textContent = 'Lecture du firmware…';
    otaRunning = true; setMotionLock(true);
    fetch('firmware/' + bundled.file, { cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error('fichier du firmware absent de l\'app'); return r.arrayBuffer(); })
      .then(function (buf) {
        var bin = new Uint8Array(buf);
        if (bundled.size && bin.length !== bundled.size) throw new Error('fichier du firmware abîmé (taille)');
        if (bundled.crc32 != null && crc32(bin) !== bundled.crc32) throw new Error('fichier du firmware abîmé (CRC)');
        go.textContent = 'Envoi en cours…';
        return ota(bin, bundled.version, function (done, total, ms) {
          var pc = Math.floor(done * 100 / total);
          fill.style.width = pc + '%';
          var left = done > 0 ? ms * (total - done) / done : 0;
          txt.textContent = pc + ' % · ' + Math.round(done / 1024) + ' / ' + Math.round(total / 1024) + ' Ko' + (done > total / 50 ? ' · reste ≈ ' + fmtDur(left) : '');
        });
      })
      .then(function () {
        fill.style.width = '100%';
        txt.textContent = 'Firmware reçu et vérifié. Le distributeur redémarre sur la nouvelle version…';
        go.textContent = 'Redémarrage…';
        otaRunning = false; setMotionLock(false);
        reconnectAfterUpdate(go, txt);
      }, function (e) {
        otaRunning = false; setMotionLock(false);
        txt.textContent = 'Mise à jour interrompue : ' + (e && e.message ? e.message : e) + '. Le distributeur garde sa version actuelle.';
        go.disabled = false; go.textContent = 'Réessayer';
      });
  }
  function reconnectAfterUpdate(go, txt) {
    var tries = 0;
    function attempt() {
      if (authed()) {
        info().then(function (f) {
          if (f) fw = f;
          if (f && !f.old && bundled && cmpVer(f.version, bundled.version) < 0)
            txt.textContent = 'Le distributeur est resté en V' + f.version + ' : la nouvelle version ne s\'est pas installée. Réessayez ; si cela recommence, contactez le support.';
          else txt.textContent = f && !f.old ? 'Mise à jour terminée : le distributeur est en V' + f.version + '.' : 'Reconnecté.';
          go.textContent = 'Terminé'; refreshItem();
        });
        return;
      }
      if (++tries > 8) { txt.textContent = 'Le distributeur a redémarré. Reconnectez-vous depuis l\'écran Connexion.'; go.textContent = 'Terminé'; return; }
      var dev = null; try { dev = JSON.parse(localStorage.getItem('trustedAddr') || 'null'); } catch (e) {}
      if (c.state === 'disconnected' && dev && typeof window.feederConnectDevice === 'function') window.feederConnectDevice(dev);
      setTimeout(attempt, 5000);
    }
    setTimeout(attempt, 6000);
  }
  // pendant la mise à jour, les boutons de mouvement sont grisés (le distributeur les refuserait)
  var MOTION_IDS = ['btn-refill-action', 'trap-save', 'srv-save', 'motor-save', 'btn-open-purge', 'sheet-btn-step', 'btn-reset-servo', 'btn-reset-carousel', 'send-sync-btn'];
  function setMotionLock(on) {
    MOTION_IDS.forEach(function (id) { var el = document.getElementById(id); if (el) { el.style.pointerEvents = on ? 'none' : ''; el.style.opacity = on ? '0.5' : ''; } });
  }

  // ------------------------------------------------------------------ éléments de l'écran Réglages
  var itemJournal = null, itemUpdate = null;
  function makeItem(id, icon, title, sub, onClick) {
    var ref = document.getElementById('btn-change-pin');
    if (!ref) return null;
    var el = ref.cloneNode(true);
    el.id = id;
    el.querySelector('.material-symbols-outlined').textContent = icon;
    var spans = el.querySelectorAll('.flex.flex-col span');
    spans[0].textContent = title; spans[1].textContent = sub;
    el.addEventListener('click', onClick);
    ref.parentNode.insertBefore(el, ref);
    return el;
  }
  function setSub(el, txt) { if (el) el.querySelectorAll('.flex.flex-col span')[1].textContent = txt; }
  function refreshItem() {
    if (!itemUpdate) return;
    if (!authed() || !fw) setSub(itemUpdate, 'Version du distributeur, mise à jour par Bluetooth');
    else if (fw.old) setSub(itemUpdate, 'Firmware ancien (≤ V3.20) : mise à jour par câble');
    else if (bundled && cmpVer(bundled.version, fw.version) > 0) setSub(itemUpdate, 'Mise à jour disponible : V' + bundled.version + ' (actuelle V' + fw.version + ')');
    else setSub(itemUpdate, 'Firmware V' + fw.version + ' — à jour');
  }
  function initUi() {
    itemJournal = makeItem('btn-meal-log', 'history', 'Journal des repas', 'Repas servis, en retard, ratés ou manqués', openJournal);
    itemUpdate = makeItem('btn-fw-update', 'system_update', 'Mise à jour du distributeur', 'Version du distributeur, mise à jour par Bluetooth', openUpdate);
    loadManifest().then(refreshItem);
  }

  // ------------------------------------------------------------------ téléphone de confiance : jeton aléatoire
  // Après un code PIN juste, le distributeur donne un jeton de 16 octets (0x16 → 0x32) gardé par le téléphone ; aux
  // connexions suivantes, ce jeton (0x15) remplace le code. Le distributeur V3.21 ne reconnaît plus l'adresse du
  // téléphone (elle peut être imitée) : sans jeton, le code est demandé.
  var curDev = null, viaToken = false;
  var origConnectTo = app.connectTo;
  app.connectTo = function (d) { curDev = d && d.deviceId; return origConnectTo.apply(this, arguments); };
  function tokKey() { return 'fp_tok_' + (curDev || devKey()); }
  function loadTok() { try { var v = JSON.parse(localStorage.getItem(tokKey()) || 'null'); return Array.isArray(v) && v.length === 16 ? v : null; } catch (e) { return null; } }
  function saveTok(t) { try { if (t) localStorage.setItem(tokKey(), JSON.stringify(t)); else localStorage.removeItem(tokKey()); } catch (e) {} }
  var origAuto = c.autoLogin.bind(c);
  c.autoLogin = function (ms) {
    var tok = loadTok();
    if (!tok || c.state !== 'connected') return origAuto(ms);
    return c.exec(Uint8Array.from([0x15].concat(tok)), [0x22, 0x23], 4000).then(function (ev) {
      if (ev && ev.type === 'authSuccess') {
        viaToken = true;
        c.setState('authenticated');
        c.syncTime().catch(function () {});
        return true;
      }
      saveTok(null);                                     // jeton oublié par le distributeur (code changé, atelier…)
      return origAuto(ms);
    }, function () { return origAuto(ms); });
  };
  function getToken() {
    var p = wait(0x16, function (f) { return f[0] === 0x32; }, 4000);
    return send([0x16]).then(function () { return p; }).then(function (f) { if (f) saveTok(Array.from(f.subarray(1, 17))); });
  }

  // ------------------------------------------------------------------ à chaque connexion
  var authSeq = 0;
  c.on('state', function (st) {
    if (st === 'authenticated') {
      var my = ++authSeq;
      var byToken = viaToken; viaToken = false;
      setTimeout(function () {
        if (my !== authSeq || !authed()) return;
        (byToken ? Promise.resolve() : getToken().catch(function () {})).then(info).then(function (f) {
          fw = f; refreshItem();
          if (!f || f.old) return null;
          var stored = load('log', []);                    // journal remis à zéro (atelier) : l'historique du téléphone repart aussi
          if (stored.length && f.seq < stored[stored.length - 1].seq) { save('log', []); save('ack', 0); }
          return sendTz().then(function () { return readLog(0); });
        }).then(function (l) {
          if (!l || my !== authSeq) return;
          showAlerts(mergeLog(l).filter(function (e) { return l.some(function (x) { return x.seq === e.seq; }); }));
        }).catch(function () {});
      }, 900);
    } else if (st === 'disconnected') {
      authSeq++; fw = null; refreshItem();
      for (var i = waiters.length - 1; i >= 0; i--) { clearTimeout(waiters[i].timer); waiters[i].reject(new Error('liaison Bluetooth perdue')); }
      waiters = [];
    }
  });

  window.feederPlus = {
    info: info, readLog: readLog, sendTz: sendTz, ota: ota, crc32: crc32, tzRule: tzRule,
    fw: function () { return fw; },
    pinLockMessage: function () {
      var s = Math.ceil((pinLock.until - Date.now()) / 1000);
      if (s <= 0) return null;
      return 'Trop de codes faux : nouvel essai possible dans ' + (s >= 60 ? Math.ceil(s / 60) + ' min' : s + ' s') + '.';
    },
    programSummary: function () {
      if (!fw || fw.old || !fw.slots) return null;
      var served = 0, missed = 0;
      for (var i = 0; i < fw.slots; i++) { if (fw.served & (1 << i)) served++; else if (fw.missed & (1 << i)) missed++; }
      return { served: served, missed: missed, total: fw.slots, done: !!(fw.flags & 0x10) };
    }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initUi); else initUi();
})();
