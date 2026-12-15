/* bb-room-lens-ui.js — Room Lens as a tab inside Blue Bonnet.
 *
 * Builds the Room Lens interface into a panel element, using the BBRoom engine.
 * Same measurement surface as the standalone page, now a tab in the app. It
 * only measures and changes nothing about how the crossing works. CSS is scoped
 * under #roomLensPanel so it can't collide with the rest of the app, and it
 * uses the app's own theme tokens.
 *
 * Public API:
 *   BBRoomLensUI.init(panelElement)   // builds once, idempotent
 *   BBRoomLensUI.stop()               // stops any live capture (call on close)
 */
(function (g) {
  "use strict";

  var built = false;
  var fileIn, irIn, recBtn, tabBtn, statusEl, resultsEl;
  var lastReport = null;

  // ---- space library: label a reading, recognize it next time ----
  var LIB_KEY = "bb-room-spaces-v1";
  function loadLib() { try { var a = JSON.parse(localStorage.getItem(LIB_KEY)); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
  function saveLib(a) { try { localStorage.setItem(LIB_KEY, JSON.stringify(a)); } catch (e) {} }

  function surfacesOf(r) {
    var s = [];
    (r.reflections || []).forEach(function (x) { s.push(x.pathFt / 2); });
    (r.passiveReflections || []).forEach(function (x) { s.push(x.pathFt / 2); });
    return s;
  }
  function fingerprint(r) {
    var s = surfacesOf(r);
    return {
      rtLow: r.rt60.low, rtMid: r.rt60.mid, rtHigh: r.rt60.high, rtBB: r.rt60.broadband,
      drr: r.directToReverberantDb, c80: r.clarityC80Db,
      nearestFt: s.length ? Math.min.apply(null, s) : null,
      farthestFt: s.length ? Math.max.apply(null, s) : null,
      corr: (r.stereo && r.stereo.available && !r.stereo.silent) ? r.stereo.correlation : null,
      toneHz: r.tone ? r.tone.centroidHz : null
    };
  }
  // normalized distance over the features both readings share
  var SCALE = { rtLow: 2, rtMid: 2, rtHigh: 2, rtBB: 2, drr: 10, c80: 10, nearestFt: 20, farthestFt: 40, corr: 1, toneHz: 4000 };
  function fpDistance(a, b) {
    var sum = 0, n = 0;
    for (var k in SCALE) {
      if (a[k] != null && b[k] != null) { var d = (a[k] - b[k]) / SCALE[k]; sum += d * d; n++; }
    }
    return n >= 3 ? Math.sqrt(sum / n) : null;
  }
  function matchSpace(fp, lib) {
    var best = null;
    for (var i = 0; i < lib.length; i++) {
      var d = fpDistance(fp, lib[i].fp);
      if (d != null && (!best || d < best.dist)) best = { label: lib[i].label, dist: d };
    }
    if (!best) return null;
    best.closeness = best.dist < 0.4 ? "very close" : (best.dist < 0.8 ? "close" : (best.dist < 0.95 ? "a loose match" : "not close"));
    return best;
  }
  var capturing = false, activeStop = null;

  var CSS =
    '#roomLensPanel .bbroom-wrap{max-width:760px;margin:0 auto;}' +
    '#roomLensPanel header h1{font-size:24px;margin:0 0 4px;letter-spacing:-0.01em;}' +
    '#roomLensPanel header p{margin:0;color:var(--muted);font-size:15px;}' +
    '#roomLensPanel .intro{margin:18px 0 24px;color:var(--muted);font-size:14px;line-height:1.5;}' +
    '#roomLensPanel .actions{display:flex;gap:10px;flex-wrap:wrap;margin-bottom:10px;}' +
    '#roomLensPanel .actions button,#roomLensPanel label.file{font:inherit;font-size:15px;cursor:pointer;border-radius:12px;padding:13px 18px;border:1px solid var(--accent-line);background:var(--accent-soft);color:var(--text);transition:background .15s;}' +
    '#roomLensPanel .actions button.primary,#roomLensPanel label.file{background:var(--accent);color:var(--accent-ink);border-color:var(--accent);}' +
    '#roomLensPanel label.ir{background:var(--accent-soft);color:var(--text);border-color:var(--accent-line);}' +
    '#roomLensPanel .actions button:hover,#roomLensPanel label.file:hover{filter:brightness(1.05);}' +
    '#roomLensPanel .actions button:disabled{opacity:.45;cursor:default;}' +
    '#roomLensPanel input[type=file]{display:none;}' +
    '#roomLensPanel .hint{color:var(--dim);font-size:13px;margin:12px 2px 0;}' +
    '#roomLensPanel .status{min-height:22px;color:var(--muted);font-size:14px;margin:6px 2px 0;}' +
    '#roomLensPanel .results{margin-top:26px;display:none;}' +
    '#roomLensPanel .results.show{display:block;}' +
    '#roomLensPanel .card{background:var(--panel);border:1px solid var(--border);border-radius:16px;padding:20px;margin-bottom:14px;}' +
    '#roomLensPanel .card h2{margin:0 0 2px;font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);font-weight:600;}' +
    '#roomLensPanel .card .sub{color:var(--dim);font-size:13px;margin:0 0 14px;}' +
    '#roomLensPanel .big{font-size:40px;font-weight:600;letter-spacing:-0.02em;}' +
    '#roomLensPanel .big .unit{font-size:18px;color:var(--muted);font-weight:400;margin-left:4px;}' +
    '#roomLensPanel .bands{display:flex;gap:10px;margin-top:16px;flex-wrap:wrap;}' +
    '#roomLensPanel .band{flex:1;min-width:96px;background:var(--panel2);border-radius:12px;padding:12px 14px;}' +
    '#roomLensPanel .band .lbl{font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.05em;}' +
    '#roomLensPanel .band .val{font-size:22px;font-weight:600;margin-top:2px;}' +
    '#roomLensPanel .band .val.none{color:var(--dim);font-weight:400;}' +
    '#roomLensPanel .conf{display:inline-block;margin-top:14px;padding:5px 13px;border-radius:999px;font-size:13px;border:1px solid var(--border);}' +
    '#roomLensPanel .conf.solid{color:var(--accent);border-color:var(--accent-line);background:var(--accent-soft);}' +
    '#roomLensPanel .conf.fair{color:var(--muted);background:var(--panel2);}' +
    '#roomLensPanel .conf.unreliable{color:#C8922E;border-color:rgba(200,146,46,0.35);background:rgba(200,146,46,0.10);}' +
    '#roomLensPanel .conf-why{color:var(--muted);font-size:13px;margin-top:12px;}' +
    '#roomLensPanel .pair{display:flex;gap:12px;flex-wrap:wrap;}' +
    '#roomLensPanel .pair .card{flex:1;min-width:150px;}' +
    '#roomLensPanel table{width:100%;border-collapse:collapse;margin-top:4px;}' +
    '#roomLensPanel td{padding:9px 0;border-bottom:1px solid var(--border);font-size:16px;}' +
    '#roomLensPanel tr:last-child td{border-bottom:none;}' +
    '#roomLensPanel td.dist{font-weight:600;}' +
    '#roomLensPanel td.dim{color:var(--muted);font-size:14px;text-align:right;}' +
    '#roomLensPanel .chips{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;}' +
    '#roomLensPanel .chip{background:var(--accent-soft);border:1px solid var(--accent-line);color:var(--text);border-radius:999px;padding:5px 13px;font-size:15px;}' +
    '#roomLensPanel .notes{list-style:none;padding:0;margin:0;}' +
    '#roomLensPanel .notes li{color:var(--muted);font-size:14px;padding:8px 0 8px 18px;position:relative;border-bottom:1px solid var(--border);}' +
    '#roomLensPanel .notes li:last-child{border-bottom:none;}' +
    '#roomLensPanel .notes li:before{content:"";position:absolute;left:2px;top:15px;width:6px;height:6px;border-radius:50%;background:var(--accent);}';

  var MARKUP =
    '<div class="bbroom-wrap">' +
    '<header><h1>Room Lens</h1><p>The space a recording was made in, measured.</p></header>' +
    '<p class="intro">Drop in a recording, a symphony, a room tone, a clap, anything, and this reads the acoustics out of it. How long the room rings, how much of the sound is the room versus the source, how far the first reflections travel, and the colour the space lends. It only measures. It changes nothing about how the lens crosses works.</p>' +
    '<div class="actions">' +
    '<label class="file">Choose a recording<input type="file" class="rl-file" accept="audio/*"></label>' +
    '<button class="rl-rec">Record from mic</button>' +
    '<button class="rl-tab">Capture a tab</button>' +
    '<label class="file ir">Impulse response<input type="file" class="rl-ir" accept="audio/*"></label>' +
    '</div>' +
    '<p class="hint">Mic reads the room you\'re in. A tab or file reads the room baked into the recording, the studio or hall it was made in.</p>' +
    '<div class="status"></div>' +
    '<div class="results"></div>' +
    '</div>';

  function setStatus(msg) { if (statusEl) statusEl.textContent = msg || ""; }
  function busy(on) {
    var pe = on ? "none" : "";
    fileIn.parentElement.style.pointerEvents = pe;
    irIn.parentElement.style.pointerEvents = pe;
    recBtn.disabled = on; tabBtn.disabled = on;
  }
  function secs(v) { return v == null ? null : v.toFixed(2); }
  function bandCell(label, v) {
    if (v == null) return '<div class="band"><div class="lbl">' + label + '</div><div class="val none">not enough</div></div>';
    return '<div class="band"><div class="lbl">' + label + '</div><div class="val">' + secs(v) + '<span style="font-size:13px;color:var(--muted)"> s</span></div></div>';
  }

  function render(r) {
    lastReport = r;
    var html = "";

    if (r.space) {
      var sp = r.space;
      html += '<div class="card"><h2>What space is this?</h2>';
      html += '<div style="font-size:22px;font-weight:600;line-height:1.3;margin:4px 0 10px;">' + sp.guess.charAt(0).toUpperCase() + sp.guess.slice(1) + '</div>';
      if (sp.sizeNote) html += '<p class="sub" style="margin:0 0 10px">' + sp.sizeNote + '</p>';
      var cl = sp.confidence === "good" ? "solid" : (sp.confidence === "rough" ? "fair" : "unreliable");
      var cw = sp.confidence === "good" ? "confident" : (sp.confidence === "rough" ? "rough guess" : "weak guess");
      html += '<div class="conf ' + cl + '">' + cw + '</div>';
      if (sp.reasons && sp.reasons.length) html += '<p class="conf-why">Read from ' + sp.reasons.join(", ") + '.</p>';
      html += '</div>';
    }

    var bb = r.rt60.broadband;
    html += '<div class="card"><h2>Reverberation decay (RT60)</h2>';
    html += '<p class="sub">How long sound takes to fall 60 dB. Read from ' + r.rt60.decaysUsed + ' falling passage' + (r.rt60.decaysUsed === 1 ? '' : 's') + ' in the clip.</p>';
    if (bb == null) {
      html += '<div class="big none" style="color:var(--dim);font-size:24px">No clean decay found</div>';
    } else {
      html += '<div class="big">' + secs(bb) + '<span class="unit">seconds</span></div>';
      var cf = r.rt60.confidence || "none";
      var clabel = cf === "solid" ? "solid reading" : cf === "fair" ? "fair reading" : cf === "unreliable" ? "unreliable reading" : "";
      if (clabel) html += '<div class="conf ' + cf + '">' + clabel + '</div>';
      html += '<div class="bands">' + bandCell("Low", r.rt60.low) + bandCell("Mid", r.rt60.mid) + bandCell("High", r.rt60.high) + '</div>';
      if (r.rt60.confidenceReasons && r.rt60.confidenceReasons.length) {
        html += '<p class="conf-why">' + r.rt60.confidenceReasons.join(". ") + '.</p>';
      }
      if (r.rt60.roomTailSec != null && r.rt60.typicalSec != null && r.rt60.roomTailSec > r.rt60.typicalSec + 0.3) {
        html += '<p class="conf-why">Dense material: the number above is the typical decay. The room\'s own tail runs at least <b>' + r.rt60.roomTailSec.toFixed(1) + ' s</b> (a floor, the true figure is at or above it), read from the slowest clean decays.</p>';
      }
    }
    html += '</div>';

    html += '<div class="pair">';
    html += '<div class="card"><h2>Direct vs room</h2><p class="sub">Source over reflected energy.</p>';
    html += '<div class="big">' + (r.directToReverberantDb == null ? '<span style="color:var(--dim);font-size:24px">—</span>' : r.directToReverberantDb + '<span class="unit">dB</span>') + '</div></div>';
    html += '<div class="card"><h2>Clarity (C80)</h2><p class="sub">Early energy over late.</p>';
    html += '<div class="big">' + (r.clarityC80Db == null ? '<span style="color:var(--dim);font-size:24px">—</span>' : r.clarityC80Db + '<span class="unit">dB</span>') + '</div></div>';
    html += '</div>';

    html += '<div class="card"><h2>Early reflections</h2>';
    if (!r.reflections.length) {
      html += '<p class="sub" style="margin:0">None resolved. This needs a hard attack with quiet before it.</p>';
    } else {
      html += '<p class="sub">Each is a surface that far of extra bounce away. Path length, not direction.</p><table>';
      r.reflections.forEach(function (x) {
        html += '<tr><td class="dist">' + x.pathFt + ' ft<span style="color:var(--muted);font-weight:400"> &nbsp;(' + x.pathM + ' m)</span></td>' +
                '<td class="dim">' + x.delayMs + ' ms &nbsp;·&nbsp; ' + x.level + ' dB</td></tr>';
      });
      html += '</table>';
    }
    html += '</div>';

    html += '<div class="card"><h2>Passive reflection map</h2>';
    html += '<p class="sub">The room\'s reflections pulled from the whole recording by autocorrelation, with the crowd and ambient sound as the probe. Path length, not direction.</p>';
    if (r.passiveReflections && r.passiveReflections.length) {
      html += '<table>';
      r.passiveReflections.forEach(function (x) {
        html += '<tr><td class="dist">' + x.pathFt + ' ft<span style="color:var(--muted);font-weight:400"> &nbsp;(' + x.pathM + ' m)</span></td>' +
                '<td class="dim">' + x.delayMs + ' ms &nbsp;·&nbsp; strength ' + x.strength + '</td></tr>';
      });
      html += '</table>';
    } else if (r.passiveReflections) {
      html += '<p class="sub" style="margin:0">Nothing resolved. This needs diffuse broadband energy spread across time (a crowd, air, room noise) with real spaced-mic arrivals to lock onto. A recording can still read as reverberant on direct-vs-room while giving this nothing, if the ambience is added reverb or a close mix rather than genuine room sound, because added reverb has no fixed geometry to measure.</p>';
    } else {
      html += '<p class="sub" style="margin:0;color:var(--accent)">Engine is out of date (no passive data). Hard refresh to load the new version.</p>';
    }
    html += '</div>';

    if (r.stereo && r.stereo.available && !r.stereo.silent) {
      html += '<div class="card"><h2>Spatial image (stereo)</h2>';
      html += '<p class="sub">How wide the space is, from the two channels. Low channel correlation means sound off the sides, which is what makes a room feel enveloping.</p>';
      html += '<div class="big" style="font-size:24px">' + r.stereo.width.charAt(0).toUpperCase() + r.stereo.width.slice(1) + '</div>';
      html += '<p class="sub" style="margin:12px 0 0">Channels are ' + (r.stereo.corrWord || 'correlated') + ' (' + r.stereo.correlation + '), side energy ' + r.stereo.sideDb + ' dB. Left/right balance is ' + r.stereo.lean + '.</p>';
      if ((r.stereo.width === "wide" || r.stereo.width === "very wide and enveloping") && r.stereo.correlation >= 0.5)
        html += '<p class="sub" style="margin:8px 0 0">The channels still share a lot, so this width is more likely mixing, panning, or a stereo-miked source than a diffuse hall arriving from all sides.</p>';
      html += '</div>';
    } else if (r.stereo && !r.stereo.available) {
      html += '<div class="card"><h2>Spatial image</h2><p class="sub" style="margin:0">Mono source, so no spatial width. Direction and width need two channels, a stereo file or a tab capture.</p></div>';
    }

    // Top-down room map from the vocal-anchored matched filter
    html += '<div class="card"><h2>Room map (top-down)</h2>';
    html += '<p class="sub">Built from the centred lead vocal as a reference signal. Distance out from the source is path length to a surface; left and right is bearing. Front/back and height can\'t come from two channels, so this is a plan view, not full 3D.</p>';
    if (r.vocalMap && r.vocalMap.reflections && r.vocalMap.reflections.length) {
      html += (function (vm) {
        var W = 360, H = 300, cx = 180, cy = 270, maxR = 180, maxAng = 58 * Math.PI / 180;
        var maxFt = Math.max(10, vm.maxSurfaceFt || 100);
        var s = ['<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" style="display:block;background:var(--panel2);border-radius:12px">'];
        [0.25, 0.5, 0.75, 1].forEach(function (f) {
          var R = maxR * f, ax = cx - R * Math.sin(maxAng), ay = cy - R * Math.cos(maxAng), bx = cx + R * Math.sin(maxAng), by = cy - R * Math.cos(maxAng);
          s.push('<path d="M ' + ax.toFixed(1) + ' ' + ay.toFixed(1) + ' A ' + R.toFixed(1) + ' ' + R.toFixed(1) + ' 0 0 1 ' + bx.toFixed(1) + ' ' + by.toFixed(1) + '" fill="none" stroke="var(--border)" stroke-width="1"/>');
          s.push('<text x="' + (cx + 5) + '" y="' + (cy - R - 3).toFixed(1) + '" fill="var(--muted)" font-size="10">' + Math.round(maxFt * f) + ' ft</text>');
        });
        var lx = cx - maxR * Math.sin(maxAng), ly = cy - maxR * Math.cos(maxAng), rx = cx + maxR * Math.sin(maxAng), ry = cy - maxR * Math.cos(maxAng);
        s.push('<line x1="' + cx + '" y1="' + cy + '" x2="' + lx.toFixed(1) + '" y2="' + ly.toFixed(1) + '" stroke="var(--border)" stroke-width="1"/>');
        s.push('<line x1="' + cx + '" y1="' + cy + '" x2="' + rx.toFixed(1) + '" y2="' + ry.toFixed(1) + '" stroke="var(--border)" stroke-width="1"/>');
        vm.reflections.forEach(function (x) {
          var ang = x.bearing * maxAng, R = maxR * Math.min(1, x.surfaceFt / maxFt);
          var px = cx - R * Math.sin(ang), py = cy - R * Math.cos(ang);
          var rad = 3 + Math.min(5, x.strength * 12), op = Math.max(0.35, Math.min(1, x.strength * 3));
          s.push('<circle cx="' + px.toFixed(1) + '" cy="' + py.toFixed(1) + '" r="' + rad.toFixed(1) + '" fill="var(--accent)" opacity="' + op.toFixed(2) + '"/>');
        });
        s.push('<circle cx="' + cx + '" cy="' + cy + '" r="5" fill="var(--text)"/>');
        s.push('<text x="' + cx + '" y="' + (cy + 17) + '" fill="var(--muted)" font-size="11" text-anchor="middle">source / mics</text>');
        s.push('<text x="' + (lx + 2).toFixed(1) + '" y="' + (ly - 5).toFixed(1) + '" fill="var(--muted)" font-size="11">left</text>');
        s.push('<text x="' + (rx - 2).toFixed(1) + '" y="' + (ry - 5).toFixed(1) + '" fill="var(--muted)" font-size="11" text-anchor="end">right</text>');
        s.push('</svg>');
        return s.join('');
      })(r.vocalMap);
      html += '<table style="margin-top:10px">';
      r.vocalMap.reflections.forEach(function (x) {
        html += '<tr><td class="dist">' + x.surfaceFt + ' ft<span style="color:var(--muted);font-weight:400"> &nbsp;to a surface</span></td><td class="dim">' + x.delayMs + ' ms &nbsp;·&nbsp; ' + x.side + ' &nbsp;·&nbsp; strength ' + x.strength + '</td></tr>';
      });
      html += '</table>';
    } else if (r.vocalMap === null || (r.vocalMap && !r.vocalMap.reflections)) {
      html += '<p class="sub" style="margin:0">No map. This needs a stereo recording with a centred lead vocal to anchor on. A mono file, or one with no steady centre source, gives it nothing to reference.</p>';
    } else {
      html += '<p class="sub" style="margin:0;color:var(--accent)">Engine is out of date (no map data). Hard refresh to load the new version.</p>';
    }
    html += '</div>';

    html += '<div class="card"><h2>Tone</h2><p class="sub">The colour of the sound. Overall blends the room and the source. The tail is the room\'s own colour.</p>';
    if (r.tone.qualities.length) {
      html += '<div class="chips">';
      r.tone.qualities.forEach(function (q) { html += '<span class="chip">' + q + '</span>'; });
      html += '</div>';
      if (r.tone.centroidHz) html += '<p class="sub" style="margin:12px 0 0">Overall, energy centred near ' + r.tone.centroidHz + ' Hz.</p>';
      if (r.tone.tailQualities && r.tone.tailQualities.length) {
        html += '<p class="sub" style="margin:14px 0 6px">Room, from the decay tail:</p><div class="chips">';
        r.tone.tailQualities.forEach(function (q) { html += '<span class="chip">' + q + '</span>'; });
        html += '</div>';
      }
    } else {
      html += '<p class="sub" style="margin:0">Too quiet to read.</p>';
    }
    html += '</div>';

    if (r.physicalCauses && r.physicalCauses.length) {
      var decayShaky = r.rt60 && (r.rt60.confidence === "unreliable" || r.rt60.confidence === "none");
      html += '<div class="card"><h2>Why it sounds this way</h2>';
      if (decayShaky) html += '<p class="sub" style="margin:0 0 10px">Decay confidence is low, so the frequency-balance and tail-texture causes are held back. Only what the reflections and direct-vs-room support is shown.</p>';
      html += '<ul class="notes">';
      r.physicalCauses.forEach(function (c) { html += '<li>' + c + '</li>'; });
      html += '</ul></div>';
    }

    if (r.notes && r.notes.length) {
      html += '<div class="card"><h2>Reading the result honestly</h2><ul class="notes">';
      r.notes.forEach(function (n) { html += '<li>' + n + '</li>'; });
      html += '</ul></div>';
    }

    // Recognize this reading against your labeled spaces, and let you label it.
    var lib = loadLib();
    html += '<div class="card"><h2>Recognize this space</h2>';
    if (lib.length) {
      var m = matchSpace(fingerprint(r), lib);
      if (m && m.closeness !== "not close") html += '<div style="font-size:20px;font-weight:600;margin:2px 0 8px;">Closest to: ' + m.label + '</div><p class="sub" style="margin:0 0 14px">That\'s ' + m.closeness + ' across the readings you\'ve saved (' + lib.length + ' so far).</p>';
      else html += '<p class="sub" style="margin:0 0 14px">No close match among your ' + lib.length + ' saved space' + (lib.length === 1 ? '' : 's') + ' yet.</p>';
    } else {
      html += '<p class="sub" style="margin:0 0 14px">Nothing saved yet. Label this reading and it\'ll recognize the space next time.</p>';
    }
    html += '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">' +
      '<input class="rl-space-label" type="text" placeholder="What space was this? (e.g. my living room)" style="flex:1;min-width:180px;padding:11px;border-radius:10px;border:1px solid var(--border);background:var(--panel2);color:inherit;">' +
      '<button class="rl-space-save" style="padding:11px 18px;border-radius:10px;border:1px solid var(--accent);background:var(--accent);color:var(--accent-ink);cursor:pointer;">Save this space</button>' +
      '</div><div class="rl-space-msg" style="color:var(--muted);font-size:13px;min-height:16px;margin-top:8px;"></div></div>';

    resultsEl.innerHTML = html;
    resultsEl.classList.add("show");

    var saveBtn = resultsEl.querySelector(".rl-space-save");
    var labelInput = resultsEl.querySelector(".rl-space-label");
    var msg = resultsEl.querySelector(".rl-space-msg");
    if (saveBtn && labelInput) {
      saveBtn.onclick = function () {
        var label = labelInput.value.trim();
        if (!label) { if (msg) msg.textContent = "Give it a name first."; return; }
        if (!lastReport) return;
        var a = loadLib();
        a.push({ id: Date.now() + "-" + Math.random().toString(36).slice(2, 6), label: label, fp: fingerprint(lastReport), ts: Date.now() });
        saveLib(a);
        if (msg) msg.textContent = "Saved. " + a.length + " space" + (a.length === 1 ? "" : "s") + " in your library now.";
        labelInput.value = "";
      };
    }
  }

  function run(promise) {
    busy(true);
    resultsEl.classList.remove("show");
    promise.then(function (r) { setStatus(""); render(r); busy(false); })
      .catch(function (e) { setStatus("Could not read that: " + (e && e.message ? e.message : e)); busy(false); });
  }

  function fmt(s) { var m = Math.floor(s / 60), ss = s % 60; return m + ":" + (ss < 10 ? "0" : "") + ss; }

  function beginCapture(kind) {
    capturing = true;
    resultsEl.classList.remove("show");
    fileIn.parentElement.style.pointerEvents = "none";
    irIn.parentElement.style.pointerEvents = "none";
    var active = kind === "mic" ? recBtn : tabBtn, other = kind === "mic" ? tabBtn : recBtn;
    other.disabled = true;
    active.textContent = "Stop and measure";
    active.classList.add("primary");
    var lead = kind === "mic" ? "Listening to the room " : "Capturing ";
    var opts = {
      manualStop: true, maxSeconds: 600,
      register: function (stop) { activeStop = stop; },
      onElapsed: function (s) { setStatus(lead + fmt(s) + "   ·   tap Stop when ready, a minute or more is good"); }
    };
    var pr = kind === "mic" ? BBRoom.recordAndAnalyze(opts) : BBRoom.recordTabAndAnalyze(opts);
    pr.then(function (r) { endCapture(); render(r); setStatus(""); })
      .catch(function (e) { endCapture(); setStatus("Could not read that: " + (e && e.message ? e.message : e)); });
  }
  function endCapture() {
    capturing = false; activeStop = null;
    if (!fileIn) return;
    fileIn.parentElement.style.pointerEvents = "";
    irIn.parentElement.style.pointerEvents = "";
    recBtn.disabled = false; tabBtn.disabled = false;
    recBtn.textContent = "Record from mic"; recBtn.classList.remove("primary");
    tabBtn.textContent = "Capture a tab"; tabBtn.classList.remove("primary");
  }

  function build(panel) {
    if (built) return;
    built = true;
    if (!document.getElementById("bbroom-style")) {
      var st = document.createElement("style");
      st.id = "bbroom-style"; st.textContent = CSS;
      document.head.appendChild(st);
    }
    panel.insertAdjacentHTML("beforeend", MARKUP);
    fileIn = panel.querySelector(".rl-file");
    irIn = panel.querySelector(".rl-ir");
    recBtn = panel.querySelector(".rl-rec");
    tabBtn = panel.querySelector(".rl-tab");
    statusEl = panel.querySelector(".status");
    resultsEl = panel.querySelector(".results");

    fileIn.onchange = function () {
      var f = fileIn.files && fileIn.files[0]; if (!f) return;
      setStatus("Reading " + f.name + " ...");
      run(BBRoom.analyzeFile(f));
    };
    irIn.onchange = function () {
      var f = irIn.files && irIn.files[0]; if (!f) return;
      setStatus("Reading impulse response " + f.name + " ...");
      run(BBRoom.analyzeIR(f));
    };
    recBtn.onclick = function () {
      if (capturing) { setStatus("Measuring ..."); if (activeStop) activeStop(); return; }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { setStatus("This device has no microphone access in the browser."); return; }
      beginCapture("mic");
    };
    tabBtn.onclick = function () {
      if (capturing) { setStatus("Measuring ..."); if (activeStop) activeStop(); return; }
      if (!BBRoom.tabCaptureAvailable()) { setStatus("Capturing a tab works only in desktop Chrome or Edge. On a phone no browser can do it, so use a recording or the mic. To read a track's room, capture it from your Mac in Chrome."); return; }
      setStatus("Pick the tab or screen, and turn on Share audio.");
      beginCapture("tab");
    };
  }

  function stop() { try { if (capturing && activeStop) activeStop(); } catch (e) {} }

  g.BBRoomLensUI = {
    init: function (panel) { if (panel) build(panel); },
    stop: stop
  };
})(typeof window !== "undefined" ? window : globalThis);
