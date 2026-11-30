/* Record trip: the device's motion sensors and GPS, summarized every 10 seconds, stored on the device, rated after
   the trip and exported as a file. The engine holds the summary math; docs/record-trips.md holds the design. */

  /* ---------- Storage ----------
     A six-hour trip is about 2,160 summaries, too many for localStorage, so trips go to IndexedDB. The database
     holds two stores: trips, one record for each trip, and rows, the summaries, keyed by trip and time. */
  var tripDbOpen = null;
  function tripDb() {
    if (tripDbOpen) return tripDbOpen;
    tripDbOpen = new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('no IndexedDB')); return; }
      var rq;
      try { rq = window.indexedDB.open('gulf-almanac', 1); } catch (e) { reject(e); return; }
      rq.onupgradeneeded = function () {
        var d = rq.result;
        if (!d.objectStoreNames.contains('trips')) d.createObjectStore('trips', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('rows')) d.createObjectStore('rows', { keyPath: ['trip', 't'] });
      };
      rq.onsuccess = function () { resolve(rq.result); };
      rq.onerror = function () { reject(rq.error); };
    });
    tripDbOpen.catch(function () { tripDbOpen = null; });   /* a later call tries again */
    return tripDbOpen;
  }
  /* Runs fn(tx) in one transaction on the named stores. Resolves with the result of the request fn returns, once
     the transaction completes. */
  function tripTx(stores, mode, fn) {
    return tripDb().then(function (d) {
      return new Promise(function (resolve, reject) {
        var tx = d.transaction(stores, mode), rq = fn(tx);
        tx.oncomplete = function () { resolve(rq ? rq.result : undefined); };
        tx.onerror = tx.onabort = function () { reject(tx.error); };
      });
    });
  }
  function rowRange(id) { return window.IDBKeyRange.bound([id, -Infinity], [id, Infinity]); }
  function saveTrip(trip) { return tripTx(['trips'], 'readwrite', function (tx) { return tx.objectStore('trips').put(trip); }); }
  function saveRow(row, trip) {
    return tripTx(['trips', 'rows'], 'readwrite', function (tx) { tx.objectStore('rows').put(row); return tx.objectStore('trips').put(trip); });
  }
  function readTrip(id) { return tripTx(['trips'], 'readonly', function (tx) { return tx.objectStore('trips').get(id); }); }
  function readTrips() { return tripTx(['trips'], 'readonly', function (tx) { return tx.objectStore('trips').getAll(); }); }
  function readRows(id) { return tripTx(['rows'], 'readonly', function (tx) { return tx.objectStore('rows').getAll(rowRange(id)); }); }
  function dropTrip(id) {
    return tripTx(['trips', 'rows'], 'readwrite', function (tx) { tx.objectStore('rows').delete(rowRange(id)); return tx.objectStore('trips').delete(id); });
  }

  /* ---------- The recorder ----------
     phase is idle, asking (for the sensors and position), on, or paused (while the page is hidden). A window is
     the 10 seconds a summary covers. The page drops the window under way when it pauses or stops, so every
     stored summary covers a full window. */
  var WIN_MS = E.MOTION.windowMs;
  /* An event this long after the last one means the page was stopped, as when the screen locks before the page
     hears that it is hidden. The window under way is then dropped and a gap marked. */
  var GAP_MS = 3000;
  /* At the start, the page waits this long for a first motion reading before it says the device has none. */
  var MOTION_WAIT_MS = 3000;
  var rec = {
    phase: 'idle', ask: null, trip: null, meter: null, win: 0, seen: 0, fixes: [], prev: null, last: null,
    trace: [], lastMotion: 0, lastFix: null, fixErr: null, watch: null, timer: null, traceTimer: null,
    wake: null, wakeFailed: false, pausedFrom: 0, confirm: false, saveFailed: false, note: null
  };

  function onMotion(e) {
    var a = e.acceleration, g = e.accelerationIncludingGravity, r = e.rotationRate;
    var s = {
      t: window.performance ? window.performance.now() : Date.now(),
      a: a && a.x != null ? [a.x, a.y, a.z] : null,
      ag: g && g.x != null ? [g.x, g.y, g.z] : null,
      /* rotationRate turns alpha about the z axis, beta about x and gamma about y. */
      r: r && r.alpha != null ? [r.beta, r.gamma, r.alpha] : null
    };
    if (s.a) rec.lastMotion = Date.now();
    if (rec.phase !== 'on') return;
    roll(Date.now());
    var v = rec.meter.add(s);
    if (v != null) rec.trace.push({ t: s.t, v: v });
  }
  function onFix(p) {
    var c = p.coords;
    rec.lastFix = { t: Date.now(), lat: c.latitude, lon: c.longitude, acc: c.accuracy, speed: c.speed, heading: c.heading };
    rec.fixErr = null;
    if (rec.phase === 'on') { roll(Date.now()); rec.fixes.push(rec.lastFix); }
    if (rec.ask && rec.ask.position) rec.ask.position('ok');
  }
  function onFixError(e) {
    rec.fixErr = e.code === 1 ? 'denied' : 'nofix';
    if (rec.ask && rec.ask.position) rec.ask.position(rec.fixErr);
  }

  /* Closes every window that has ended by now. A long silence first drops the window under way and marks a gap. */
  function roll(now) {
    if (now - rec.seen > GAP_MS) markGap(rec.win, now);
    rec.seen = now;
    while (now >= rec.win + WIN_MS) closeWindow();
  }
  function markGap(from, to) {
    rec.trip.gaps.push({ from: from, to: to });
    rec.meter.restart(); rec.fixes = []; rec.trace = []; rec.prev = null;
    rec.win = to;
    saveTrip(rec.trip).catch(saveFailed);
  }

  function round(v, k) { return v == null || !isFinite(v) ? null : Math.round(v * k) / k; }
  /* A direction in whole degrees, 0 to 359. */
  function deg(v) { return v == null || !isFinite(v) ? null : Math.round(v) % 360; }
  /* The forecast at a position and time: the wind and chop that the map gives there, from the nearest water cell
     within 1.5 nautical miles, as on the Now screen. null off the map or without a forecast. */
  function tripCond(lat, lon, t) {
    var x = mapX(lon), y = mapY(lat);
    if (!(x >= 0 && y >= 0 && x <= MAP.w && y <= MAP.h)) return null;
    var w = hereWater({ x: x, y: y });
    return w ? condAt(w.x, w.y, w.w, t) : null;
  }
  /* One summary. The score, level and comfortable speed are what the route's rule predicts for the forecast,
     the GPS course and the boat speed the trip started with. They are empty while at rest. */
  function tripRow(t0, m, f, cruise) {
    var sog = f ? round(f.sog, 10) : null;
    var row = {
      t: t0, lat: f ? round(f.lat, 1e6) : null, lon: f ? round(f.lon, 1e6) : null, acc: f ? round(f.acc, 1) : null,
      sog: sog, cog: f ? deg(f.cog) : null,
      n: m.n, vrms: round(m.vrms, 1000), vpeak: round(m.vpeak, 1000), hits: m.hits, tilt: round(m.tilt, 100), tiltPeriod: round(m.tiltPeriod, 100),
      mode: E.tripMode(sog),
      wind: null, windFrom: null, chop: null, flow: null, flowToward: null, score: null, level: null, comfortSpeed: null
    };
    var c = f ? tripCond(f.lat, f.lon, t0 + WIN_MS / 2) : null;
    if (!c) return row;
    row.wind = round(c.wind.kn, 10); row.windFrom = deg(c.wind.from); row.chop = round(c.chop.h, 100);
    if (c.flow) { row.flow = round(c.flow.kn, 100); row.flowToward = deg(c.flow.toward); }
    if (row.mode === 'underway' && f.cog != null && cruise != null) {
      var s = E.scoreCond(f.cog, { h: c.chop.h, from: c.wind.from, breaking: c.chop.breaking, dry: c.chop.dry }, cruise);
      row.score = round(s.score, 1000); row.level = s.level; row.comfortSpeed = round(s.v, 10);
    }
    return row;
  }
  /* Stores the summary of the window that has ended. The trip's distance adds the run between neighboring
     summaries that are both underway, so the drift of the GPS at rest adds nothing. */
  function closeWindow() {
    var t0 = rec.win, trip = rec.trip, row = tripRow(t0, rec.meter.take(), E.fixSummary(rec.fixes), trip.speed), p = rec.prev;
    rec.fixes = []; rec.win = t0 + WIN_MS;
    if (p && p.mode === 'underway' && row.mode === 'underway' && p.lat != null && row.lat != null) trip.nm = round(trip.nm + E.fixNm(p, row), 1000);
    rec.prev = row; rec.last = row;
    trip.rows++; trip.end = rec.win;
    row.trip = trip.id;
    saveRow(row, trip).then(function () { rec.saveFailed = false; }, saveFailed);
  }
  function saveFailed() { rec.saveFailed = true; renderRecLive(); }

  /* ---------- Starting and stopping ---------- */

  /* The first tap asks for the motion sensors, then for the position. iOS lets a page ask for the motion sensors
     only from a tap, so that request comes first. Without either, the page explains what is missing and does not
     record. A position allowed but with no fix yet does not stop the start: the GPS lamp shows it. */
  function startTrip() {
    if (rec.phase !== 'idle') return;
    var DM = window.DeviceMotionEvent;
    var why = !window.indexedDB ? 'This browser cannot store a trip, so the page does not record.' :
      !navigator.geolocation ? 'This browser gives no position, so the page does not record.' :
      !DM ? 'This browser gives no motion readings, so the page does not record.' : null;
    if (why) { refuse(why); return; }
    var ask = rec.ask = { step: 'motion' };
    rec.phase = 'asking'; rec.note = null; rec.lastMotion = 0; rec.lastFix = null; rec.fixErr = null;
    window.addEventListener('devicemotion', onMotion);
    var motion;
    try { motion = typeof DM.requestPermission === 'function' ? DM.requestPermission() : Promise.resolve('granted'); }
    catch (e) { motion = Promise.resolve('denied'); }
    renderRec();
    function live() { if (rec.ask !== ask) throw 'cancelled'; }
    motion.then(function (answer) {
      live();
      if (answer !== 'granted') throw 'motion';
      return waitForMotion(ask);
    }, function () { live(); throw 'motion'; }).then(function () {
      live();
      ask.step = 'position'; renderRec();
      return new Promise(function (resolve) {
        ask.position = resolve;
        rec.watch = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
      });
    }).then(function (answer) {
      live();
      if (answer === 'denied') throw 'position';
      return tripDb();
    }).then(function () { live(); begin(); }, function (e) {
      if (e === 'cancelled' || rec.ask !== ask) return;
      endRec();
      refuse(e === 'motion' ? 'This device did not share its motion sensors, so the page does not record. To share them, open the page again, select Record trip, and allow motion when the device asks.' :
        e === 'nomotion' ? 'This device gives no motion readings, so the page does not record. Record on a phone fixed to the boat.' :
        e === 'position' ? 'This device did not share its position, so the page does not record. To share it, allow location for this page in the device’s settings.' :
        'This browser cannot store a trip, so the page does not record.');
    });
  }
  function waitForMotion(ask) {
    var from = Date.now();
    return new Promise(function (resolve, reject) {
      (function look() {
        if (rec.ask !== ask) { reject('cancelled'); return; }
        if (rec.lastMotion) { resolve(); return; }
        if (Date.now() - from > MOTION_WAIT_MS) { reject('nomotion'); return; }
        setTimeout(look, 100);
      })();
    });
  }
  function refuse(text) { rec.phase = 'idle'; rec.note = { text: text, alert: true }; renderRec(); }

  function begin() {
    var t = Date.now();
    rec.ask = null; rec.phase = 'on'; rec.confirm = false; rec.saveFailed = false;
    rec.trip = { id: 'trip-' + t, start: t, end: t, speed: state.limits.speed, version: DATA.version || null, gaps: [], rows: 0, nm: 0,
      underway: null, rest: null, cause: null };
    rec.meter = E.motionMeter(); rec.win = t; rec.seen = t; rec.fixes = []; rec.trace = []; rec.prev = null; rec.last = null;
    saveTrip(rec.trip).catch(saveFailed);
    rec.timer = setInterval(function () { if (rec.phase === 'on') { roll(Date.now()); renderRecLive(); } }, 1000);
    rec.traceTimer = setInterval(drawTrace, 250);
    wakeOn();
    renderRec();
  }

  /* Ends the sensors, the timers and the screen lock. */
  function endRec() {
    window.removeEventListener('devicemotion', onMotion);
    if (rec.watch != null) navigator.geolocation.clearWatch(rec.watch);
    clearInterval(rec.timer); clearInterval(rec.traceTimer);
    if (rec.wake) rec.wake.release().catch(function () { /* already released */ });
    rec.watch = null; rec.timer = null; rec.traceTimer = null; rec.wake = null; rec.ask = null;
    rec.phase = 'idle'; rec.confirm = false;
  }

  /* Stop drops the window under way, which is shorter than 10 seconds, and asks for the ratings. */
  function stopTrip() {
    var trip = rec.trip;
    endRec();
    rec.trip = null;
    if (!trip.rows) {
      dropTrip(trip.id).catch(function () { /* nothing to remove */ });
      rec.note = { text: 'The trip was shorter than 10 seconds, so the page kept nothing.' };
    } else {
      saveTrip(trip).catch(saveFailed);
      rec.note = { text: 'Trip saved: ' + tripWords(trip) + '. Tables lists it under Trips, with Export.', until: Date.now() + 2 * MIN };
      openRate(trip);
    }
    renderRec(); renderTrips();
  }
  function cancelStart() { endRec(); rec.note = null; renderRec(); }

  /* The page pauses while it is hidden: it drops the window under way and marks a gap from that window's start to
     the return. The screen lock lapses while the page is hidden, so the page asks for it again on return. */
  function recVisibility() {
    var shown = document.visibilityState === 'visible';
    if (rec.phase === 'on' && !shown) {
      rec.phase = 'paused'; rec.pausedFrom = rec.win;
      rec.meter.restart(); rec.fixes = []; rec.trace = []; rec.prev = null;
    } else if (rec.phase === 'paused' && shown) {
      var now = Date.now();
      rec.phase = 'on'; rec.seen = now;
      rec.trip.gaps.push({ from: rec.pausedFrom, to: now });
      rec.win = now;
      saveTrip(rec.trip).catch(saveFailed);
      wakeOn(); renderRec();
    } else if (rec.phase === 'on' && shown) {
      wakeOn();
    }
  }

  /* A screen wake lock keeps the screen on while the page records. The browser may drop it while the page stays
     visible, so the release asks again, and so does every return to a visible page. A refused request sets
     wakeFailed, which the bar shows, and is not repeated: only a granted lock can be released. */
  function wakeOn() {
    if (rec.wake || document.visibilityState !== 'visible') return;
    if (!navigator.wakeLock) { rec.wakeFailed = true; return; }
    navigator.wakeLock.request('screen').then(function (w) {
      if (rec.phase !== 'on') { w.release(); return; }
      rec.wake = w; rec.wakeFailed = false;
      w.addEventListener('release', function () {
        if (rec.wake !== w) return;
        rec.wake = null;
        if (rec.phase === 'on') wakeOn();
      });
      renderRecLive();
    }, function () { rec.wakeFailed = true; renderRecLive(); });
  }

  /* ---------- The recording bar on the Now screen ---------- */

  function clock(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    return Math.floor(s / 3600) + ':' + E.pad2(Math.floor(s / 60) % 60) + ':' + E.pad2(s % 60);
  }
  /* A trip in words: its time from start to end, the time the page was paused, and its distance underway. */
  function tripWords(trip) {
    var paused = (trip.gaps || []).reduce(function (s, g) { return s + (g.to - g.from); }, 0);
    return E.fmtDuration(trip.end - trip.start) + (paused >= MIN ? ', paused ' + E.fmtDuration(paused) : '') + ', ' + (trip.nm || 0).toFixed(1) + ' nm underway';
  }

  /* The button beside Here, now, and the bar under the position line. The bar's parts are drawn once for each
     phase, and renderRecLive updates their text, so a tap on a button never meets a button just replaced. */
  function renderRec() {
    var btn = $('recStart'), bar = $('recBar'), ph = rec.phase;
    btn.textContent = ph === 'idle' ? 'Record trip' : ph === 'asking' ? 'Cancel' : 'Stop';
    btn.setAttribute('aria-pressed', ph === 'on' || ph === 'paused' ? 'true' : 'false');
    var note = rec.note && (!rec.note.until || rec.note.until > Date.now()) ? rec.note : null;
    if (ph === 'idle') {
      bar.hidden = !note;
      bar.className = 'recbar';
      bar.innerHTML = note ? '<p class="recline"><span class="pip ' + (note.alert ? 'alert' : 'on') + '" aria-hidden="true"></span><span>' + esc(note.text) + '</span></p>' : '';
      return;
    }
    bar.hidden = false;
    if (ph === 'asking') {
      bar.className = 'recbar';
      bar.innerHTML = '<p class="recline"><span class="pip busy" aria-hidden="true"></span><span>' +
        (rec.ask && rec.ask.step === 'position' ? 'Asking for the device’s position.' : 'Asking for the device’s motion sensors.') + '</span></p>';
      return;
    }
    bar.className = 'recbar on';
    bar.innerHTML = '<div class="recrow">' +
      '<span class="recclock"><span class="pip on" aria-hidden="true"></span><b id="recClock"></b></span>' +
      '<span class="reclamp"><span class="pip" id="recMotionPip" aria-hidden="true"></span><span id="recMotion"></span></span>' +
      '<span class="reclamp"><span class="pip" id="recGpsPip" aria-hidden="true"></span><span id="recGps"></span></span>' +
      '<div class="rectrace" id="recTrace"></div></div>' +
      '<p class="small" id="recNote"></p>' +
      '<div class="recask" id="recAsk" hidden><span>Stop recording?</span><button type="button" data-act="rec-stop">Stop</button><button type="button" data-act="rec-keep">Keep recording</button></div>';
    renderRecLive(); drawTrace();
  }

  function renderRecLive() {
    if (rec.phase !== 'on' || !$('recClock')) return;
    var now = Date.now(), f = rec.lastFix, last = rec.last;
    $('recClock').textContent = clock(now - rec.trip.start);
    var moving = now - rec.lastMotion < 2000;
    $('recMotionPip').className = 'pip ' + (moving ? 'on' : 'alert');
    $('recMotion').textContent = moving ? 'Motion' : 'No motion readings';
    var gps = f && now - f.t < 15000, good = gps && f.acc > 0 && f.acc <= 50;
    $('recGpsPip').className = 'pip ' + (good ? 'on' : gps ? 'busy' : 'alert');
    $('recGps').textContent = gps ? 'GPS' + (f.acc > 0 ? ', within ' + Math.round(f.acc) + ' m' : '') :
      rec.fixErr === 'denied' ? 'Position not shared' : 'No GPS fix';
    var notes = [(last && last.mode ? (last.mode === 'underway' ? 'Underway, ' : 'At rest, ') + last.sog.toFixed(1) + ' kn. ' : '') +
      rec.trip.rows + (rec.trip.rows === 1 ? ' summary stored.' : ' summaries stored.'), 'Keep this page open. Recording stops when the screen locks.'];
    if (rec.wakeFailed) notes.push('This browser cannot keep the screen on, so turn off Auto-Lock while you record.');
    if (rec.saveFailed) notes.push('The device could not store the last summary.');
    $('recNote').textContent = notes.join(' ');
    $('recNote').className = 'small' + (rec.saveFailed ? ' alert' : '');
    $('recAsk').hidden = !rec.confirm;
  }

  /* The vertical force over the last 10 seconds, from 0 to 1 g, with the hit level dashed. The level's label sits in
     a margin at the left, clear of the newest readings at the right. */
  function drawTrace() {
    var el = $('recTrace'), now = window.performance ? window.performance.now() : Date.now();
    rec.trace = rec.trace.filter(function (q) { return now - q.t <= WIN_MS; });
    if (rec.phase !== 'on' || !el || state.screen !== 'now') return;
    var full = Math.floor(el.clientWidth), KEY = 34, W = full - KEY, H = 30, top = 1;
    if (!(W > 20)) return;
    var pts = [], peak = 0, step = Math.max(1, Math.floor(rec.trace.length / (W / 2)));
    function y(v) { return (H - 1 - Math.min(1, v) * (H - 1 - top)).toFixed(1); }
    for (var i = 0; i < rec.trace.length; i += step) {
      var q = rec.trace[i], v = q.v;
      for (var j = i + 1; j < Math.min(rec.trace.length, i + step); j++) v = Math.max(v, rec.trace[j].v);
      pts.push((KEY + (1 - (now - q.t) / WIN_MS) * W).toFixed(1) + ' ' + y(v));
      peak = Math.max(peak, v);
    }
    var label = 'Vertical force over the last 10 seconds' + (pts.length ? ': highest ' + peak.toFixed(2) + ' g.' : ': no readings.');
    el.innerHTML = '<svg width="' + full + '" height="' + H + '" viewBox="0 0 ' + full + ' ' + H + '" role="img" aria-label="' + label + '">' +
      '<line class="rc-base" x1="' + KEY + '" y1="' + (H - 0.5) + '" x2="' + full + '" y2="' + (H - 0.5) + '"/>' +
      '<line class="rc-hit" x1="' + KEY + '" y1="' + y(E.MOTION.hitG) + '" x2="' + full + '" y2="' + y(E.MOTION.hitG) + '"/>' +
      '<text class="rc-key" x="' + (KEY - 5) + '" y="' + (+y(E.MOTION.hitG) + 3.5) + '" text-anchor="end">' + E.MOTION.hitG + ' g</text>' +
      (pts.length > 1 ? '<polyline class="rc-line" points="' + pts.join(' ') + '"/>' : '') + '</svg>';
  }

  /* ---------- Ratings ----------
     After a trip the owner rates it underway and at rest, on the route's five comfort levels, and names the worst
     of it. Each may be skipped. Ratings are stored as level numbers, 0 for Easy to 4 for Very rough. */
  var CAUSES = [['ride out', 'Ride out'], ['ride home', 'Ride home'], ['rolling', 'Rolling'], ['wash', 'Wash']];
  var rating = null;   /* { id, underway, rest, cause } while the sheet is open */
  function openRate(trip) {
    rating = { id: trip.id, underway: trip.underway, rest: trip.rest, cause: trip.cause };
    $('rateLede').textContent = 'Trip of ' + E.fmtDay(trip.start) + ', ' + E.fmtTime(trip.start) + ' to ' + E.fmtTime(trip.end) + '. ' +
      'Rate how the boat felt, on the levels the route uses.';
    renderRate();
    openSheet('rateSheet');
  }
  function renderRate() {
    var gs = $('rateSheet').querySelectorAll('.rategroup');
    for (var i = 0; i < gs.length; i++) {
      var key = gs[i].getAttribute('data-rate'), cur = rating[key];
      gs[i].innerHTML = (key === 'cause' ? CAUSES : E.COMFORT.names.map(function (n, k) { return [k, n]; })).map(function (o) {
        return '<button type="button" data-v="' + o[0] + '" aria-pressed="' + (cur === o[0] ? 'true' : 'false') + '">' +
          (key === 'cause' ? '' : '<i class="lvb lvb' + o[0] + '" aria-hidden="true"></i>') + o[1] + '</button>';
      }).join('');
    }
  }
  function saveRate() {
    var r = rating;
    rating = null;
    closeSheet('rateSheet');
    if (!r) return;
    delete tripFiles[r.id];   /* a file built before carries the old ratings */
    readTrip(r.id).then(function (trip) {
      if (!trip) return;
      trip.underway = r.underway; trip.rest = r.rest; trip.cause = r.cause;
      return saveTrip(trip);
    }).then(renderTrips, function () { tripNote = 'The device could not store the ratings.'; renderTrips(); });
  }

  /* ---------- Trips, behind the Tables button ---------- */

  var tripConfirm = null;   /* the trip whose Delete button now asks for confirmation */
  var tripNote = null;      /* a line under the list, after an export or a failed store */
  var tripFiles = {};       /* export files already built, by trip */

  function ratingWords(trip) {
    var names = E.COMFORT.names, out = [];
    if (trip.underway != null) out.push('underway ' + names[trip.underway]);
    if (trip.rest != null) out.push('at rest ' + names[trip.rest]);
    if (trip.cause) out.push('worst: ' + trip.cause);
    if (!out.length) return 'Not rated';
    var s = out.join(', ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  function renderTrips() {
    var el = $('trips'), head = '<h3 class="stage"><span class="idx">07</span>Trips</h3>';
    var note = tripNote ? '<p class="small">' + esc(tripNote) + '</p>' : '';
    if (!window.indexedDB) { el.innerHTML = head + '<p class="small">This browser cannot store trips.</p>'; return; }
    readTrips().then(function (list) {
      list.sort(function (p, q) { return q.start - p.start; });
      if (!list.length) {
        el.innerHTML = head + '<p class="small">No trips yet. Record trip, on the Now screen, records one.</p>' + note;
        return;
      }
      el.innerHTML = head + '<ul class="triplist">' + list.map(function (trip) {
        var live = rec.trip && rec.trip.id === trip.id, id = esc(trip.id), acts;
        if (live) acts = '<span class="tripstate">Recording</span>';
        else if (tripConfirm === trip.id) acts = '<span class="ask">Delete this trip?</span><button type="button" data-act="trip-delete-yes" data-trip="' + id + '">Delete</button>' +
          '<button type="button" data-act="trip-delete-no" data-trip="' + id + '">Keep</button>';
        else acts = '<button type="button" data-act="trip-rate" data-trip="' + id + '">Rate</button><button type="button" data-act="trip-export" data-trip="' + id + '">Export</button>' +
          '<button type="button" data-act="trip-delete" data-trip="' + id + '">Delete</button>';
        return '<li><div class="tripfacts"><b>' + E.fmtDay(trip.start) + ', ' + E.fmtTime(trip.start) + '</b><span>' + esc(tripWords(trip)) + '. ' +
          trip.rows + (trip.rows === 1 ? ' summary.' : ' summaries.') + '</span><span>' + esc(ratingWords(trip)) + '.</span></div><div class="tripacts">' + acts + '</div></li>';
      }).join('') + '</ul><p class="small">Each trip stays on this device until you export it. Export gives one JSON file with every summary.</p>' + note;
    }, function () { el.innerHTML = head + '<p class="small">This browser cannot open its store of trips.</p>'; });
  }

  /* One trip as a JSON file: its start and end, the gaps, the ratings, the boat speed from Limits, the page's
     version, and the summaries. Times are milliseconds since 1970 UTC. */
  function tripFile(id) {
    return Promise.all([readTrip(id), readRows(id)]).then(function (res) {
      var trip = res[0], rows = res[1];
      if (!trip) throw new Error('no trip');
      var out = {
        format: 'gulf-trip-1', version: trip.version, start: trip.start, end: trip.end, gaps: trip.gaps,
        ratings: { underway: trip.underway, rest: trip.rest, cause: trip.cause }, levels: E.COMFORT.names,
        boatSpeed: trip.speed, windowMs: WIN_MS, hitG: E.MOTION.hitG, underwayKn: E.MOTION.underwayKn,
        units: {
          t: 'ms since 1970 UTC, start of the 10 s', lat: 'degrees', lon: 'degrees', acc: 'm', sog: 'kn', cog: 'degrees true',
          n: 'motion samples', vrms: 'g', vpeak: 'g', hits: 'peaks over hitG', tilt: 'degrees/s', tiltPeriod: 's',
          wind: 'kn', windFrom: 'degrees true', chop: 'm', flow: 'kn', flowToward: 'degrees true', score: 'm', level: 'index in levels', comfortSpeed: 'kn'
        },
        summaries: rows.map(function (r) { var o = {}; for (var k in r) if (k !== 'trip') o[k] = r[k]; return o; })
      };
      var p = E.parts(trip.start), name = 'gulf-trip-' + E.isoDate(trip.start) + '-' + E.pad2(p.H) + E.pad2(p.M) + '.json';
      return new File([JSON.stringify(out)], name, { type: 'application/json' });
    });
  }

  /* Export goes through the share sheet, with a download link where the browser cannot share a file. Safari
     shares only from a tap, and reading the trip takes a moment, so when the share is refused, the file is kept
     ready and the next tap on Export shares it at once. */
  function exportTrip(id) {
    if (tripNote) { tripNote = null; renderTrips(); }
    if (tripFiles[id]) { shareFile(tripFiles[id]); return; }
    tripFile(id).then(function (file) { tripFiles[id] = file; shareFile(file); },
      function () { tripNote = 'The page could not read this trip.'; renderTrips(); });
  }
  function shareFile(file) {
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file] }).catch(function (e) {
        if (e && e.name === 'NotAllowedError') { tripNote = 'The file is ready. Select Export again to share it.'; renderTrips(); }
      });
      return;
    }
    var a = document.createElement('a'), url = URL.createObjectURL(file);
    a.href = url; a.download = file.name; a.hidden = true;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 1000);
    tripNote = 'The browser saved ' + file.name + ' to its downloads.';
    renderTrips();
  }

  /* ---------- Wiring ---------- */

  function wireTrips() {
    $('recStart').addEventListener('click', function () {
      if (rec.phase === 'idle') startTrip();
      else if (rec.phase === 'asking') cancelStart();
      else { rec.confirm = !rec.confirm; renderRecLive(); }
    });
    $('recBar').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-act]') : null, act = b && b.getAttribute('data-act');
      if (act === 'rec-stop') stopTrip();
      else if (act === 'rec-keep') { rec.confirm = false; renderRecLive(); }
    });
    $('rateSheet').addEventListener('click', function (e) {
      if (e.target === this) { rating = null; closeSheet('rateSheet'); return; }
      var b = e.target.closest ? e.target.closest('.rategroup button') : null;
      if (!b || !rating) return;
      var key = b.parentNode.getAttribute('data-rate'), raw = b.getAttribute('data-v'), v = key === 'cause' ? raw : +raw;
      rating[key] = rating[key] === v ? null : v;
      renderRate();
    });
    $('rateForm').addEventListener('submit', function (e) { e.preventDefault(); saveRate(); });
    $('rateSkip').addEventListener('click', function () { rating = null; closeSheet('rateSheet'); });
    $('trips').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-act]') : null;
      if (!b) return;
      var act = b.getAttribute('data-act'), id = b.getAttribute('data-trip');
      if (act === 'trip-export') exportTrip(id);
      else if (act === 'trip-rate') readTrip(id).then(function (trip) { if (trip) openRate(trip); });
      else if (act === 'trip-delete') { tripConfirm = id; renderTrips(); }
      else if (act === 'trip-delete-no') { tripConfirm = null; renderTrips(); }
      else if (act === 'trip-delete-yes') {
        tripConfirm = null; delete tripFiles[id];
        dropTrip(id).then(renderTrips, function () { tripNote = 'The device could not delete the trip.'; renderTrips(); });
      }
    });
    document.addEventListener('visibilitychange', recVisibility);
    /* A saved trip's note lapses after two minutes. */
    setInterval(function () { if (rec.phase === 'idle' && rec.note && rec.note.until && rec.note.until <= Date.now()) { rec.note = null; renderRec(); } }, 15000);
    renderRec();
  }
