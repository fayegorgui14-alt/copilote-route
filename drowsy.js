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
        runningMode: "VIDEO", numFaces: 1, outputFaceBlendshapes: true, minFaceDetectionConfidence: 0.5, minFacePresenceConfidence: 0.65, minTrackingConfidence: 0.65 });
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
    st.samples = []; st.cs = []; st.ps = []; st.ys = []; st.yrs = []; st.open = st.cBase = st.pBase = st.yBase = st.yrBase = null; st.closedSince = 0; st.turnSince = 0; st.alarm = false; st.lastFace = 0; st.faceSeen = false; st.lostWarned = false; st.turnWarned = 0; st.turnN = 0;
    active = true; st.status = "watching"; hooks.onState(st);
    tick();
    return { ok: true };
  }

  // Sensibilité (réglage « Sensibilité de la surveillance ») : délais avant alarme
  function sens() {
    let v = "elevee"; try { v = localStorage.getItem("copilote-sleep-sens") || "elevee"; } catch (e) {}
    return v === "normale" ? { closedMs: 1500, lostMs: 2500, turnMs: 1800 } : v === "max" ? { closedMs: 700, lostMs: 1000, turnMs: 700 } : { closedMs: 1000, lostMs: 1500, turnMs: 1100 };
  }
  const cvs = document.createElement("canvas"); cvs.width = 64; cvs.height = 32;
  const cx2 = cvs.getContext("2d", { willReadFrequently: true });
  function stdLum(x0, y0, x1, y1) {
    const W = video.videoWidth, H = video.videoHeight; if (!W || !H) return null;
    const sx = Math.max(0, x0 * W), sy = Math.max(0, y0 * H), sw = Math.min(W - sx, (x1 - x0) * W), sh = Math.min(H - sy, (y1 - y0) * H);
    if (sw < 4 || sh < 4) return null;
    cx2.drawImage(video, sx, sy, sw, sh, 0, 0, 64, 32);
    const d = cx2.getImageData(0, 0, 64, 32).data; let m = 0, m2 = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; m += l; m2 += l * l; n++; }
    m /= n; return Math.sqrt(Math.max(0, m2 / n - m * m));
  }
  function eyeContrast(P) {
    try {
      const box = ix => { const xs = ix.map(i => P[i].x), ys = ix.map(i => P[i].y); const w = Math.max(...xs) - Math.min(...xs);
        return [Math.min(...xs) - w * 0.15, Math.min(...ys) - w * 0.25, Math.max(...xs) + w * 0.15, Math.max(...ys) + w * 0.25]; };
      const l = stdLum(...box([33, 133, 159, 145, 160, 144])), r = stdLum(...box([362, 263, 386, 374, 385, 380]));
      // zone de référence : joues et bas du visage (contraste « normal » de la peau sous la même lumière)
      const ref = stdLum(P[234].x, P[1].y, P[454].x, P[152].y);
      if (l == null || r == null || !ref) return null;
      return ((l + r) / 2) / Math.max(4, ref);
    } catch (e) { return null; }
  }

  // Avertissement « Regardez la route » : une première fois après le délai, puis toutes les 3 secondes tant que la tête reste tournée
  function lookAwayCheck(now) {
    if (now - st.turnSince <= sens().turnMs) return;
    if (!st.turnWarned || now - st.turnWarned > 3000) { st.turnWarned = now; hooks.onLookAway && hooks.onLookAway(st); }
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
          const P = res.faceLandmarks[0];
          let blink = null;
          const bs = res.faceBlendshapes && res.faceBlendshapes[0] && res.faceBlendshapes[0].categories;
          if (bs) { const g = n => { const c = bs.find(x => x.categoryName === n); return c ? c.score : 0; }; blink = (g("eyeBlinkLeft") + g("eyeBlinkRight")) / 2; }
          const e = earMesh(P);
          // contraste de la zone des yeux comparé au reste du visage (un œil ouvert est très contrasté ; une main ou une paupière non)
          const eyeC = eyeContrast(P);
          // position de la tête : nez par rapport aux yeux et au menton (tête qui tombe), et aux joues (tête tournée)
          const eyeMidY = (P[33].y + P[263].y) / 2, faceH = Math.max(1e-3, P[152].y - eyeMidY);
          const pitch = (P[1].y - eyeMidY) / faceH;
          // rotation gauche/droite en degrés, d'après la profondeur (z) des deux côtés du visage
          const yaw = Math.atan2(P[454].z - P[234].z, P[454].x - P[234].x) * 57.3;
          const yawR = (P[1].x - P[234].x) / Math.max(1e-3, P[454].x - P[234].x);
          st.ear = e; st.blink = blink; st.lastFace = now; st.faceSeen = true; st.eyeC = eyeC;
          // apprentissage des valeurs habituelles du chauffeur (yeux ouverts, tête droite)
          // (on n'apprend pas pendant une tête tournée ou baissée, sinon la référence se déplace)
          const offYaw = st.yBase != null && (Math.abs(yaw - st.yBase) > 12 || Math.abs(yawR - st.yrBase) > 0.14), offPitch = st.pBase != null && pitch - st.pBase > 0.08;
          if (!(blink != null && blink > 0.35) && !offYaw && !offPitch) {
            st.samples.push(e); if (st.samples.length > 150) st.samples.shift();
            if (eyeC != null) { st.cs.push(eyeC); if (st.cs.length > 150) st.cs.shift(); }
            st.ps.push(pitch); if (st.ps.length > 150) st.ps.shift();
            st.ys.push(yaw); st.yrs.push(yawR); if (st.ys.length > 150) { st.ys.shift(); st.yrs.shift(); }
          }
          const q = (a, f) => { const s2 = a.slice().sort((x, y) => x - y); return s2[Math.floor(s2.length * f)]; };
          if (st.samples.length >= 8) st.open = q(st.samples, 0.8);
          if (st.cs.length >= 8) st.cBase = q(st.cs, 0.7);
          if (st.ps.length >= 8) { st.pBase = q(st.ps, 0.5); st.yBase = q(st.ys, 0.5); st.yrBase = q(st.yrs, 0.5); }
          const learned = st.samples.length >= 8;
          // 1) yeux fermés OU cachés
          const closed = (blink != null && blink > 0.4) || (st.open != null && e < st.open * 0.62)
            || (st.cBase != null && eyeC != null && eyeC < st.cBase * 0.5);
          // 2) tête qui tombe (en avant) ou fortement penchée
          const headDown = learned && st.pBase != null && pitch - st.pBase > 0.12;
          // 3) tête tournée sur le côté
          st.yawDev = st.yBase != null ? Math.abs(yaw - st.yBase) : null; st.yawRDev = st.yrBase != null ? Math.abs(yawR - st.yrBase) : null;
          const turned = learned && st.yBase != null && (st.yawDev > 18 || st.yawRDev > 0.2);
          const danger = closed || headDown;
          if (danger) { if (!st.closedSince) { st.closedSince = now; st.closedN = 0; } st.closedN++; st.openN = 0; st.why = closed ? "eyes" : "head"; }
          else { st.openN = (st.openN || 0) + 1; if (st.openN >= 2) { st.closedSince = 0; if (st.alarm) { st.alarm = false; hooks.onAlarmEnd(st); } } }
          if (st.closedSince && now - st.closedSince > sens().closedMs && st.closedN >= 3 && !st.alarm) { st.alarm = true; hooks.onAlarm(st); }
          if (turned) { if (!st.turnSince) st.turnSince = now; st.turnN = 0; lookAwayCheck(now); }
          else { st.turnN = (st.turnN || 0) + 1; if (st.turnN >= 2) { st.turnSince = 0; st.turnWarned = 0; } }
          st.status = learned ? "watching" : "learning";
        } else {
          st.ear = null; st.blink = null; st.eyeC = null; st.yawDev = null;
          // tête tournée si loin que le visage disparaît : on continue de compter comme « regard ailleurs »
          if (st.turnSince) lookAwayCheck(now);
          if (st.alarm && st.why !== "lost") { /* l'alarme continue : visage perdu juste après des yeux fermés */ }
          if (now - st.lastFace > 600) {
            st.status = "noface";
            // visage perdu (main devant, tête qui tombe, regard ailleurs) : avertissement rapide si le visage avait été vu
            if (st.faceSeen && !st.turnSince && now - st.lastFace > sens().lostMs && !st.lostWarned) { st.lostWarned = true; hooks.onFaceLost && hooks.onFaceLost(st); }
            if (st.alarm && now - st.lastFace > 4000) { st.alarm = false; hooks.onAlarmEnd(st); }
            st.closedSince = 0;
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
    st.samples = []; st.cs = []; st.ps = []; st.ys = []; st.yrs = []; st.open = st.cBase = st.pBase = st.yBase = st.yrBase = null; st.closedSince = 0; st.turnSince = 0; st.alarm = false; st.lastFace = 0; st.faceSeen = false; st.lostWarned = false; st.turnWarned = 0; st.turnN = 0;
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
