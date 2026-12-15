/* bb-room-lens.js — the room as a lens.
 *
 * A separate measurement surface. It reads a recording (or a captured live
 * clip) and reports the acoustic character of the space it was recorded in.
 * It does NOT touch the crossing or how matching is scored. It only measures
 * and reports, the same way the audio texture lens does.
 *
 * What it reads out of a recording, and how honest each number is:
 *
 *   Decay (RT60), per band        strong, blind-friendly.
 *       How long sound takes to fall 60 dB. Measured from the free decays
 *       the music already contains, the moments a note or hit falls into
 *       relative quiet. Done per frequency band because real rooms ring
 *       longer in the low end.
 *
 *   Direct-to-reverberant ratio    medium. needs a clean transient.
 *   Clarity (C80)                  medium. needs a clean transient.
 *       How much of the sound is the source itself versus the room around
 *       it. Pulled from the single cleanest attack in the clip.
 *
 *   Early reflections, as distance partial. rides on transients, single
 *       channel so these are PATH LENGTHS, not directions. Each reflection
 *       after a hard attack is a surface that far of extra path away.
 *
 *   Tone, in the lens vocabulary   the colour the space lends the sound,
 *       spoken as bright/dark, thick/thin, rough, tense, so it reaches the
 *       rest of the lens through the same words.
 *
 * Public API:
 *   BBRoom.analyzeFile(File|Blob, opts) -> Promise<report>
 *   BBRoom.analyzeBuffer(AudioBuffer, opts) -> Promise<report>
 *   BBRoom.recordAndAnalyze({ seconds, onCountdown }) -> Promise<report>
 *   BBRoom.speedOfSound  // m/s, so the caller can see the constant used
 *
 * It computes nothing about meaning and changes no matching code.
 */
(function (g) {
  "use strict";

  var C_MS = 343;            // speed of sound, m/s, dry air ~20C
  var FT_PER_MS = C_MS / 1000 * 3.28084;   // extra feet of path per ms of delay
  var M_PER_MS  = C_MS / 1000;             // extra metres of path per ms of delay

  function AC() { return new (g.AudioContext || g.webkitAudioContext)(); }

  // ---- small DSP helpers -------------------------------------------------

  function downmix(buf) {
    var n = buf.length, ch = buf.numberOfChannels;
    var out = new Float32Array(n);
    for (var c = 0; c < ch; c++) {
      var d = buf.getChannelData(c);
      for (var i = 0; i < n; i++) out[i] += d[i];
    }
    if (ch > 1) for (var j = 0; j < n; j++) out[j] /= ch;
    return out;
  }

  // RBJ biquad. type: "lowpass" | "highpass" | "bandpass". Runs in place.
  function biquad(x, sr, type, f0, Q) {
    var w0 = 2 * Math.PI * f0 / sr, cs = Math.cos(w0), sn = Math.sin(w0);
    var alpha = sn / (2 * Q);
    var b0, b1, b2, a0, a1, a2;
    if (type === "lowpass") {
      b0 = (1 - cs) / 2; b1 = 1 - cs; b2 = (1 - cs) / 2;
      a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
    } else if (type === "highpass") {
      b0 = (1 + cs) / 2; b1 = -(1 + cs); b2 = (1 + cs) / 2;
      a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
    } else { // bandpass (constant 0 dB peak)
      b0 = alpha; b1 = 0; b2 = -alpha;
      a0 = 1 + alpha; a1 = -2 * cs; a2 = 1 - alpha;
    }
    b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
    var y = new Float32Array(x.length);
    var x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (var i = 0; i < x.length; i++) {
      var xi = x[i];
      var yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = yi;
      y[i] = yi;
    }
    return y;
  }

  function band(x, sr, kind) {
    if (kind === "low")  return biquad(x, sr, "lowpass", 500, 0.707);
    if (kind === "high") return biquad(x, sr, "highpass", 2000, 0.707);
    // mid: band-limit 500..2000 by stacking a highpass then a lowpass
    var hp = biquad(x, sr, "highpass", 500, 0.707);
    return biquad(hp, sr, "lowpass", 2000, 0.707);
  }

  // Frame energy envelope. hopMs sets the time resolution of decay fitting.
  function frameEnergy(x, sr, hopMs) {
    var hop = Math.max(1, Math.round(sr * hopMs / 1000));
    var m = Math.floor(x.length / hop);
    var e = new Float32Array(m);
    for (var k = 0; k < m; k++) {
      var s = 0, base = k * hop;
      for (var i = 0; i < hop; i++) { var v = x[base + i]; s += v * v; }
      e[k] = s / hop;
    }
    return { e: e, hop: hop, hopMs: hop / sr * 1000 };
  }

  // Energy to a dB curve, referenced to the loudest frame. The reference
  // cancels out of any slope, so it only sets the zero point.
  function dbEnvelope(e) {
    var N = e.length, peak = 0;
    for (var i = 0; i < N; i++) if (e[i] > peak) peak = e[i];
    var ref = peak > 0 ? peak : 1;
    var db = new Float64Array(N);
    for (var j = 0; j < N; j++) db[j] = 10 * Math.log10(Math.max(e[j] / ref, 1e-10));
    return db;
  }

  // Decaying runs on the dB curve. Not clean silences, which a packed hall
  // never gives, but every stretch where the level is falling: a run starts
  // at a local peak and follows the sound down to its lowest point before the
  // next sound lifts it more than 3 dB. A concert is full of these, after
  // every phrase and chord, sitting on top of applause and reverb.
  function decayRuns(db, hopMs) {
    var N = db.length, runs = [];
    var minFrames = Math.max(5, Math.round(120 / hopMs));
    var k = 1;
    while (k < N - 1) {
      if (db[k] >= db[k - 1] && db[k] > db[k + 1]) {
        var i0 = k, runMin = db[k], iMin = k, j = k;
        while (j < N - 1) {
          j++;
          if (db[j] < runMin) { runMin = db[j]; iMin = j; }
          if (db[j] > runMin + 3) break;   // a new sound lifted the level
        }
        if (iMin - i0 >= minFrames) runs.push([i0, iMin]);
        k = Math.max(iMin, k + 1);
      } else k++;
    }
    return runs;
  }

  // RT60 from one run. Skip the first few dB (the direct sound dying, steeper
  // than the room), then fit the reverberant tail down to -25 dB or the run's
  // end. Returns a number, or a short reason it couldn't, so the caller can
  // report why nothing qualified instead of just going silent. Real decays
  // wobble, so the straightness bar is set for real sound, not lab tones.
  function rt60FromRun(db, i0, i1, hopMs) {
    var top = db[i0], s = -1, e = -1;
    for (var k = i0; k <= i1; k++) { if (s < 0 && db[k] <= top - 4) { s = k; break; } }
    if (s < 0) return "shallow";
    var lo = top - 25;
    for (var k = s; k <= i1; k++) { if (db[k] <= lo) { e = k; break; } }
    if (e < 0) e = i1;
    if (e - s < 4) return "brief";
    if (db[s] - db[e] < 6) return "smallDrop";       // didn't fall far enough
    var n = e - s + 1, sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
    for (var k = s; k <= e; k++) {
      var t = (k - s) * hopMs / 1000, y = db[k];
      sx += t; sy += y; sxx += t * t; sxy += t * y; syy += y * y;
    }
    var den = n * sxx - sx * sx;
    if (Math.abs(den) < 1e-12) return "flat";
    var slope = (n * sxy - sx * sy) / den;
    if (slope >= -1) return "flat";
    var r = (n * sxy - sx * sy) / Math.sqrt(Math.max(den, 1e-12) * Math.max(n * syy - sy * sy, 1e-12));
    if (r * r < 0.72) return "wobbly";               // not straight enough to trust
    return -60 / slope;
  }

  function median(a) {
    if (!a.length) return null;
    var b = a.slice().sort(function (x, y) { return x - y; });
    var m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }

  function percentile(a, p) {
    if (!a.length) return null;
    var b = a.slice().sort(function (x, y) { return x - y; });
    var idx = (b.length - 1) * p, lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? b[lo] : b[lo] + (b[hi] - b[lo]) * (idx - lo);
  }

  // Blind RT for dense, continuous material. The ordinary reader medians every
  // falling passage, which buries the room under faster musical note-offs,
  // because nothing in the room can ring down slower than the room itself. So
  // the slow tail of the decay distribution reveals the hall. We take a high
  // percentile and report it as a FLOOR ("at least"): very dense passages never
  // let the tail finish, so the true RT is at or above this, never below.
  function rt60Blind(x, sr) {
    var fe = frameEnergy(x, sr, 10);
    var db = dbEnvelope(fe.e);
    var sm = new Float64Array(db.length);
    for (var i = 0; i < db.length; i++) {
      var a = i > 0 ? db[i - 1] : db[i], b = i < db.length - 1 ? db[i + 1] : db[i];
      sm[i] = (a + db[i] + b) / 3;
    }
    var runs = decayRuns(sm, fe.hopMs), vals = [];
    for (var i = 0; i < runs.length; i++) {
      var r = rt60FromRun(sm, runs[i][0], runs[i][1], fe.hopMs);
      if (typeof r === "number" && r > 0.1 && r < 6) vals.push(r);
    }
    if (vals.length < 6) return null;   // too few runs for a tail percentile to mean anything
    return {
      typicalSec: +median(vals).toFixed(2),
      roomTailSec: +percentile(vals, 0.85).toFixed(2),
      runs: vals.length
    };
  }

  function rt60Band(x, sr, kind) {
    var filtered = kind === "broadband" ? x : band(x, sr, kind);
    var fe = frameEnergy(filtered, sr, 10);        // 10 ms hop, smoother for music
    var db = dbEnvelope(fe.e);
    // light 3-frame smoothing so signal fine structure doesn't break runs
    var sm = new Float64Array(db.length);
    for (var i = 0; i < db.length; i++) {
      var a = i > 0 ? db[i - 1] : db[i], b = i < db.length - 1 ? db[i + 1] : db[i];
      sm[i] = (a + db[i] + b) / 3;
    }
    var runs = decayRuns(sm, fe.hopMs);
    var vals = [], rejects = {};
    for (var i = 0; i < runs.length; i++) {
      var r = rt60FromRun(sm, runs[i][0], runs[i][1], fe.hopMs);
      if (typeof r === "number") {
        if (r > 0.1 && r < 6) vals.push(r);
        else rejects.range = (rejects.range || 0) + 1;
      } else rejects[r] = (rejects[r] || 0) + 1;
    }
    return { rt60: median(vals), decays: vals.length, candidates: runs.length, rejects: rejects };
  }

  // RT60 from a true impulse response: one onset, then a clean decay. This is
  // the standard method, Schroeder backward integration of the whole tail from
  // the peak, fit over -5 to -35 dB (T30), falling back to shorter spans. No
  // note releases to confuse, so it reads the room directly. Also returns the
  // dynamic range, how far the decay falls before the noise floor, which is how
  // we judge whether the file really is a clean IR.
  function rt60IR(x, sr, kind) {
    var filtered = kind === "broadband" ? x : band(x, sr, kind);
    var fe = frameEnergy(filtered, sr, 5);
    var e = fe.e, N = e.length;
    var pk = 0, pi = 0;
    for (var i = 0; i < N; i++) if (e[i] > pk) { pk = e[i]; pi = i; }
    if (pk <= 0) return { rt60: null, dr: 0 };
    var M = N - pi;
    if (M < 8) return { rt60: null, dr: 0 };
    var edc = new Float64Array(M), acc = 0;
    for (var j = M - 1; j >= 0; j--) { acc += e[pi + j]; edc[j] = acc; }
    if (edc[0] <= 0) return { rt60: null, dr: 0 };
    var ref = edc[0], db = new Float64Array(M);
    for (var k = 0; k < M; k++) db[k] = 10 * Math.log10(Math.max(edc[k] / ref, 1e-12));
    var dr = -db[M - 1];   // how far the energy-decay curve falls overall
    function fit(lo) {
      var s = -1, en = -1;
      for (var k = 0; k < M; k++) { if (s < 0 && db[k] <= -5) s = k; if (db[k] <= lo) { en = k; break; } }
      if (s < 0 || en < 0 || en - s < 4) return null;
      var n = en - s + 1, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (var k = s; k <= en; k++) { var t = (k - s) * fe.hopMs / 1000; sx += t; sy += db[k]; sxx += t * t; sxy += t * db[k]; }
      var den = n * sxx - sx * sx;
      if (Math.abs(den) < 1e-12) return null;
      var slope = (n * sxy - sx * sy) / den;
      if (slope >= -1) return null;
      return -60 / slope;
    }
    return { rt60: fit(-35) || fit(-25) || fit(-20), dr: dr };
  }

  // ---- transient-based quasi impulse response ----------------------------

  // Pick the cleanest attack: a strong peak with a quiet run-up, so the
  // direct sound stands alone and its reflections aren't buried under the
  // sound before it.
  function bestTransient(x, sr) {
    var fe = frameEnergy(x, sr, 2);            // 2 ms frames
    var e = fe.e, N = e.length;
    var peak = 0; for (var i = 0; i < N; i++) if (e[i] > peak) peak = e[i];
    if (peak <= 0) return null;
    var lead = Math.max(3, Math.round(40 / fe.hopMs));  // 40 ms of run-up
    var best = null, bestScore = 0;
    for (var k = lead; k < N - lead; k++) {
      if (e[k] < peak * 0.5) continue;
      if (!(e[k] > e[k - 1] && e[k] >= e[k + 1])) continue;
      var before = 0; for (var b = k - lead; b < k - 1; b++) before += e[b];
      before /= (lead - 1);
      var contrast = e[k] / Math.max(before, peak * 1e-6);   // attack sharpness
      if (contrast > bestScore) { bestScore = contrast; best = k; }
    }
    if (best == null || bestScore < 4) return null;
    return { frame: best, sample: best * fe.hop, contrast: bestScore };
  }

  function envelope(x, sr, smoothMs) {
    var w = Math.max(1, Math.round(sr * smoothMs / 1000));
    var out = new Float32Array(x.length);
    var acc = 0;
    for (var i = 0; i < x.length; i++) {
      acc += Math.abs(x[i]);
      if (i >= w) acc -= Math.abs(x[i - w]);
      out[i] = acc / Math.min(i + 1, w);
    }
    return out;
  }

  function transientReport(x, sr) {
    var t = bestTransient(x, sr);
    if (!t) return { found: false };
    var t0 = t.sample;
    var env = envelope(x, sr, 0.5);
    // direct peak: strongest sample within +-2 ms of the frame peak
    var win = Math.round(sr * 0.002);
    var d0 = t0, dmax = 0;
    for (var i = Math.max(0, t0 - win); i < Math.min(x.length, t0 + win); i++) {
      if (env[i] > dmax) { dmax = env[i]; d0 = i; }
    }
    function energy(a, b) {
      a = Math.max(0, a); b = Math.min(x.length, b);
      var s = 0; for (var i = a; i < b; i++) s += x[i] * x[i]; return s;
    }
    var ms = function (m) { return Math.round(sr * m / 1000); };
    // direct-to-reverberant: direct window ~2.5 ms vs the tail out to 1 s
    var dEnd = d0 + ms(2.5);
    var tailEnd = Math.min(x.length, d0 + ms(1000));
    var eDirect = energy(d0 - ms(0.5), dEnd);
    var eRev = energy(dEnd, tailEnd);
    var drr = eRev > 0 ? 10 * Math.log10(eDirect / eRev) : null;
    // clarity C80: early 0..80 ms vs late 80..end
    var eEarly = energy(d0, d0 + ms(80));
    var eLate = energy(d0 + ms(80), tailEnd);
    var c80 = eLate > 0 ? 10 * Math.log10(eEarly / eLate) : null;
    // early reflections: envelope maxima 2..60 ms after direct, above 10% of
    // direct, spaced >= 1.5 ms apart.
    // A reflection is a genuine new arrival: a rise that clears the dip
    // before it. Tracking the valley since the last accepted peak rejects
    // the ripple that sits on a smooth decay and would read as phantom walls.
    var refs = [];
    var from = d0 + ms(3), to = d0 + ms(60);
    var minGap = ms(2), last = -minGap;
    var thresh = dmax * 0.12;
    var valley = env[from];
    for (var k = from + 1; k < Math.min(to, x.length) - 1; k++) {
      if (env[k] < valley) valley = env[k];
      if (env[k] > thresh && env[k] > env[k - 1] && env[k] >= env[k + 1]
          && env[k] >= valley * 1.8 && k - last >= minGap) {
        var delayMs = (k - d0) / sr * 1000;
        refs.push({
          delayMs: +delayMs.toFixed(1),
          pathFt: +(delayMs * FT_PER_MS).toFixed(1),
          pathM: +(delayMs * M_PER_MS).toFixed(2),
          level: +(20 * Math.log10(Math.max(env[k] / dmax, 1e-6))).toFixed(1)
        });
        last = k; valley = env[k];
      }
    }
    refs.sort(function (a, b) { return b.level - a.level; });
    return {
      found: true,
      contrast: +t.contrast.toFixed(1),
      drrDb: drr == null ? null : +drr.toFixed(1),
      c80Db: c80 == null ? null : +c80.toFixed(1),
      reflections: refs.slice(0, 6).sort(function (a, b) { return a.delayMs - b.delayMs; })
    };
  }

  // ---- passive reflection map (the crowd as sonar) ----------------------
  // Pull the room's reflections from the WHOLE recording by autocorrelation,
  // the ambient-noise / passive-imaging method. Broadband content, a crowd,
  // air, noise, is the probe. One-bit normalize to tame loud events, whiten
  // each window to suppress the source's own colour and tonal peaks,
  // autocorrelate, and average over the whole clip. Fixed room reflections
  // reinforce across windows while the ever-changing music averages away.
  // The louder the diffuse sound, the cleaner the map, opposite of the decay.
  // Delays are extra path length, not direction, and weak peaks can be echoes
  // of echoes rather than surfaces.
  function passiveReflections(x, sr) {
    // The analysis frame holds `win` samples, so the autocorrelation is
    // structurally zero past win-1 lags. The old 4096-sample frame capped the
    // reach near 60 ms (about 34 ft to a surface), which is why a hall's far
    // walls never showed. Widen the frame so the sonar can see the mid-field
    // geometry out to ~150 ms (about 85 ft to a surface). A fully diffuse tail
    // or added reverb still has no single far return to lock onto, so past the
    // early reflections it stays quiet rather than invent a wall.
    var win = Math.round(0.17 * sr);
    var maxLag = Math.round(0.15 * sr);
    var FFTN = 16384; while (FFTN < win + maxLag) FFTN <<= 1;
    maxLag = Math.min(maxLag, win - 1, FFTN - 1);
    if (x.length < win * 4) return [];
    var xb = new Float32Array(x.length);
    for (var i = 0; i < x.length; i++) xb[i] = x[i] > 0 ? 1 : (x[i] < 0 ? -1 : 0);
    var acc = new Float64Array(maxLag + 1), wins = 0;
    var maxWindows = 700, hop = win;
    var total = Math.floor((x.length - win) / hop);
    if (total > maxWindows) hop = Math.floor((x.length - win) / maxWindows);
    var W = 24;
    for (var start = 0; start + win <= x.length; start += hop) {
      var re = new Float64Array(FFTN), im = new Float64Array(FFTN);
      for (var n = 0; n < win; n++) re[n] = xb[start + n];
      fft(re, im);
      var mag = new Float64Array(FFTN);
      for (var k = 0; k < FFTN; k++) mag[k] = re[k] * re[k] + im[k] * im[k];
      // partial whitening: divide power by its box-smoothed self (prefix sum)
      var pre = new Float64Array(FFTN + 1);
      for (var k = 0; k < FFTN; k++) pre[k + 1] = pre[k] + mag[k];
      for (var k = 0; k < FFTN; k++) {
        var a = Math.max(0, k - W), b = Math.min(FFTN, k + W + 1);
        var smooth = (pre[b] - pre[a]) / (b - a);
        mag[k] = mag[k] / (smooth + 1e-9);
      }
      // autocorrelation = transform of the (whitened) power spectrum
      var r2 = Float64Array.from(mag), i2 = new Float64Array(FFTN);
      fft(r2, i2);
      for (var k = 0; k <= maxLag; k++) acc[k] += r2[k] / FFTN;
      wins++;
      if (wins >= maxWindows + 2) break;
    }
    if (wins === 0) return [];
    var z = acc[0] || 1;
    for (var k = 0; k <= maxLag; k++) acc[k] /= z;
    var peaks = [], lo = Math.round(0.003 * sr);
    for (var k = lo + 1; k < maxLag - 1; k++) {
      if (acc[k] > acc[k - 1] && acc[k] >= acc[k + 1] && acc[k] > 0.02) {
        var delayMs = k / sr * 1000;
        peaks.push({
          delayMs: +delayMs.toFixed(1),
          pathFt: +(delayMs * FT_PER_MS).toFixed(1),
          pathM: +(delayMs * M_PER_MS).toFixed(2),
          strength: +acc[k].toFixed(3)
        });
      }
    }
    peaks.sort(function (a, b) { return b.strength - a.strength; });
    return peaks.slice(0, 6).sort(function (a, b) { return a.delayMs - b.delayMs; });
  }

  // ---- tone, spoken in the lens vocabulary -------------------------------
  // Offline FFT so we don't have to play the clip in real time. The threshold
  // constants mirror the audio texture lens so the words line up.

  function fft(re, im) {
    var n = re.length, j = 0;
    for (var i = 0; i < n - 1; i++) {
      if (i < j) { var tr = re[i]; re[i] = re[j]; re[j] = tr; var ti = im[i]; im[i] = im[j]; im[j] = ti; }
      var m = n >> 1;
      while (m >= 1 && j >= m) { j -= m; m >>= 1; }
      j += m;
    }
    for (var len = 2; len <= n; len <<= 1) {
      var ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (var s = 0; s < n; s += len) {
        var cr = 1, ci = 0;
        for (var k = 0; k < len / 2; k++) {
          var a = s + k, b = s + k + len / 2;
          var tr2 = cr * re[b] - ci * im[b], ti2 = cr * im[b] + ci * re[b];
          re[b] = re[a] - tr2; im[b] = im[a] - ti2;
          re[a] += tr2; im[a] += ti2;
          var ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }

  // Inverse FFT via the forward transform: conjugate, forward, conjugate, scale.
  function ifft(re, im) {
    var n = re.length;
    for (var i = 0; i < n; i++) im[i] = -im[i];
    fft(re, im);
    for (var i = 0; i < n; i++) { re[i] /= n; im[i] = -im[i] / n; }
  }

  // Vocal-anchored reflection map. The lead vocal is panned dead centre, so the
  // mid channel (L+R)/2 is a vocal-dominant reference: an illuminator of
  // opportunity, the way passive radar uses a known transmitter. Cross-correlate
  // each channel against that reference (matched filter) to pull delayed copies
  // of the vocal, its reflections. The delay is range; the left/right balance of
  // the match is bearing. Front/back and height can't come from two channels, so
  // this is a top-down plan view, not a full 3D model.
  function vocalAnchoredMap(L, R, sr) {
    var n = Math.min(L.length, R.length);
    var win = 4096, maxLag = Math.min(win - 1, Math.round(0.15 * sr));
    var FFTN = 16384; while (FFTN < win + maxLag) FFTN <<= 1;
    if (n < win * 4) return null;
    var mid = new Float32Array(n), midE = 0;
    for (var i = 0; i < n; i++) { var m = (L[i] + R[i]) * 0.5; mid[i] = m; midE += m * m; }
    if (midE <= 1e-9) return null;   // no centre content to anchor on

    function xcorr(a) {
      var acc = new Float64Array(maxLag + 1), ea = 0, er = 0, wins = 0, maxWindows = 400, hop = win;
      var total = Math.floor((n - win) / hop);
      if (total > maxWindows) hop = Math.floor((n - win) / maxWindows);
      for (var start = 0; start + win <= n; start += hop) {
        var ar = new Float64Array(FFTN), ai = new Float64Array(FFTN), br = new Float64Array(FFTN), bi = new Float64Array(FFTN);
        for (var k = 0; k < win; k++) { ar[k] = a[start + k]; br[k] = mid[start + k]; ea += a[start + k] * a[start + k]; er += mid[start + k] * mid[start + k]; }
        fft(ar, ai); fft(br, bi);
        var pr = new Float64Array(FFTN), pi = new Float64Array(FFTN);
        for (var k = 0; k < FFTN; k++) { pr[k] = ar[k] * br[k] + ai[k] * bi[k]; pi[k] = ai[k] * br[k] - ar[k] * bi[k]; }
        ifft(pr, pi);
        for (var Lg = 0; Lg <= maxLag; Lg++) acc[Lg] += pr[Lg];
        wins++; if (wins >= maxWindows + 2) break;
      }
      var norm = Math.sqrt(ea * er) || 1;
      for (var Lg = 0; Lg <= maxLag; Lg++) acc[Lg] /= norm;
      return acc;
    }

    var aL = xcorr(L), aR = xcorr(R);
    var lo = Math.round(0.003 * sr), refs = [];
    for (var k = lo + 1; k < maxLag - 1; k++) {
      var c = (aL[k] + aR[k]) * 0.5;
      var cPrev = (aL[k - 1] + aR[k - 1]) * 0.5, cNext = (aL[k + 1] + aR[k + 1]) * 0.5;
      if (c > cPrev && c >= cNext && c > 0.03) {
        var sum = aL[k] + aR[k];
        var bearing = sum > 1e-9 ? (aL[k] - aR[k]) / sum : 0;   // +1 full left, -1 full right
        bearing = Math.max(-1, Math.min(1, bearing));
        var side = Math.abs(bearing) < 0.15 ? "center" : (bearing > 0 ? "left" : "right");
        var delayMs = k / sr * 1000;
        refs.push({
          delayMs: +delayMs.toFixed(1),
          pathFt: +(delayMs * FT_PER_MS).toFixed(1),
          pathM: +(delayMs * M_PER_MS).toFixed(2),
          surfaceFt: +(delayMs * FT_PER_MS / 2).toFixed(1),
          bearing: +bearing.toFixed(2),
          side: side,
          strength: +c.toFixed(3)
        });
      }
    }
    refs.sort(function (a, b) { return b.strength - a.strength; });
    refs = refs.slice(0, 10).sort(function (a, b) { return a.delayMs - b.delayMs; });
    return refs.length ? { reflections: refs, maxSurfaceFt: +(maxLag / sr * 1000 * FT_PER_MS / 2).toFixed(0) } : null;
  }

  // Tone, overall and from the tail alone. The overall colour blends source
  // and room. The quiet decaying frames, where the source has mostly gone and
  // the reverb is what's left, carry the ROOM's own colour, which is the part
  // that says why the space sounds the way it does.
  function toneWords(x, sr) {
    var FFT = 2048, nyq = sr / 2, hop = FFT;
    var win = new Float32Array(FFT);
    for (var i = 0; i < FFT; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT - 1));
    var fr = [], prevMag = null;
    for (var start = 0; start + FFT <= x.length; start += hop) {
      var re = new Float64Array(FFT), im = new Float64Array(FFT), e = 0;
      for (var n = 0; n < FFT; n++) { var sv = x[start + n] * win[n]; re[n] = sv; e += sv * sv; }
      if (e < 1e-9) { prevMag = null; continue; }
      fft(re, im);
      var half = FFT >> 1, mag = new Float64Array(half), msum = 0, csum = 0;
      for (var b = 0; b < half; b++) { var m = Math.sqrt(re[b] * re[b] + im[b] * im[b]); mag[b] = m; msum += m; csum += m * (b / half * nyq); }
      if (msum <= 0) { prevMag = null; continue; }
      var centroid = csum / msum, sp = 0;
      for (var b2 = 0; b2 < half; b2++) { var f = b2 / half * nyq - centroid; sp += mag[b2] * f * f; }
      var spread = Math.sqrt(sp / msum);
      var flux = 0;
      if (prevMag) for (var b3 = 0; b3 < half; b3++) { var d = mag[b3] - prevMag[b3]; if (d > 0) flux += d; }
      prevMag = mag;
      fr.push({ c: centroid / nyq, s: spread / nyq, flux: flux / half, e: e });
    }
    if (!fr.length) return { qualities: [], centroidHz: null, tailQualities: [], tailCentroidHz: null };
    function words(cN, sN, fN) {
      var w = [], hz = cN * nyq;
      // Absolute frequency, not a fraction of Nyquist: the old ratio made the
      // threshold move with sample rate (0.22 was ~5.3 kHz at 48k), so ordinary
      // bright mixes around 3 kHz read as dark. These cutoffs are in Hz.
      if (hz >= 2600) w.push("bright");
      else if (hz <= 1100) w.push("dark");
      else w.push("balanced");
      w.push(sN >= 0.18 ? "thick" : "thin");
      if (fN >= 0.004) w.push("rough");
      if ((fN * 40 + sN) >= 0.55) w.push("tense");
      return w;
    }
    function avg(sel) { var c = 0, s = 0, f = 0, k = 0; for (var i = 0; i < fr.length; i++) if (sel(fr[i])) { c += fr[i].c; s += fr[i].s; f += fr[i].flux; k++; } return k ? { cN: c / k, sN: s / k, fN: f / k, n: k } : null; }
    var all = avg(function () { return true; });
    var es = fr.map(function (o) { return o.e; }).sort(function (a, b) { return a - b; });
    var loThresh = es[Math.floor(es.length * 0.35)];
    var tail = avg(function (o) { return o.e <= loThresh; });
    var out = { qualities: words(all.cN, all.sN, all.fN), centroidHz: Math.round(all.cN * nyq), tailQualities: [], tailCentroidHz: null };
    if (tail && tail.n >= 4) { out.tailQualities = words(tail.cN, tail.sN, tail.fN); out.tailCentroidHz = Math.round(tail.cN * nyq); }
    return out;
  }

  // Why the room acts the way it does: map the measured features to physical
  // causes. Honest, plain language, only what the numbers support.
  function physicalCauses(refls, passive, drr, c80, rtLow, rtHigh, tailTone, decayTrusted) {
    var out = [], surf = [];
    (refls || []).forEach(function (r) { surf.push(r.delayMs); });
    (passive || []).forEach(function (r) { surf.push(r.delayMs); });
    if (surf.length) {
      var early = surf.filter(function (d) { return d <= 30; }).length;
      if (early >= 2) out.push("Strong early reflections under 30 ms, so close hard boundaries, a stage deck, a low ceiling, side walls, or nearby surfaces. That adds intimacy, and if they're loud it can harden the sound.");
    }
    if (c80 != null && c80 <= -4 && (drr == null || drr <= -12)) out.push("A long tail with little direct sound, so a large enclosed volume with hard reflective surfaces, stone, concrete, plaster, glass, or bare wood, and not much soft absorption.");
    else if (c80 != null && c80 >= 2) out.push("The direct sound sits well ahead of the room, so a smaller or well-damped space, or mics placed close.");
    // The frequency-balance and tail-texture causes are read off the decay fit.
    // When that fit is untrustworthy the band numbers are noise, so none of
    // these claims hold. Skip them rather than explain a reading that isn't real.
    if (decayTrusted && rtLow != null && rtHigh != null) {
      if (rtHigh < rtLow * 0.8) out.push("Highs die faster than lows, the natural signature of soft absorption up top, curtains, an audience, soft furnishings, or scattering surfaces.");
      else if (rtHigh > rtLow * 1.1) out.push("Highs ring longer than lows, which is unusual in a real room, it usually means hard bright surfaces like glass or tile, or that bright sustained material is inflating the high band.");
      else out.push("Highs and lows decay at about the same rate, which points to hard reflective surfaces with little high-frequency absorption, glass, tile, or bare plaster.");
    }
    if (decayTrusted && tailTone && tailTone.length) {
      if (tailTone.indexOf("rough") >= 0) out.push("The tail is rough, which usually means parallel hard walls or regular reflection spacing, a flutter or slapback.");
      if (tailTone.indexOf("tense") >= 0) out.push("The tail is tense, energy stacking at particular frequencies, room modes or a structural resonance.");
    }
    return out;
  }

  // ---- guess the space ---------------------------------------------------
  // The idea Dusty is after: the sound tells you the environment. RT60 sets
  // the liveness and rough size when it's trustworthy. When it isn't, the
  // direct-to-reverberant ratio and clarity carry the read, because a heavily
  // reverberant field means a big live room whatever the decay number did.
  // Reflection distances give the scale: each is roughly twice the distance to
  // a surface, so the farthest one is a floor on the room's size.
  function classifySpace(rt, rtConf, refls, passive, drr, c80) {
    var reasons = [], surf = [];
    (refls || []).forEach(function (r) { surf.push(r.pathFt / 2); });
    (passive || []).forEach(function (r) { surf.push(r.pathFt / 2); });
    var nearest = surf.length ? Math.min.apply(null, surf) : null;
    var farthest = surf.length ? Math.max.apply(null, surf) : null;
    var rtTrusted = (rtConf === "solid" || rtConf === "fair") && rt != null;

    var live;
    if (rtTrusted) {
      if (rt < 0.3) live = 0; else if (rt < 0.6) live = 1; else if (rt < 1.0) live = 2;
      else if (rt < 1.8) live = 3; else if (rt < 2.8) live = 4; else live = 5;
      reasons.push("a decay of " + rt.toFixed(2) + " seconds");
    } else {
      var score = (c80 != null) ? c80 : (drr != null ? drr : null);
      if (score == null) live = (rt != null) ? (rt < 1.0 ? 2 : (rt < 2.0 ? 3 : 4)) : 2;
      else if (score > 4) live = 0; else if (score > 0) live = 1; else if (score > -3) live = 2;
      else if (score > -6) live = 3; else if (score > -10) live = 4; else live = 5;
      if (c80 != null) reasons.push("a clarity (C80) of " + c80 + " dB");
      if (drr != null) reasons.push("a direct-to-room of " + drr + " dB");
      if (rt != null) reasons.push("a decay near " + rt.toFixed(1) + " seconds, used only as a hint since it wasn't solid");
    }

    var TYPES = [
      "a small, enclosed or treated space, like a booth, a car, or a closet",
      "an ordinary room, like a bedroom, an office, or a living room",
      "a medium room, like a classroom, a restaurant, or a conference room",
      "a large live room or a small hall, like a theatre, a club, or a church",
      "a large hall or a big church",
      "a very large, hard, reverberant space, like a cathedral, an arena, or a cave"
    ];

    var sizeNote = null;
    if (farthest != null) {
      if (farthest < 6) sizeNote = "Surfaces sit close, within about " + Math.round(farthest) + " feet, so it's a small space.";
      else sizeNote = "Reflections run out to at least " + Math.round(farthest) + " feet to the farthest surface it caught, so the room is at least that big in one direction.";
      if (nearest != null && nearest < 4) sizeNote += " The nearest surface is only a few feet off, which usually means the mic sat close to a wall, the floor, or the players.";
    }

    var conf = (rtTrusted && farthest != null) ? "good" : ((c80 != null || drr != null || farthest != null) ? "rough" : "weak");

    return {
      guess: TYPES[live], liveness: live, reasons: reasons, confidence: conf, sizeNote: sizeNote,
      nearestFt: nearest != null ? +nearest.toFixed(1) : null,
      farthestFt: farthest != null ? +farthest.toFixed(1) : null
    };
  }

  // ---- stereo spatial read -----------------------------------------------
  // One mic gives path length, not direction. Two channels give width. The
  // mid/side split and the inter-channel correlation measure how much sound
  // arrives from the sides rather than straight ahead. Low correlation, lots
  // of side energy, is lateral reflection, which is exactly what makes a space
  // feel wide and enveloping. It's the basis of the spaciousness measures used
  // to rate concert halls. This is the overall stereo image; isolating the
  // late field alone would be a later pass.
  function stereoRead(L, R) {
    var n = Math.min(L.length, R.length);
    var mE = 0, sE = 0, lE = 0, rE = 0, cross = 0;
    for (var i = 0; i < n; i++) {
      var l = L[i], r = R[i], m = (l + r) * 0.5, s = (l - r) * 0.5;
      mE += m * m; sE += s * s; lE += l * l; rE += r * r; cross += l * r;
    }
    if (mE <= 1e-9 && sE <= 1e-9) return { available: true, silent: true };
    var sideDb = 10 * Math.log10((sE + 1e-12) / (mE + 1e-12));
    var corr = cross / Math.sqrt((lE + 1e-12) * (rE + 1e-12));
    var balanceDb = 10 * Math.log10((lE + 1e-12) / (rE + 1e-12));
    var width;
    if (sideDb < -15 || corr > 0.9) width = "narrow, nearly mono";
    else if (sideDb < -9) width = "moderate width";
    else if (sideDb < -3) width = "wide";
    else width = "very wide and enveloping";
    var lean = Math.abs(balanceDb) < 2 ? "centred" : (balanceDb > 0 ? "leans to the left" : "leans to the right");
    var corrWord = corr >= 0.85 ? "highly correlated"
      : corr >= 0.55 ? "fairly correlated"
      : corr >= 0.2 ? "loosely correlated"
      : "nearly uncorrelated";
    return {
      available: true, silent: false, width: width, lean: lean, corrWord: corrWord,
      correlation: +corr.toFixed(2), sideDb: +sideDb.toFixed(1), balanceDb: +balanceDb.toFixed(1)
    };
  }

  // ---- compose -----------------------------------------------------------

  function analyzeBuffer(buf, opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var sr = buf.sampleRate;
      var x = downmix(buf);
      var notes = [];

      // A real room decays low >= mid >= high. When the bands fall out of that
      // order, slow sustained notes are being counted as room decay.
      function monotone(lo, md, hi) {
        if (lo == null || md == null || hi == null) return null;
        if (md > lo * 1.15) return false;
        if (hi > md * 1.15) return false;
        if (hi > lo * 1.15) return false;
        return true;
      }

      var broad, low, mid, high, totalDecays, mono, confReasons = [], confLevel;

      if (opts.impulse) {
        // Treat the file as an impulse response: the single decay IS the
        // measurement, so the count-based confidence doesn't apply. Confidence
        // comes from how far the decay falls (its dynamic range) instead.
        var bB = rt60IR(x, sr, "broadband"), loB = rt60IR(x, sr, "low"),
            mdB = rt60IR(x, sr, "mid"), hiB = rt60IR(x, sr, "high");
        broad = { rt60: bB.rt60, decays: bB.rt60 != null ? 1 : 0 };
        low = { rt60: loB.rt60 }; mid = { rt60: mdB.rt60 }; high = { rt60: hiB.rt60 };
        totalDecays = broad.decays;
        mono = monotone(low.rt60, mid.rt60, high.rt60);
        if (bB.rt60 == null) {
          confLevel = "none";
          notes.push("This file doesn't read as an impulse response. An IR is a single sharp onset followed by a clean decay into silence. If it's a music recording, use the normal path instead.");
        } else {
          var dr = bB.dr || 0;
          if (dr < 30) confReasons.push("the decay spans only about " + Math.round(dr) + " dB before the noise floor, so the tail is short or noisy");
          if (mono === false) confReasons.push("the bands aren't in room order, unusual for a real impulse response");
          if (dr >= 40 && mono !== false) confLevel = "solid";
          else if (dr >= 25) confLevel = "fair";
          else confLevel = "unreliable";
          notes.push("Measured as an impulse response, Schroeder integration of the single decay, the standard RT60 method. No note releases to confuse, so this reads the room directly. The decay spans about " + Math.round(dr) + " dB.");
        }
      } else {
        broad = rt60Band(x, sr, "broadband");
        low = rt60Band(x, sr, "low");
        mid = rt60Band(x, sr, "mid");
        high = rt60Band(x, sr, "high");
        totalDecays = broad.decays;
        mono = monotone(low.rt60, mid.rt60, high.rt60);
        if (totalDecays === 0) confLevel = "none";
        else {
          if (totalDecays < 15) confReasons.push("only " + totalDecays + " decay" + (totalDecays === 1 ? "" : "s") + " found, too few to average reliably");
          if (mono === false) confReasons.push("the frequency bands aren't in room order (low should ring longest), so sustained or legato notes are likely being read as the room rather than the hall");
          if (totalDecays >= 30 && mono) confLevel = "solid";
          else if (totalDecays >= 15 && mono !== false) confLevel = "fair";
          else confLevel = "unreliable";
        }
        if (totalDecays === 0) {
          var reasonText = {
            shallow: "too shallow to fit", brief: "too brief",
            smallDrop: "didn't fall far enough before the next sound covered them",
            flat: "not actually falling", wobbly: "too wobbly to trust",
            range: "gave implausible times"
          };
          var rej = broad.rejects || {}, top = null, topN = 0;
          for (var rk in rej) { if (rej[rk] > topN) { topN = rej[rk]; top = rk; } }
          if (broad.candidates > 0 && top) {
            notes.push("Found " + broad.candidates + " falling passage" + (broad.candidates === 1 ? "" : "s") + ", but none qualified. Most were " + (reasonText[top] || top) + ". Likely the source is compressed or limited (streaming and broadcast flatten the tails), or the room is very dead. A rawer or more dynamic recording reads better.");
          } else {
            notes.push("No falling passages at all. The clip is probably near-constant in level, very short, or very quiet. A recording with dynamics, loud passages that ease off, is what it needs.");
          }
        }
        else if (totalDecays < 3) notes.push("Only " + totalDecays + " usable decay" + (totalDecays === 1 ? "" : "s") + " found, so the decay numbers are a rough read. A longer clip with more phrase endings would tighten them.");
        else notes.push("Decay read from " + totalDecays + " falling passages across the clip, no silence required, which is how a live hall recording is measured.");
      }

      if (confLevel === "unreliable") notes.push("Decay confidence is low: " + confReasons.join("; ") + ". Treat the decay numbers as a guess, not a measurement. A longer clip with crisp, detached endings reads far better than sustained or legato material.");
      else if (confLevel === "fair" && confReasons.length) notes.push("Decay confidence is fair: " + confReasons.join("; ") + ".");

      var tr = transientReport(x, sr);
      if (!tr.found) notes.push("No clean attack stood out, so direct-to-reverberant, clarity, and reflection distances are unavailable. A hard transient with quiet before it is what those need.");
      else notes.push("Reflection distances are extra PATH length, not direction. One channel can't tell you which wall, only that a surface sits that far of bounce away.");

      var tone = toneWords(x, sr);
      notes.push("Tone is the overall colour of the recording, room and source together. Pure room colour would need the decay tails alone, which is a later pass.");

      // Passive reflection map, from the whole recording. The part of the room
      // a crowd can't hide: its geometry. Skipped for an IR (its own reflection
      // panel is already clean).
      var passive = opts.impulse ? [] : passiveReflections(x, sr);
      if (passive.length) notes.push("The passive map reads the room's reflections from the whole recording by autocorrelation, using the crowd and ambient sound as the probe. It now reaches to about 170 ft of path length, roughly an 85 ft surface, so it can see a hall's mid-field, not just the stage area. More diffuse sound sharpens it. The distances are extra path length, not direction; weaker peaks can be echoes of echoes rather than surfaces; and a fully diffuse tail or added reverb has no single far return, so past the early reflections it stays quiet rather than guess.");

      var space = classifySpace(broad.rt60, confLevel,
        tr.found ? tr.reflections : [], passive,
        tr.found ? tr.drrDb : null, tr.found ? tr.c80Db : null);

      var decayTrusted = (confLevel === "solid" || confLevel === "fair");
      var causes = physicalCauses(
        tr.found ? tr.reflections : [], passive,
        tr.found ? tr.drrDb : null, tr.found ? tr.c80Db : null,
        low.rt60, high.rt60, tone.tailQualities, decayTrusted);

      var stereo = (buf.numberOfChannels >= 2)
        ? stereoRead(buf.getChannelData(0), buf.getChannelData(1))
        : { available: false };
      var vocalMap = (buf.numberOfChannels >= 2 && !opts.impulse)
        ? vocalAnchoredMap(buf.getChannelData(0), buf.getChannelData(1), sr)
        : null;
      if (vocalMap) notes.push("The map uses the centred lead vocal as a reference signal (an illuminator of opportunity, like passive radar) and cross-correlates each channel against it. Each dot is a reflection: its distance is path length, its left/right is bearing off the vocal's centre. Front/back and height aren't recoverable from two channels, so this is a top-down plan view, not a full 3D model.");
      if (stereo.available && !stereo.silent) {
        var wideImage = (stereo.width === "wide" || stereo.width === "very wide and enveloping");
        if (wideImage && stereo.correlation < 0.5)
          causes.push("Wide image and the two channels are " + stereo.corrWord + ", so sound reaches the mics from many directions. That lateral energy is what makes a space feel wide and enveloping, the mark of a good hall.");
        else if (wideImage)
          causes.push("The image is wide but the channels are still " + stereo.corrWord + " (" + stereo.correlation + "). That much shared signal usually means the width comes from mixing, panning, or a stereo-miked source, not from a diffuse hall field arriving from all sides.");
        else if (stereo.width === "narrow, nearly mono")
          causes.push("The two channels are nearly identical, so almost no lateral sound. That means a small or dead space, or a close, centred mic setup, with little reflection off the sides.");
      }

      var blind = opts.impulse ? null : rt60Blind(x, sr);
      if (blind && blind.roomTailSec > blind.typicalSec + 0.3)
        notes.push("On this dense material the ordinary decay reads short because note-offs outrun the room. The slow tail of the decay spread puts the room's own ring at a floor of about " + blind.roomTailSec.toFixed(1) + " s (the true figure is at or above that). A clip with more space in it would tighten this.");

      resolve({
        sampleRate: sr,
        durationSec: +(buf.length / sr).toFixed(1),
        space: space,
        stereo: stereo,
        physicalCauses: causes,
        rt60: {
          broadband: broad.rt60, low: low.rt60, mid: mid.rt60, high: high.rt60,
          decaysUsed: totalDecays,
          confidence: confLevel || "none",
          confidenceReasons: confReasons,
          roomTailSec: blind ? blind.roomTailSec : null,
          typicalSec: blind ? blind.typicalSec : null
        },
        directToReverberantDb: tr.found ? tr.drrDb : null,
        clarityC80Db: tr.found ? tr.c80Db : null,
        reflections: tr.found ? tr.reflections : [],
        transientContrast: tr.found ? tr.contrast : null,
        passiveReflections: passive,
        vocalMap: vocalMap,
        tone: tone,
        speedOfSound: C_MS,
        notes: notes
      });
    });
  }

  function decode(arrayBuffer) {
    return new Promise(function (resolve, reject) {
      var ctx = AC();
      ctx.decodeAudioData(arrayBuffer,
        function (buf) { try { ctx.close(); } catch (e) {} resolve(buf); },
        function (err) { try { ctx.close(); } catch (e) {} reject(err || new Error("could not decode audio")); });
    });
  }

  function analyzeFile(file, opts) {
    return file.arrayBuffer().then(decode).then(function (buf) { return analyzeBuffer(buf, opts); });
  }

  // Analyze a file as a measured impulse response (a hall IR, a balloon pop,
  // a starter pistol). The decisive ground-truth test, no mics or mix to
  // confound it.
  function analyzeIR(file, opts) {
    opts = opts || {}; opts.impulse = true;
    return analyzeFile(file, opts);
  }

  // Record one stream, then analyze. Shared by the mic and tab-capture paths.
  // Any video track (display capture always carries one) is dropped; only the
  // audio is kept. Two modes: a fixed number of seconds, or manual stop, where
  // it runs until opts.register's stop function is called (or the safety cap).
  // A longer capture gives more decays to average, so a steadier reading.
  function recordStream(stream, opts) {
    opts = opts || {};
    var manual = !!opts.manualStop;
    var maxSeconds = opts.maxSeconds || (manual ? 600 : (opts.seconds || 15));
    return new Promise(function (resolve, reject) {
      var audioTracks = stream.getAudioTracks();
      if (!audioTracks.length) {
        stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
        reject(new Error("no audio in the shared source"));
        return;
      }
      stream.getVideoTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
      var audioStream = new MediaStream(audioTracks);
      var chunks = [];
      var mr;
      try { mr = new MediaRecorder(audioStream); }
      catch (e) { stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e2) {} }); reject(e); return; }
      var done = false, iv = null;
      function clearTimer() { if (iv) { clearInterval(iv); iv = null; } }
      function stopRec() { clearTimer(); if (!done && mr.state !== "inactive") { try { mr.stop(); } catch (e) {} } }
      mr.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
      mr.onstop = function () {
        done = true; clearTimer();
        stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
        var blob = new Blob(chunks, { type: mr.mimeType || "audio/webm" });
        analyzeFile(blob, opts).then(resolve, reject);
      };
      // If the user ends the share early, finish with what we captured.
      audioTracks[0].addEventListener("ended", stopRec);
      // Hand the caller a way to stop a manual capture on demand.
      if (opts.register) try { opts.register(stopRec); } catch (e) {}
      mr.start();
      var started = Date.now();
      if (opts.onElapsed) opts.onElapsed(0);
      if (!manual && opts.onCountdown) opts.onCountdown(opts.seconds || 15);
      iv = setInterval(function () {
        var el = (Date.now() - started) / 1000;
        if (opts.onElapsed) opts.onElapsed(Math.floor(el));
        if (!manual && opts.onCountdown) opts.onCountdown(Math.max(0, Math.ceil((opts.seconds || 15) - el)));
        if (el >= maxSeconds) stopRec();
      }, 500);
    });
  }

  function recordAndAnalyze(opts) {
    opts = opts || {};
    return navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    }).then(function (stream) { return recordStream(stream, opts); });
  }

  // Capture a tab or app (Spotify, YouTube) and read the room baked into that
  // recording. Desktop Chrome and Edge only. getDisplayMedia needs a video
  // request to offer audio, so we ask for both and keep only the audio.
  function tabCaptureAvailable() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  }
  function recordTabAndAnalyze(opts) {
    opts = opts || {};
    if (!tabCaptureAvailable()) return Promise.reject(new Error("tab capture needs desktop Chrome or Edge"));
    return navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
    }).then(function (stream) {
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
        throw new Error("No tab audio was shared. In the picker choose a Tab, then turn on Share tab audio.");
      }
      return recordStream(stream, opts);
    });
  }

  g.BBRoom = {
    analyzeFile: analyzeFile,
    analyzeIR: analyzeIR,
    analyzeBuffer: analyzeBuffer,
    recordAndAnalyze: recordAndAnalyze,
    recordTabAndAnalyze: recordTabAndAnalyze,
    tabCaptureAvailable: tabCaptureAvailable,
    speedOfSound: C_MS
  };
})(typeof window !== "undefined" ? window : globalThis);
