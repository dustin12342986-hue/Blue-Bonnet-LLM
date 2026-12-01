/* bb-texture-time.js — texture through time.
 *
 * A separate view, additive. It reads nothing from the crossing and changes
 * no matching. It takes the SAME texture numbers the structure lens already
 * produces (brightness, roughness, air, width), tags each measurement with a
 * year, and plots how a texture moves across the decades. You build the map
 * yourself from dated recordings, so every point is a real measurement, not a
 * guess. Capture a track off a tab, or drop in a file, give it a year, save.
 *
 * It leans on BBAudioStructure for the measurement and stores points locally.
 *
 * Public API:
 *   BBTextureTime.init(panelElement)   // builds the UI once, loads saved points
 */
(function (g) {
  "use strict";

  var KEY = "bb-texture-time-v1";
  var METRICS = [
    { id: "brightness", raw: "centroid", unit: "Hz", hi: "brighter", lo: "darker" },
    { id: "roughness", raw: "flux", unit: "", hi: "rougher", lo: "smoother" },
    { id: "air", raw: "rolloff", unit: "Hz", hi: "airier", lo: "closer" },
    { id: "width", raw: "spread", unit: "Hz", hi: "wider", lo: "tighter" }
  ];

  var built = false, points = [], metric = "brightness", pending = null;
  var cap = null;                       // live capture state

  function load() {
    try { points = JSON.parse(localStorage.getItem(KEY)) || []; }
    catch (e) { points = []; }
    if (!Array.isArray(points)) points = [];
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(points)); } catch (e) {}
  }

  function el(tag, css, text) {
    var e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text != null) e.textContent = text;
    return e;
  }

  // ---- chart ----
  function metricDef(id) { for (var i = 0; i < METRICS.length; i++) if (METRICS[i].id === id) return METRICS[i]; return METRICS[0]; }

  function chartSVG() {
    var def = metricDef(metric), raw = def.raw;
    var W = 640, H = 240, padL = 48, padR = 16, padT = 16, padB = 34;
    var pts = points.filter(function (p) { return typeof p[raw] === "number" && p.year; });
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("width", "100%");
    svg.style.cssText = "display:block;background:var(--panel2,#1b1b1f);border:1px solid var(--border,#333);border-radius:12px;";
    if (pts.length < 1) {
      var t = document.createElementNS(ns, "text");
      t.setAttribute("x", W / 2); t.setAttribute("y", H / 2);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("fill", "var(--muted,#888)");
      t.setAttribute("font-size", "13"); t.textContent = "No points yet. Measure a dated track and save it.";
      svg.appendChild(t); return svg;
    }
    var years = pts.map(function (p) { return p.year; });
    var vals = pts.map(function (p) { return p[raw]; });
    var y0 = Math.min.apply(null, years), y1 = Math.max.apply(null, years);
    if (y0 === y1) { y0 -= 5; y1 += 5; }
    var v0 = Math.min.apply(null, vals), v1 = Math.max.apply(null, vals);
    if (v0 === v1) { v0 = v0 * 0.9 || 0; v1 = v1 * 1.1 || 1; }
    var vpad = (v1 - v0) * 0.1; v0 -= vpad; v1 += vpad;
    function X(yr) { return padL + (yr - y0) / (y1 - y0) * (W - padL - padR); }
    function Y(v) { return padT + (1 - (v - v0) / (v1 - v0)) * (H - padT - padB); }

    function line(x1, yy1, x2, yy2, stroke, w) {
      var l = document.createElementNS(ns, "line");
      l.setAttribute("x1", x1); l.setAttribute("y1", yy1); l.setAttribute("x2", x2); l.setAttribute("y2", yy2);
      l.setAttribute("stroke", stroke); l.setAttribute("stroke-width", w || 1); svg.appendChild(l);
    }
    function label(x, yy, text, anchor, fill) {
      var t = document.createElementNS(ns, "text");
      t.setAttribute("x", x); t.setAttribute("y", yy); t.setAttribute("text-anchor", anchor || "middle");
      t.setAttribute("fill", fill || "var(--muted,#888)"); t.setAttribute("font-size", "11");
      t.textContent = text; svg.appendChild(t);
    }
    // axes
    line(padL, padT, padL, H - padB, "var(--border,#333)", 1);
    line(padL, H - padB, W - padR, H - padB, "var(--border,#333)", 1);
    label(padL - 6, Y(v1) + 4, Math.round(v1) + (def.unit ? "" : ""), "end");
    label(padL - 6, Y(v0) + 4, Math.round(v0), "end");
    // year ticks (up to ~6)
    var span = y1 - y0, step = Math.max(1, Math.round(span / 6));
    for (var yr = Math.ceil(y0 / step) * step; yr <= y1; yr += step) label(X(yr), H - padB + 16, String(yr));

    // line through yearly averages
    var byYear = {};
    pts.forEach(function (p) { (byYear[p.year] = byYear[p.year] || []).push(p[raw]); });
    var avgYears = Object.keys(byYear).map(Number).sort(function (a, b) { return a - b; });
    if (avgYears.length > 1) {
      var d = "";
      avgYears.forEach(function (yr, i) {
        var m = byYear[yr].reduce(function (a, b) { return a + b; }, 0) / byYear[yr].length;
        d += (i ? " L" : "M") + X(yr).toFixed(1) + "," + Y(m).toFixed(1);
      });
      var path = document.createElementNS(ns, "path");
      path.setAttribute("d", d); path.setAttribute("fill", "none");
      path.setAttribute("stroke", "var(--accent,#8B9AE8)"); path.setAttribute("stroke-width", "2");
      svg.appendChild(path);
    }
    // individual points
    pts.forEach(function (p) {
      var c = document.createElementNS(ns, "circle");
      c.setAttribute("cx", X(p.year)); c.setAttribute("cy", Y(p[raw])); c.setAttribute("r", "4");
      c.setAttribute("fill", "var(--accent,#8B9AE8)"); c.setAttribute("fill-opacity", "0.75");
      var title = document.createElementNS(ns, "title");
      title.textContent = (p.label || "untitled") + " (" + p.year + "): " + Math.round(p[raw]) + " " + def.unit;
      c.appendChild(title); svg.appendChild(c);
    });
    return svg;
  }

  // ---- measurement → pending → save ----
  function wordsFromSig(sig) {
    var m = sig.modes || {};
    return ["brightness", "texture", "air", "width"].map(function (k) {
      return m[k] ? m[k].join("/") : null;
    }).filter(Boolean).join("   ");
  }
  function setPending(sig, sourceLabel) {
    if (!sig || !sig._raw) { status("Nothing measured. Too short or too quiet."); return; }
    pending = {
      centroid: sig._raw.centroid, spread: sig._raw.spread,
      flux: sig._raw.flux, rolloff: sig._raw.rolloff,
      words: wordsFromSig(sig), source: sourceLabel || ""
    };
    renderPending();
  }

  // ---- UI refs ----
  var root, chartHost, listHost, pendingHost, statusEl, metricRow;
  function status(s) { if (statusEl) statusEl.textContent = s || ""; }

  function renderChart() {
    chartHost.innerHTML = "";
    chartHost.appendChild(chartSVG());
    // metric buttons active state
    Array.prototype.forEach.call(metricRow.children, function (b) {
      var on = b.getAttribute("data-m") === metric;
      b.style.background = on ? "var(--accent,#8B9AE8)" : "var(--panel2,#1b1b1f)";
      b.style.color = on ? "var(--accent-ink,#111)" : "var(--text,#eee)";
    });
  }

  function renderList() {
    listHost.innerHTML = "";
    if (!points.length) return;
    var def = metricDef(metric);
    points.slice().sort(function (a, b) { return a.year - b.year; }).forEach(function (p) {
      var row = el("div", "display:flex;align-items:center;gap:10px;padding:8px 10px;border-bottom:1px solid var(--border,#2a2a2e);font-size:13px;");
      row.appendChild(el("span", "color:var(--accent,#8B9AE8);font-weight:600;min-width:46px;", String(p.year)));
      row.appendChild(el("span", "flex:1;color:var(--text,#eee);", p.label || "untitled"));
      row.appendChild(el("span", "color:var(--muted,#888);", Math.round(p[def.raw]) + (def.unit ? " " + def.unit : "")));
      var del = el("button", "background:none;border:none;color:var(--muted,#888);cursor:pointer;font-size:16px;line-height:1;", "×");
      del.title = "Remove this point";
      del.onclick = function () { points = points.filter(function (q) { return q.id !== p.id; }); save(); renderAll(); };
      row.appendChild(del);
      listHost.appendChild(row);
    });
  }

  function renderPending() {
    pendingHost.innerHTML = "";
    if (!pending) { pendingHost.style.display = "none"; return; }
    pendingHost.style.display = "block";
    pendingHost.appendChild(el("div", "font-size:12px;color:var(--muted,#888);margin-bottom:6px;", "Measured" + (pending.source ? " from " + pending.source : "") + ":"));
    pendingHost.appendChild(el("div", "font-size:14px;color:var(--text,#eee);margin-bottom:12px;", pending.words || "(texture read)"));
    var form = el("div", "display:flex;gap:8px;flex-wrap:wrap;align-items:center;");
    var yearIn = el("input", "width:90px;padding:9px;border-radius:8px;border:1px solid var(--border,#333);background:var(--panel2,#1b1b1f);color:inherit;");
    yearIn.type = "number"; yearIn.placeholder = "Year"; yearIn.value = new Date().getFullYear();
    var labelIn = el("input", "flex:1;min-width:140px;padding:9px;border-radius:8px;border:1px solid var(--border,#333);background:var(--panel2,#1b1b1f);color:inherit;");
    labelIn.type = "text"; labelIn.placeholder = "Label (artist, track, era)";
    var saveBtn = el("button", "padding:9px 16px;border-radius:8px;border:1px solid var(--accent,#8B9AE8);background:var(--accent,#8B9AE8);color:var(--accent-ink,#111);cursor:pointer;", "Save to timeline");
    saveBtn.onclick = function () {
      var yr = parseInt(yearIn.value, 10);
      if (!yr || yr < 1877 || yr > 2100) { status("Enter a real year (recorded music starts ~1877)."); return; }
      points.push({
        id: Date.now() + "-" + Math.random().toString(36).slice(2, 7),
        year: yr, label: labelIn.value.trim(),
        centroid: pending.centroid, spread: pending.spread, flux: pending.flux, rolloff: pending.rolloff
      });
      save(); pending = null; status("Saved."); renderAll();
    };
    form.appendChild(yearIn); form.appendChild(labelIn); form.appendChild(saveBtn);
    pendingHost.appendChild(form);
  }

  function renderAll() { renderChart(); renderList(); renderPending(); }

  // ---- capture (tab / mic), mirrors the structure lens ----
  function stopCapture() {
    if (!cap) return;
    cap.stopped = true;
    try { if (cap.proc) cap.proc.disconnect(); } catch (e) {}
    try { if (cap.source) cap.source.disconnect(); } catch (e) {}
    try { if (cap.ctx) cap.ctx.close(); } catch (e) {}
    try { if (cap.stream) cap.stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    var sum = cap.sum, n = cap.n; cap = null;
    if (sum && n) {
      var sig = { _raw: { centroid: sum.centroid / n, spread: sum.spread / n, flux: sum.flux / n, rolloff: sum.rolloff / n }, modes: {} };
      // re-derive words from the averaged raw via a tiny re-run is overkill; use last window's modes
      sig.modes = cap.lastModes || {};
      setPending(sig, cap.kind === "tab" ? "a tab" : "the mic");
    }
  }
  function startCapture(kind) {
    if (typeof g.BBAudioStructure === "undefined") { status("Structure lens not loaded."); return; }
    stopCapture();
    status("Listening... play the track, then Stop.");
    var getMedia = kind === "tab"
      ? navigator.mediaDevices.getDisplayMedia({ video: true, audio: true })
      : navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    getMedia.then(function (s) {
      if (kind === "tab") {
        s.getVideoTracks().forEach(function (t) { t.stop(); });
        if (!s.getAudioTracks().length) { s.getTracks().forEach(function (t) { t.stop(); }); status("No tab audio. Tick 'share tab audio' in the picker."); return; }
      }
      var audioStream = kind === "tab" ? new MediaStream(s.getAudioTracks()) : s;
      var ctx = new (window.AudioContext || window.webkitAudioContext)();
      var source = ctx.createMediaStreamSource(audioStream);
      var proc = ctx.createScriptProcessor(4096, 1, 1);
      var need = Math.floor(ctx.sampleRate * 3), buf = [];
      cap = { stopped: false, ctx: ctx, source: source, proc: proc, stream: s, kind: kind, sum: null, n: 0, lastModes: null };
      source.connect(proc); proc.connect(ctx.destination);
      proc.onaudioprocess = function (e) {
        if (!cap || cap.stopped) return;
        var chunk = e.inputBuffer.getChannelData(0);
        for (var i = 0; i < chunk.length; i++) buf.push(chunk[i]);
        if (buf.length >= need) {
          var samples = Float32Array.from(buf.slice(0, need)); buf = [];
          try {
            var sig = g.BBAudioStructure.signatureOf(samples, ctx.sampleRate);
            if (sig && sig._raw) {
              if (!cap.sum) cap.sum = { centroid: 0, spread: 0, flux: 0, rolloff: 0 };
              cap.sum.centroid += sig._raw.centroid; cap.sum.spread += sig._raw.spread;
              cap.sum.flux += sig._raw.flux; cap.sum.rolloff += sig._raw.rolloff;
              cap.n++; cap.lastModes = sig.modes;
              status("Listening... " + cap.n + " windows (" + (cap.n * 3) + "s). Stop when ready.");
            }
          } catch (e2) {}
        }
      };
    }).catch(function (err) { status(String(err && err.message || err)); });
  }

  // ---- build the panel once ----
  function build(panel) {
    if (built) return;
    built = true;
    load();
    root = el("div", "max-width:680px;margin:0 auto;");
    root.appendChild(el("h2", "font-size:16px;letter-spacing:.03em;", "TEXTURE IN TIME"));
    root.appendChild(el("p", "color:var(--muted,#888);font-size:12px;line-height:1.5;",
      "Every era has a dominant texture. This charts it. Measure a dated recording with the structure lens, tag it with its year, and watch the texture move across the decades. You build the map, so each point is a real measurement. It only measures and plots; it changes nothing about how the crossing works."));

    // capture controls
    var controls = el("div", "display:flex;gap:8px;flex-wrap:wrap;margin:16px 0;");
    var bFile = el("label", "flex:1;min-width:120px;text-align:center;padding:10px;border-radius:8px;border:1px solid var(--border,#333);background:var(--panel2,#1b1b1f);color:inherit;cursor:pointer;", "Add a file");
    var fileIn = el("input", "display:none;"); fileIn.type = "file"; fileIn.accept = "audio/*";
    fileIn.onchange = function () {
      var f = fileIn.files && fileIn.files[0]; if (!f) return;
      status("Reading " + f.name + "...");
      g.BBAudioStructure.analyseFile(f).then(function (sig) { status(""); setPending(sig, f.name); })
        .catch(function (e) { status("Could not read that: " + (e && e.message || e)); });
    };
    bFile.appendChild(fileIn);
    var bTab = el("button", "flex:1;min-width:100px;padding:10px;border-radius:8px;border:1px solid var(--border,#333);background:var(--panel2,#1b1b1f);color:inherit;cursor:pointer;", "Listen (a tab)");
    bTab.onclick = function () { startCapture("tab"); };
    var bMic = el("button", "flex:1;min-width:100px;padding:10px;border-radius:8px;border:1px solid var(--border,#333);background:var(--panel2,#1b1b1f);color:inherit;cursor:pointer;", "Listen (mic)");
    bMic.onclick = function () { startCapture("mic"); };
    var bStop = el("button", "flex:0 0 auto;padding:10px 16px;border-radius:8px;border:1px solid var(--border,#333);background:transparent;color:var(--muted,#888);cursor:pointer;", "Stop");
    bStop.onclick = function () { stopCapture(); };
    controls.appendChild(bFile); controls.appendChild(bTab); controls.appendChild(bMic); controls.appendChild(bStop);
    root.appendChild(controls);

    statusEl = el("div", "font-size:12px;color:var(--muted,#888);min-height:18px;margin-bottom:8px;");
    root.appendChild(statusEl);

    pendingHost = el("div", "display:none;background:var(--panel,#17171b);border:1px solid var(--border,#333);border-radius:12px;padding:14px;margin-bottom:16px;");
    root.appendChild(pendingHost);

    // metric selector
    metricRow = el("div", "display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;");
    METRICS.forEach(function (m) {
      var b = el("button", "padding:7px 14px;border-radius:999px;border:1px solid var(--border,#333);cursor:pointer;font-size:13px;", m.id);
      b.setAttribute("data-m", m.id);
      b.onclick = function () { metric = m.id; renderChart(); renderList(); };
      metricRow.appendChild(b);
    });
    root.appendChild(metricRow);

    chartHost = el("div", "margin-bottom:8px;");
    root.appendChild(chartHost);
    root.appendChild(el("p", "color:var(--muted,#888);font-size:11px;margin:0 0 16px;", "Line follows the yearly average. Each dot is one saved track. Hover a dot for its label."));

    listHost = el("div", "border:1px solid var(--border,#333);border-radius:12px;overflow:hidden;");
    root.appendChild(listHost);

    panel.appendChild(root);
    renderAll();
  }

  function init(panel) {
    if (!panel) return;
    build(panel);
    renderAll();
  }

  g.BBTextureTime = { init: init, stopCapture: stopCapture };
})(typeof window !== "undefined" ? window : globalThis);
