// Copilote Route : surveillance du chauffeur (somnolence) avec la caméra avant du MÊME téléphone.
// Principe : on mesure l'ouverture des yeux (« rapport d'aspect de l'œil ») sur les 68 points du visage.
// Si les yeux restent fermés plus de 1,5 s → alarme forte jusqu'à ce qu'ils se rouvrent.
(function () {
  let faceapi = null, loading = null, video = null, stream = null, timer = null, active = false, external = false;
  let hooks = { onState() {}, onAlarm() {}, onAlarmEnd() {} };
  const st = { status: "off", ear: null, open: null, closedSince: 0, alarm: false, lastFace: 0, samples: [] };

  // Moteur : MediaPipe Face Landmarker (Google), avec les scores « clignement œil gauche / droit » (0 = ouvert, 1 = fermé).
  let lm = null, visionMod = null, filesetRef = null, optsRef = null, errCount = 0;
  // Si la carte graphique du téléphone pose problème : on repasse sur le processeur (plus lent mais fiable)
  async function fallbackCpu() {
    try { localStorage.setItem("copilote-mp-cpu", "1"); } catch (e) {}
    try { lm && lm.close && lm.close(); } catch (e) {}
    lm = null; st.engine = "CPU (secours)";
    try { lm = await visionMod.FaceLandmarker.createFromOptions(filesetRef, optsRef("CPU")); } catch (e) { st.error = "Moteur indisponible : " + (e && e.message || e); }
  }
  async function load() {
    if (lm) return lm;
    if (loading) return loading;
    loading = (async () => {
      const vision = await import("./lib/mp/vision_bundle.mjs");
      const fileset = await vision.FilesetResolver.forVisionTasks(new URL("lib/mp/wasm", location.href).href);
      const opts = d => ({ baseOptions: { modelAssetPath: new URL("lib/mp/face_landmarker.task", location.href).href, delegate: d },
        runningMode: "VIDEO", numFaces: 1, outputFaceBlendshapes: true, minFaceDetectionConfidence: 0.4, minFacePresenceConfidence: 0.4, minTrackingConfidence: 0.4 });
      const forceCpu = (() => { try { return localStorage.getItem("copilote-mp-cpu") === "1"; } catch (e) { return false; } })();
      if (!forceCpu) { try { lm = await vision.FaceLandmarker.createFromOptions(fileset, opts("GPU")); st.engine = "GPU"; } catch (e) { lm = null; } }
      if (!lm) { lm = await vision.FaceLandmarker.createFromOptions(fileset, opts("CPU")); st.engine = "CPU"; }
      visionMod = vision; filesetRef = fileset; optsRef = opts;
      faceapi = true; return lm;
    })();
    try { return await loading; } finally { loading = null; }
  }

  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  function ear(p) { return (dist(p[1], p[5]) + dist(p[2], p[4])) / (2 * dist(p[0], p[3]) || 1); }
  // ouverture des yeux mesurée aussi sur les points du contour (sécurité si les scores manquent)
  const L_EYE = [33, 160, 158, 133, 153, 144], R_EYE = [362, 385, 387, 263, 373, 380];
  function earMesh(pts) { const g = ix => ix.map(i => pts[i]); return (ear(g(L_EYE)) + ear(g(R_EYE))) / 2; }

  // Essaie d'ouvrir la caméra avant en plus de la caméra arrière, et vérifie que la route n'est pas coupée.
  async function openFront(roadStream, roadVideo) {
    let s = null;
    try { s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { exact: "user" }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15 } }, audio: false }); }
    catch (e) { try { s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 } }, audio: false }); } catch (e2) { return { ok: false, reason: e2.name || "erreur" }; } }
    // Est-ce vraiment une autre caméra ?
    const rt = roadStream && roadStream.getVideoTracks()[0], ft = s.getVideoTracks()[0];
    const same = rt && ft && rt.getSettings && ft.getSettings && rt.getSettings().deviceId && rt.getSettings().deviceId === ft.getSettings().deviceId;
    // La caméra de la route doit continuer d'envoyer des images
    const t0 = roadVideo ? roadVideo.currentTime : 0;
    await new Promise(r => setTimeout(r, 1500));
    const roadAlive = rt && rt.readyState === "live" && !rt.muted && (!roadVideo || roadVideo.currentTime > t0);
    if (same || !roadAlive) { s.getTracks().forEach(t => t.stop()); return { ok: false, reason: same ? "même caméra" : "route coupée", roadKilled: !roadAlive }; }
    return { ok: true, stream: s };
  }

  async function start(roadStream, roadVideo) {
    stop();
    st.status = "starting"; hooks.onState(st);
    try { await load(); } catch (e) { st.status = "error"; st.error = "La détection du visage n'a pas pu se charger."; hooks.onState(st); return { ok: false }; }
    const r = await openFront(roadStream, roadVideo);
    if (!r.ok) { st.status = "unsupported"; st.reason = r.reason; hooks.onState(st); return r; }
    stream = r.stream;
    video = document.createElement("video"); video.muted = true; video.playsInline = true; video.setAttribute("playsinline", "");
    video.style.cssText = "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;left:0;top:0";
    document.body.appendChild(video); video.srcObject = stream; await video.play().catch(() => {});
    st.samples = []; st.open = null; st.closedSince = 0; st.alarm = false; st.lastFace = 0; st.faceSeen = false; st.lostWarned = false;
    active = true; st.status = "watching"; hooks.onState(st);
    tick();
    return { ok: true };
  }

  let lastTs = 0;
  async function tick() {
    if (!active) return;
    const t = performance.now();
    try {
      if (video && video.readyState >= 2 && lm) {
        let ts = performance.now(); if (ts <= lastTs) ts = lastTs + 1; lastTs = ts;
        const res = lm.detectForVideo(video, ts);
        errCount = 0; st.error = ""; st.frames = (st.frames || 0) + 1;
        const now = performance.now();
        if (res && res.faceLandmarks && res.faceLandmarks.length) {
          let blink = null;
          const bs = res.faceBlendshapes && res.faceBlendshapes[0] && res.faceBlendshapes[0].categories;
          if (bs) { const g = n => { const c = bs.find(x => x.categoryName === n); return c ? c.score : 0; }; blink = (g("eyeBlinkLeft") + g("eyeBlinkRight")) / 2; }
          const e = earMesh(res.faceLandmarks[0]);
          st.ear = e; st.blink = blink; st.lastFace = now; st.faceSeen = true;
          // ouverture habituelle du chauffeur (apprise en continu)
          st.samples.push(e); if (st.samples.length > 150) st.samples.shift();
          if (st.samples.length >= 8) { const sorted = st.samples.slice().sort((a, b) => a - b); st.open = sorted[Math.floor(sorted.length * 0.8)]; }
          // fermé si le score de clignement est élevé, ou si l'œil est nettement moins ouvert que d'habitude
          const closed = (blink != null && blink > 0.45) || (st.open != null && e < st.open * 0.6);
          if (closed) { if (!st.closedSince) { st.closedSince = now; st.closedN = 0; } st.closedN++; st.openN = 0; }
          else { st.openN = (st.openN || 0) + 1; if (st.openN >= 2) { st.closedSince = 0; if (st.alarm) { st.alarm = false; hooks.onAlarmEnd(st); } } }
          if (st.closedSince && now - st.closedSince > 1500 && st.closedN >= 3 && !st.alarm) { st.alarm = true; hooks.onAlarm(st); }
          st.status = st.samples.length < 8 ? "learning" : "watching";
        } else {
          st.ear = null; st.blink = null;
          if (now - st.lastFace > 2500) {
            // la tête tombe ou se détourne longtemps : avertissement (si le visage avait été vu)
            if (st.faceSeen && now - st.lastFace > 3500 && !st.lostWarned) { st.lostWarned = true; hooks.onFaceLost && hooks.onFaceLost(st); }
            st.status = "noface"; st.closedSince = 0; if (st.alarm) { st.alarm = false; hooks.onAlarmEnd(st); }
          }
        }
        if (res && res.faceLandmarks && res.faceLandmarks.length) st.lostWarned = false;
        hooks.onState(st);
      }
    } catch (e) {
      st.error = String(e && e.message || e).slice(0, 90); errCount++;
      if (errCount >= 3 && st.engine === "GPU") { errCount = 0; await fallbackCpu(); }
      hooks.onState(st);
    }
    const spent = performance.now() - t;
    timer = setTimeout(tick, Math.max(60, 150 - spent));
  }

  // Mode « caméra avant seule » : le flux et la vidéo appartiennent à l'application (on ne les coupe pas ici)
  async function startFrontOnly(frontStream, videoEl) {
    stop();
    st.status = "starting"; hooks.onState(st);
    try { await load(); } catch (e) { st.status = "error"; st.error = "Chargement impossible : " + String(e && e.message || e).slice(0, 90); hooks.onState(st); return { ok: false, error: st.error }; }
    external = true; stream = frontStream; video = videoEl;
    st.samples = []; st.open = null; st.closedSince = 0; st.alarm = false; st.lastFace = 0; st.faceSeen = false; st.lostWarned = false;
    active = true; st.status = "learning"; hooks.onState(st);
    tick();
    return { ok: true };
  }

  function stop() {
    active = false; clearTimeout(timer); timer = null;
    if (external) { stream = null; video = null; external = false; }
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    if (video) { video.srcObject = null; video.remove(); video = null; }
    if (st.alarm) { st.alarm = false; hooks.onAlarmEnd(st); }
    st.status = "off"; hooks.onState(st);
  }

  // Test rapide depuis les réglages : ouvre la caméra arrière puis la caméra avant.
  async function testPhone() {
    let road = null, v = null;
    try {
      road = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      v = document.createElement("video"); v.muted = true; v.playsInline = true; v.srcObject = road; await v.play().catch(() => {});
      await new Promise(r => setTimeout(r, 600));
      const r = await openFront(road, v);
      if (r.ok) r.stream.getTracks().forEach(t => t.stop());
      return r;
    } catch (e) { return { ok: false, reason: e.name || "erreur" }; }
    finally { if (road) road.getTracks().forEach(t => t.stop()); if (v) v.srcObject = null; }
  }

  window.Drowsy = { load, start, startFrontOnly, stop, testPhone, ear, state: st, setHooks(h) { hooks = Object.assign(hooks, h); }, get active() { return active; } };
})();
