/* UNIFIA promo scene v2 - real product UIs, faster cut.
   Deterministic GSAP timeline, driven frame-by-frame by tools/render.mjs. */
(() => {
  const qs = (s) => document.querySelector(s);
  const lang = new URLSearchParams(location.search).get("lang") === "es" ? "es" : "en";

  const COPY = {
    en: {
      harnesses: "two agents.",
      switcher: "switch. switch. switch.",
      hub: "one hub.",
      tagline: "One hub for OpenCode + dsh.",
      switches: "switches",
      uniPlaceholder: "Ask anything, anywhere…",
      uniAddr: "one hub · localhost:8080",
      listLabel: "Sessions",
      notifs: ["New message", "New message", "action required"],
      uniTyped: "one conversation. both agents.",
    },
    es: {
      harnesses: "dos agentes.",
      switcher: "cambia. cambia. cambia.",
      hub: "un solo hub.",
      tagline: "Un hub para OpenCode + dsh.",
      switches: "cambios",
      uniPlaceholder: "Pregunta lo que sea, donde sea…",
      uniAddr: "un hub · localhost:8080",
      listLabel: "Sesiones",
      notifs: ["Nuevo mensaje", "Nuevo mensaje", "acción requerida"],
      uniTyped: "una conversación. dos agentes.",
    },
  };
  const C = COPY[lang];

  // ---------- real UI shots ----------
  const OC_SHOTS = [
    `./assets/ui/opencode-${lang}-1.png`,
    `./assets/ui/opencode-${lang}-2.png`,
  ];
  const DS_SHOTS = ["./assets/ui/dsh-1.png", "./assets/ui/dsh-2.png"];

  // ---------- copy ----------
  qs("#headline-text").textContent = C.harnesses;
  qs("#hud-label").textContent = C.switches;
  qs("#endcard-tag").textContent = C.tagline;
  qs("#uni-addr").textContent = C.uniAddr;
  qs("#uni-list-label").textContent = C.listLabel;
  qs("#uni-input").textContent = C.uniPlaceholder;
  qs("#notif-1").textContent = C.notifs[0];
  qs("#notif-2").textContent = C.notifs[1];
  qs("#notif-3").textContent = C.notifs[2];

  // ---------- refs ----------
  const $ = (id) => document.getElementById(id);
  const headline = $("headline");
  const headlineText = $("headline-text");
  const hud = $("hud");
  const hudNum = $("hud-num");
  const panelOc = $("panel-oc");
  const panelDs = $("panel-ds");
  const panelUni = $("panel-uni");
  const ocShot = $("oc-shot");
  const dsShot = $("ds-shot");
  const ocLabel = $("oc-label");
  const dsLabel = $("ds-label");
  const cursor = $("cursor");
  const ghost1 = $("cursor-g1");
  const ghost2 = $("cursor-g2");
  const mergeA = $("merge-a");
  const mergeB = $("merge-b");
  const mergeGlow = $("merge-glow");
  const flash = $("flash");
  const endcard = $("endcard");
  const endcardRule = $("endcard-rule");

  const panelPos = (panel, fx, fy) => {
    const r = panel.getBoundingClientRect();
    return { x: r.left + r.width * fx, y: r.top + r.height * fy };
  };
  // composer spots measured from the real UI screenshots
  const POS = {
    ocComposer: panelPos(panelOc, 0.487, 0.855),
    dsComposer: panelPos(panelDs, 0.49, 0.545),
    uniComposer: (() => {
      const r = $("uni-input").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })(),
    center: { x: 960, y: 540 },
  };

  // ---------- helpers ----------
  const mulberry32 = (a) => () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rnd = mulberry32(1337);

  let ocIdx = 0;
  let dsIdx = 0;
  const swapOc = () => { ocIdx = 1 - ocIdx; ocShot.src = OC_SHOTS[ocIdx]; };
  const swapDs = () => { dsIdx = 1 - dsIdx; dsShot.src = DS_SHOTS[dsIdx]; };

  // ---------- initial state ----------
  gsap.set([panelOc, panelDs], { opacity: 0, y: 24 });
  gsap.set([ocLabel, dsLabel], { opacity: 0 });
  gsap.set(panelUni, { opacity: 0, scale: 0.94, y: 24 });
  gsap.set(cursor, { x: 960, y: 1000, scale: 1 });
  gsap.set([ghost1, ghost2], { opacity: 0 });
  gsap.set(hud, { opacity: 0 });
  gsap.set([mergeA, mergeB], { opacity: 0, x: 620, y: 540 });
  gsap.set(mergeB, { x: 1300 });
  gsap.set(mergeGlow, { opacity: 0, scale: 0.4 });
  gsap.set(endcard, { opacity: 0 });

  // ---------- master timeline ----------
  const tl = gsap.timeline({ paused: true });
  const B = { intro: 0, switching: 1.7, chaos: 7.3, cut: 10.5, merge: 11.0, calm: 13.9, endcard: 16.3, end: 19.5 };
  const RING = "0 0 0 1.5px rgba(255,255,255,0.35), 0 30px 80px rgba(0,0,0,0.55)";
  const RING_DS = "0 0 0 1.5px rgba(77,107,254,0.65), 0 30px 80px rgba(0,0,0,0.55)";
  const IDLE = "0 0 0 0 rgba(255,255,255,0), 0 30px 80px rgba(0,0,0,0.55)";

  // ===== intro =====
  tl.to(panelOc, { opacity: 1, y: 0, duration: 0.55, ease: "power3.out" }, 0.15);
  tl.to(panelDs, { opacity: 1, y: 0, duration: 0.55, ease: "power3.out" }, 0.3);
  tl.to([ocLabel, dsLabel], { opacity: 1, duration: 0.35 }, 0.5);
  tl.to(cursor, { opacity: 1, duration: 0.25 }, 0.3);
  tl.to(cursor, { y: 950, duration: 0.5, ease: "power2.inOut" }, 0.4);
  tl.to(headline, { opacity: 1, duration: 0.35 }, 0.7);
  tl.to(hud, { opacity: 1, duration: 0.3 }, 1.1);
  tl.to(headline, { opacity: 0, duration: 0.25 }, 1.45);

  // ===== switching loop (accelerando) =====
  const hops = 13;
  let t = B.switching;
  const hopTimes = [];
  for (let i = 0; i < hops; i++) {
    const p = i / (hops - 1);
    const dur = gsap.utils.interpolate(0.56, 0.17, Math.pow(p, 1.3));
    hopTimes.push({ t, dur, toOc: i % 2 === 0 });
    t += dur;
  }
  const switchEnd = hopTimes[hopTimes.length - 1].t + hopTimes[hopTimes.length - 1].dur;
  const stretch = (B.chaos - B.switching) / (switchEnd - B.switching);
  hopTimes.forEach((h, i) => {
    if (i > 0) h.t = B.switching + (h.t - B.switching) * stretch;
    h.dur *= stretch;
  });

  hopTimes.forEach((h, i) => {
    const target = h.toOc ? POS.ocComposer : POS.dsComposer;
    const panel = h.toOc ? panelOc : panelDs;
    const other = h.toOc ? panelDs : panelOc;
    const ring = h.toOc ? RING : RING_DS;

    tl.to(cursor, { x: target.x, y: target.y, duration: h.dur * 0.5, ease: i < 3 ? "power2.inOut" : "power1.inOut" }, h.t);
    tl.to(cursor, { scale: 0.85, duration: 0.04, yoyo: true, repeat: 1, ease: "power2.in" }, h.t + h.dur * 0.5);
    tl.to(panel, { opacity: 1, boxShadow: ring, scale: 1.012, duration: 0.1 }, h.t + h.dur * 0.45);
    tl.to(other, { opacity: 0.62, boxShadow: IDLE, scale: 1, duration: 0.12 }, h.t + h.dur * 0.45);
    tl.call(h.toOc ? swapOc : swapDs, null, h.t + h.dur * 0.6);
  });

  // counter: fast accelerating ramp
  const counter = { v: 0 };
  tl.to(counter, {
    v: 1024, duration: B.cut - B.switching, ease: "power4.in",
    onUpdate: () => { hudNum.textContent = Math.round(counter.v); },
  }, B.switching);

  // ===== chaos =====
  tl.call(() => { headlineText.textContent = C.switcher; }, null, B.chaos);
  tl.to(headline, { opacity: 1, duration: 0.12 }, B.chaos);
  tl.fromTo(headline, { scale: 0.97 }, { scale: 1.03, duration: 0.24, yoyo: true, repeat: 8, ease: "sine.inOut" }, B.chaos);

  // fast cursor darting + ghosts
  let dt = B.chaos;
  const darts = [];
  while (dt < B.cut - 0.1) {
    const p = (dt - B.chaos) / (B.cut - B.chaos);
    dt += gsap.utils.interpolate(0.26, 0.07, p);
    darts.push(dt);
  }
  darts.forEach((when, i) => {
    const target = i % 2 === 0 ? POS.dsComposer : POS.ocComposer;
    tl.to(cursor, { x: target.x, y: target.y, duration: gsap.utils.interpolate(0.13, 0.05, i / darts.length), ease: "power1.inOut" }, when);
    tl.to(ghost1, { x: target.x - 26, y: target.y + 16, opacity: 0.55, duration: 0.08 }, when);
    tl.to(ghost2, { x: target.x - 46, y: target.y + 30, opacity: 0.3, duration: 0.08 }, when);
    tl.to([ghost1, ghost2], { opacity: 0, duration: 0.14 }, when + 0.1);
  });

  // panel shake
  const shakeX = [], shakeY = [];
  for (let i = 0; i < 14; i++) {
    const amp = gsap.utils.interpolate(2, 13, i / 13);
    shakeX.push((rnd() - 0.5) * 2 * amp);
    shakeY.push((rnd() - 0.5) * 2 * amp);
  }
  tl.to(panelOc, { keyframes: { x: shakeX, y: shakeY }, duration: B.cut - B.chaos, ease: "none" }, B.chaos);
  tl.to(panelDs, { keyframes: { x: shakeX.map(v => -v), y: shakeY.map(v => -v) }, duration: B.cut - B.chaos, ease: "none" }, B.chaos);

  // notifications
  [["#notif-1", 7.6], ["#notif-2", 8.3], ["#notif-3", 9.0]].forEach(([sel, when]) => {
    tl.fromTo(sel, { opacity: 0, scale: 0.6, y: 8 }, { opacity: 1, scale: 1, y: 0, duration: 0.16, ease: "back.out(3)" }, when);
    tl.to(sel, { y: -6, duration: 0.3, ease: "sine.inOut", yoyo: true, repeat: 3 }, when + 0.18);
  });

  // glitch bars
  [["#glitch-1", 8.15], ["#glitch-2", 9.0], ["#glitch-1", 9.9], ["#glitch-2", 10.35]].forEach(([sel, when]) => {
    tl.set(sel, { opacity: 1, x: 0 }, when);
    tl.to(sel, { x: 40, opacity: 0, duration: 0.12, ease: "steps(3)" }, when);
  });

  // image flicker: the two UIs go haywire
  for (let i = 0; i < 9; i++) {
    const when = 9.45 + i * 0.115;
    tl.call(() => {
      ocShot.src = OC_SHOTS[i % 2];
      dsShot.src = DS_SHOTS[(i + 1) % 2];
    }, null, when);
  }

  // ===== hard cut =====
  tl.set([panelOc, panelDs, ocLabel, dsLabel, headline, hud, ghost1, ghost2, $("notif-1"), $("notif-2"), $("notif-3"), $("glitch-1"), $("glitch-2")], { opacity: 0 }, B.cut);
  tl.set(headline, { scale: 1 }, B.cut);
  tl.to(cursor, { x: POS.center.x, y: POS.center.y, duration: 0.2, ease: "power2.out" }, B.cut);
  tl.to(cursor, { opacity: 0, duration: 0.15 }, B.cut + 0.28);

  // ===== merge =====
  tl.to([mergeA, mergeB], { opacity: 1, duration: 0.18 }, B.merge);
  tl.to(mergeA, { x: 860, y: 500, duration: 1.45, ease: "power3.inOut" }, B.merge);
  tl.to(mergeB, { x: 1055, y: 563, duration: 1.45, ease: "power3.inOut" }, B.merge);
  tl.to([mergeA, mergeB], { scale: 0.92, duration: 1.45, ease: "power3.inOut" }, B.merge);
  tl.to(mergeGlow, { opacity: 0.9, scale: 1.05, duration: 0.8, ease: "power2.in" }, 12.0);
  tl.set([mergeA, mergeB], { attr: { stroke: "url(#uni-grad)" } }, 12.78);
  tl.to(flash, { opacity: 0.85, duration: 0.07 }, 12.83);
  tl.to(flash, { opacity: 0, duration: 0.35, ease: "power2.out" }, 12.9);
  tl.to([mergeA, mergeB], { scale: 1.25, opacity: 0, duration: 0.3, ease: "power2.out" }, 12.85);
  tl.to(mergeGlow, { opacity: 0, scale: 1.4, duration: 0.5 }, 12.85);

  // ===== Unifia reveal =====
  tl.to(panelUni, { opacity: 1, scale: 1, y: 0, duration: 0.75, ease: "power3.out" }, 12.95);
  tl.fromTo(panelUni, { boxShadow: "0 0 0 rgba(127,134,255,0)" }, { boxShadow: "0 0 120px rgba(127,134,255,0.22), 0 30px 90px rgba(0,0,0,0.6)", duration: 1.0, yoyo: true, repeat: 1 }, 12.95);
  tl.call(() => { headlineText.textContent = C.hub; }, null, 13.6);
  tl.to(headline, { opacity: 1, duration: 0.25 }, 13.6);
  tl.to(headline, { opacity: 0, duration: 0.25 }, 14.75);

  // calm cursor + gentle typing
  tl.to(cursor, { x: POS.uniComposer.x, y: POS.uniComposer.y, opacity: 1, duration: 0.4, ease: "power2.inOut" }, 13.5);
  tl.to(cursor, { scale: 0.9, duration: 0.05, yoyo: true, repeat: 1 }, 14.02);
  tl.call(() => { $("uni-input").textContent = ""; }, null, 14.15);
  const typed = C.uniTyped;
  for (let i = 1; i <= typed.length; i++) {
    const ch = typed.slice(0, i);
    tl.call(() => { $("uni-input").textContent = ch; }, null, 14.15 + i * 0.05);
  }
  tl.to(cursor, { x: POS.uniComposer.x + 130, y: POS.uniComposer.y + 6, duration: 1.0, ease: "sine.inOut" }, 15.7);

  // ===== end card =====
  tl.to(panelUni, { opacity: 0.22, scale: 0.94, y: -18, duration: 0.8, ease: "power2.inOut" }, B.endcard);
  tl.to(endcard, { opacity: 1, duration: 0.45 }, B.endcard + 0.35);
  tl.fromTo(".endcard__logo", { scale: 0.7, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.55, ease: "back.out(1.8)" }, B.endcard + 0.4);
  tl.fromTo(".endcard__word", { y: 24, opacity: 0 }, { y: 0, opacity: 1, duration: 0.5, ease: "power3.out" }, B.endcard + 0.55);
  tl.fromTo(".endcard__tag", { y: 14, opacity: 0 }, { y: 0, opacity: 1, duration: 0.45, ease: "power3.out" }, B.endcard + 0.7);
  tl.to(endcardRule, { width: 280, duration: 0.6, ease: "power2.out" }, B.endcard + 0.8);

  // pad tail so the timeline reaches the full duration
  tl.to({}, { duration: 0.01 }, B.end - 0.01);

  // ---------- render API ----------
  window.seek = (time) => { tl.seek(time, false); };
  window.READY = false;

  const preload = [...new Set([...OC_SHOTS, ...DS_SHOTS])].map((src) => new Promise((res) => {
    const im = new Image();
    im.onload = im.onerror = res;
    im.src = src;
  }));
  Promise.all([document.fonts.ready, ...preload]).then(() => { window.READY = true; });
})();
