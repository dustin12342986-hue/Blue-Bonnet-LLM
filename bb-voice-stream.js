/* bb-voice-stream.js — one mic stream, two jobs.
 *
 * Replaces the browser's SpeechRecognition for conversation. The browser
 * recognizer insisted on opening its OWN mic, which fought the voice-texture
 * stream and dropped words on Android. Here a SINGLE getUserMedia stream feeds
 * both: the texture analysis reads it locally, and the same audio streams to
 * Deepgram for accurate, real-time transcription. No second mic, no contention,
 * every word.
 *
 * Auth never exposes the Deepgram key. The browser asks the Cloudflare worker
 * for a short-lived token (the worker calls POST /v1/auth/grant with the real
 * key), then opens the Deepgram socket with that token in the
 * Sec-WebSocket-Protocol header. A raw key uses the "token" subprotocol; the
 * short-lived JWT uses "bearer". We try bearer first and fall back to token,
 * so it connects whichever the worker hands back.
 *
 * Public API:
 *   BBVoiceStream.configure({ tokenUrl })
 *   BBVoiceStream.available()
 *   BBVoiceStream.start({ onInterim, onFinal, onUtteranceEnd, onTexture, onError, onOpen })
 *        -> Promise<{ stop() }>
 *
 * It computes nothing about meaning and changes no matching code.
 */
(function (g) {
  var TOKEN_URL = null;

  function configure(opts) { if (opts && opts.tokenUrl) TOKEN_URL = opts.tokenUrl; }
  function available() { return !!TOKEN_URL; }

  var WORKLET_SRC =
    "class BBCap extends AudioWorkletProcessor{" +
    "process(i){var c=i[0];if(c&&c[0]){this.port.postMessage(c[0].slice(0));}return true;}}" +
    "registerProcessor('bb-cap',BBCap);";

  function floatToInt16(f32) {
    var out = new Int16Array(f32.length);
    for (var i = 0; i < f32.length; i++) {
      var s = f32[i] < -1 ? -1 : f32[i] > 1 ? 1 : f32[i];
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  async function getToken() {
    var ctrl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    var t = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, 8000) : null;
    try {
      var res = await fetch(TOKEN_URL, ctrl ? { method: "POST", signal: ctrl.signal } : { method: "POST" });
      if (!res.ok) throw new Error("token endpoint " + res.status);
      var data = await res.json();
      var tok = data.access_token || data.token || data.key;
      if (!tok) throw new Error("no token in response");
      return tok;
    } finally { if (t) clearTimeout(t); }
  }

  // Open the socket, trying the JWT scheme first then the raw-key scheme.
  function connectOnce(url, proto, token) {
    return new Promise(function (resolve, reject) {
      var ws;
      try { ws = new WebSocket(url, [proto, token]); } catch (e) { reject(e); return; }
      ws.binaryType = "arraybuffer";
      var settled = false;
      // No timeout here means a socket that connects but never finishes the
      // handshake hangs the whole engine forever. Give up fast so the caller
      // can fall back to the browser recognizer.
      var timer = setTimeout(function () {
        if (!settled) { settled = true; try { ws.close(); } catch (e) {} reject(new Error("connect timeout")); }
      }, 6000);
      ws.onopen = function () { if (!settled) { settled = true; clearTimeout(timer); resolve(ws); } };
      ws.onclose = function () { if (!settled) { settled = true; clearTimeout(timer); reject(new Error("closed before open")); } };
      ws.onerror = function () { if (!settled) { settled = true; clearTimeout(timer); try { ws.close(); } catch (e) {} reject(new Error("ws error")); } };
    });
  }

  async function connect(url, token) {
    try { return await connectOnce(url, "bearer", token); }
    catch (e) { return await connectOnce(url, "token", token); }
  }

  async function start(cb) {
    cb = cb || {};
    var token = await getToken();

    var stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });

    var ctx;
    try { ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 }); }
    catch (e) { ctx = new (window.AudioContext || window.webkitAudioContext)(); }
    var rate = ctx.sampleRate;
    var source = ctx.createMediaStreamSource(stream);

    var url = "wss://api.deepgram.com/v1/listen"
      + "?encoding=linear16&sample_rate=" + rate + "&channels=1"
      + "&model=nova-2&punctuate=true&smart_format=true"
      + "&interim_results=true&endpointing=300&utterance_end_ms=1000&vad_events=true";

    var ws;
    try {
      ws = await connect(url, token);
    } catch (e) {
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e2) {}
      try { ctx.close(); } catch (e2) {}
      throw e;
    }

    var closed = false, node = null, keepAlive = null, texStop = null;

    function send(int16) { if (ws.readyState === 1) { try { ws.send(int16.buffer); } catch (e) {} } }

    function teardown() {
      if (closed) return;
      closed = true;
      if (keepAlive) { clearInterval(keepAlive); keepAlive = null; }
      try { if (texStop) texStop(); } catch (e) {}
      try { if (node) node.disconnect(); } catch (e) {}
      try { source.disconnect(); } catch (e) {}
      try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
      try { ctx.close(); } catch (e) {}
    }

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type === "Results") {
        var alt = msg.channel && msg.channel.alternatives && msg.channel.alternatives[0];
        var text = (alt && alt.transcript) || "";
        if (text) {
          if (msg.is_final) { if (cb.onFinal) cb.onFinal(text); }
          else { if (cb.onInterim) cb.onInterim(text); }
        }
        if (msg.speech_final && cb.onUtteranceEnd) cb.onUtteranceEnd();
      } else if (msg.type === "UtteranceEnd") {
        if (cb.onUtteranceEnd) cb.onUtteranceEnd();
      }
    };
    ws.onerror = function () { if (cb.onError) try { cb.onError("socket error"); } catch (e) {} };
    ws.onclose = function () { teardown(); };

    if (cb.onOpen) try { cb.onOpen(); } catch (e) {}

    // Audio capture graph: worklet preferred, ScriptProcessor fallback.
    try {
      var blob = new Blob([WORKLET_SRC], { type: "application/javascript" });
      var u = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(u);
      node = new AudioWorkletNode(ctx, "bb-cap");
      node.port.onmessage = function (e) { if (!closed) send(floatToInt16(e.data)); };
      source.connect(node);
      var sink = ctx.createGain(); sink.gain.value = 0;
      node.connect(sink); sink.connect(ctx.destination);
    } catch (e) {
      node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = function (e) { if (!closed) send(floatToInt16(e.inputBuffer.getChannelData(0))); };
      source.connect(node); node.connect(ctx.destination);
    }

    keepAlive = setInterval(function () {
      if (ws.readyState === 1) { try { ws.send(JSON.stringify({ type: "KeepAlive" })); } catch (e) {} }
    }, 7000);

    // Texture: the SAME stream, read by the app's existing audio lens. One mic,
    // both features. Failure here never affects transcription.
    try {
      if (typeof g.BBAudio !== "undefined" && g.BBAudio.listen && cb.onTexture) {
        var h = g.BBAudio.listen(stream, function (m) {
          if (m && m.qualities && m.qualities.length) { try { cb.onTexture(m.qualities); } catch (e) {} }
        });
        texStop = (h && h.stop) ? h.stop : (typeof h === "function" ? h : null);
      }
    } catch (e) { texStop = null; }

    function stop() {
      try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "CloseStream" })); } catch (e) {}
      try { ws.close(); } catch (e) {}
      teardown();
    }

    return { stop: stop };
  }

  g.BBVoiceStream = { configure: configure, available: available, start: start };
})(typeof window !== "undefined" ? window : globalThis);
