/* UNIFIA promo scene. Deterministic GSAP timeline, driven frame-by-frame by tools/render.mjs. */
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
      ocPlaceholder: "Ask OpenCode…",
      dsPlaceholder: "Message DeepSeek…",
      uniPlaceholder: "Ask anything, anywhere…",
      uniAddr: "one hub · localhost:8080",
      listLabel: "Sessions",
      notifs: ["New message", "New message", "action required"],
      ocFrag: ["SSE replay bug", "no, the other one", "run it again", "why twice?", "ok, now dsh…", "back to OC", "again?!"],
      dsFrag: ["zstd reader", "wait, wrong repo", "again?", "which session?", "hmm…", "back to dsh", "one more time"],
      uniTyped: "one conversation. both agents.",
    },
    es: {
      harnesses: "dos agentes.",
      switcher: "cambia. cambia. cambia.",
      hub: "un solo hub.",
      tagline: "Un hub para OpenCode + dsh.",
      switches: "cambios",
      ocPlaceholder: "Pregunta a OpenCode…",
      dsPlaceholder: "Mensaje a DeepSeek…",
      uniPlaceholder: "Pregunta lo que sea, donde sea…",
      uniAddr: "un hub · localhost:8080",
      listLabel: "Sesiones",
      notifs: ["Nuevo mensaje", "Nuevo mensaje", "acción requerida"],
      ocFrag: ["el bug del SSE", "no, el otro", "otra vez", "¿por qué dos?", "ahora dsh…", "vuelvo a OC", "¿otra vez?!"],
      dsFrag: ["el lector zstd", "espera, otro repo", "¿otra vez?", "¿qué sesión?", "hmm…", "vuelvo a dsh", "una más"],
      uniTyped: "una conversación. dos agentes.",
    },
  };
  const C = COPY[lang];

  // ---------- copy ----------
  qs("#headline-text").textContent = C.harnesses;
  qs("#hud-label").textContent = C.switches;
  qs("#endcard-tag").textContent = C.tagline;
  qs("#uni-addr").textContent = C.uniAddr;
  qs("#uni-list-label").textContent = C.listLabel;
  qs("#uni-input").textContent = C.uniPlaceholder;
  qs("#oc-input").textContent = C.ocPlaceholder;
  qs("#ds-input").textContent = C.dsPlaceholder;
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
  const cursor = $("cursor");
  const ghost1 = $("cursor-g1");
  const ghost2 = $("cursor-g2");
  const ocInput = $("oc-input");
  const dsInput = $("ds-input");
  const ocWorking = $("oc-working");
  const dsWorking = $("ds-working");
  const mergeA = $("merge-a");
  const mergeB = $("merge-b");
  const mergeGlow = $("merge-glow");
  const flash = $("flash");
  const endcard = $("endcard");
  const endcardRule = $("endcard-rule");
  const ocTabs = [...document.querySelectorAll("#oc-tabs .tab")];
  const dsTabs = [...document.querySelectorAll("#ds-tabs .tab")];

  const center = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  };
  const POS = {
    ocComposer: center(ocInput),
    dsComposer: center(dsInput),
    uniComposer: center($("uni-input")),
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

  // ---------- initial state ----------
  gsap.set([panelOc, panelDs], { opacity: 0, y: 26 });
  gsap.set(panelUni, { opacity: 0, scale: 0.94, y: 24 });
  gsap.set(cursor, { x: 960, y: 990, scale: 1 });
  gsap.set([ghost1, ghost2], { opacity: 0 });
  gsap.set(hud, { opacity: 0 });
  gsap.set([mergeA, mergeB], { opacity: 0, x: 620, y: 540 });
  gsap.set(mergeB, { x: 1300 });
  gsap.set(mergeGlow, { opacity: 0, scale: 0.4 });
  gsap.set(endcard, { opacity: 0 });

  // ---------- master timeline ----------
  const tl = gsap.timeline({ paused: true });
  const B = { intro: 0, switching: 2.6, chaos: 9.6, cut: 13.2, merge: 13.9, calm: 17.6, endcard: 20.4, end: 24 };

  // ===== intro =====
  tl.to(panelOc, { opacity: 1, y: 0, duration: 0.7, ease: "power3.out" }, 0.25);
  tl.to(panelDs, { opacity: 1, y: 0, duration: 0.7, ease: "power3.out" }, 0.4);
  tl.to(cursor, { opacity: 1, duration: 0.3 }, 0.45);
  tl.to(cursor, { y: 930, duration: 0.7, ease: "power2.inOut" }, 0.6);
  tl.to(headline, { opacity: 1, duration: 0.5 }, 1.0);
  tl.to(hud, { opacity: 1, duration: 0.4 }, 1.4);
  tl.to(headline, { opacity: 0, duration: 0.3 }, 2.25);

  // ===== switching loop (accelerando) =====
  const ocFrag = C.ocFrag, dsFrag = C.dsFrag;
  let ocIdx = 0, dsIdx = 0;
  const hops = 11;
  let t = B.switching;
  const hopTimes = [];
  for (let i = 0; i < hops; i++) {
    const p = i / (hops - 1);
    const dur = gsap.utils.interpolate(0.62, 0.22, Math.pow(p, 1.35));
    hopTimes.push({ t, dur, toOc: i % 2 === 0 });
    t += dur;
  }
  const switchEnd = hopTimes[hopTimes.length - 1].t + hopTimes[hopTimes.length - 1].dur;
  // normalize so the loop ends exactly at chaos
  const stretch = (B.chaos - B.switching) / (switchEnd - B.switching);
  hopTimes.forEach((h, i) => {
    if (i > 0) h.t = B.switching + (h.t - B.switching) * stretch;
    h.dur *= stretch;
  });

  hopTimes.forEach((h, i) => {
    const target = h.toOc ? POS.ocComposer : POS.dsComposer;
    const panel = h.toOc ? panelOc : panelDs;
    const other = h.toOc ? panelDs : panelOc;
    const input = h.toOc ? ocInput : dsInput;
    const work = h.toOc ? ocWorking : dsWorking;
    const otherWork = h.toOc ? dsWorking : ocWorking;
    const tabs = h.toOc ? ocTabs : dsTabs;
    const frag = h.toOc ? ocFrag[ocIdx++ % ocFrag.length] : dsFrag[dsIdx++ % dsFrag.length];

    tl.to(cursor, { x: target.x, y: target.y, duration: h.dur * 0.55, ease: i < 3 ? "power2.inOut" : "power1.inOut" }, h.t);
    tl.to(cursor, { scale: 0.86, duration: 0.05, yoyo: true, repeat: 1, ease: "power2.in" }, h.t + h.dur * 0.55);
    tl.to(panel, { opacity: 1, borderColor: "rgba(255,255,255,0.28)", duration: 0.12 }, h.t + h.dur * 0.5);
    tl.to(other, { opacity: 0.5, borderColor: "rgba(255,255,255,0.08)", duration: 0.15 }, h.t + h.dur * 0.5);
    tl.call(() => { input.textContent = frag; }, null, h.t + h.dur * 0.6);
    tl.call(() => {
      work.classList.add("is-on");
      otherWork.classList.remove("is-on");
      tabs.forEach((tab, k) => tab.classList.toggle("is-on", k === (i % 2)));
    }, null, h.t + h.dur * 0.7);
  });

  // counter: one monotonic ramp, accelerating into the chaos
  const counter = { v: 0 };
  tl.to(counter, {
    v: 1024, duration: B.cut - B.switching, ease: "power4.in",
    onUpdate: () => { hudNum.textContent = Math.round(counter.v); },
  }, B.switching);

  // ===== chaos =====
  tl.call(() => { headlineText.textContent = C.switcher; }, null, B.chaos);
  tl.to(headline, { opacity: 1, duration: 0.15 }, B.chaos);
  tl.fromTo(headline, { scale: 0.96 }, { scale: 1.04, duration: 0.35, yoyo: true, repeat: 6, ease: "sine.inOut" }, B.chaos);

  // fast cursor darting + ghosts
  const dartT = [];
  let dt = B.chaos;
  while (dt < B.cut - 0.12) {
    const p = (dt - B.chaos) / (B.cut - B.chaos);
    dt += gsap.utils.interpolate(0.30, 0.09, p);
    dartT.push(dt);
  }
  dartT.forEach((when, i) => {
    const target = i % 2 === 0 ? POS.dsComposer : POS.ocComposer;
    tl.to(cursor, { x: target.x, y: target.y, duration: gsap.utils.interpolate(0.16, 0.07, i / dartT.length), ease: "power1.inOut" }, when);
    tl.to(ghost1, { x: target.x - 26, y: target.y + 16, opacity: 0.55, duration: 0.1 }, when);
    tl.to(ghost2, { x: target.x - 48, y: target.y + 30, opacity: 0.3, duration: 0.1 }, when);
    tl.to([ghost1, ghost2], { opacity: 0, duration: 0.18 }, when + 0.12);
  });

  // panel shake
  const shakeX = [], shakeY = [];
  for (let i = 0; i < 14; i++) {
    const amp = gsap.utils.interpolate(2, 12, i / 13);
    shakeX.push((rnd() - 0.5) * 2 * amp);
    shakeY.push((rnd() - 0.5) * 2 * amp);
  }
  tl.to(panelOc, { keyframes: { x: shakeX, y: shakeY }, duration: B.cut - B.chaos, ease: "none" }, B.chaos);
  tl.to(panelDs, { keyframes: { x: shakeX.map(v => -v), y: shakeY.map(v => -v) }, duration: B.cut - B.chaos, ease: "none" }, B.chaos);

  // notifications
  [["#notif-1", 9.9], ["#notif-2", 10.7], ["#notif-3", 11.5]].forEach(([sel, when]) => {
    tl.fromTo(sel, { opacity: 0, scale: 0.6, y: 8 }, { opacity: 1, scale: 1, y: 0, duration: 0.18, ease: "back.out(3)" }, when);
    tl.to(sel, { y: -6, duration: 0.4, ease: "sine.inOut", yoyo: true, repeat: 3 }, when + 0.2);
  });

  // glitch bars
  [["#glitch-1", 10.4], ["#glitch-2", 11.3], ["#glitch-1", 12.3], ["#glitch-2", 12.9]].forEach(([sel, when]) => {
    tl.set(sel, { opacity: 1, x: 0 }, when);
    tl.to(sel, { x: 40, opacity: 0, duration: 0.14, ease: "steps(3)" }, when);
  });

  // ===== hard cut =====
  tl.set([panelOc, panelDs, headline, hud, ghost1, ghost2, $("notif-1"), $("notif-2"), $("notif-3"), $("glitch-1"), $("glitch-2")], { opacity: 0 }, B.cut);
  tl.set(headline, { scale: 1 }, B.cut);
  tl.to(cursor, { x: POS.center.x, y: POS.center.y, duration: 0.25, ease: "power2.out" }, B.cut);
  tl.to(cursor, { opacity: 0, duration: 0.2 }, B.cut + 0.35);

  // ===== merge =====
  tl.to([mergeA, mergeB], { opacity: 1, duration: 0.2 }, B.merge);
  tl.to(mergeA, { x: 860, y: 500, duration: 1.45, ease: "power3.inOut" }, B.merge);
  tl.to(mergeB, { x: 1055, y: 563, duration: 1.45, ease: "power3.inOut" }, B.merge);
  tl.to([mergeA, mergeB], { scale: 0.92, duration: 1.45, ease: "power3.inOut" }, B.merge);
  tl.to(mergeGlow, { opacity: 0.9, scale: 1.05, duration: 0.9, ease: "power2.in" }, 14.6);
  tl.set([mergeA, mergeB], { attr: { stroke: "url(#uni-grad)" } }, 15.25);
  tl.to(flash, { opacity: 0.85, duration: 0.07 }, 15.3);
  tl.to(flash, { opacity: 0, duration: 0.4, ease: "power2.out" }, 15.37);
  tl.to([mergeA, mergeB], { scale: 1.25, opacity: 0, duration: 0.35, ease: "power2.out" }, 15.32);
  tl.to(mergeGlow, { opacity: 0, scale: 1.4, duration: 0.6 }, 15.32);

  // ===== Unifia reveal =====
  tl.to(panelUni, { opacity: 1, scale: 1, y: 0, duration: 0.8, ease: "power3.out" }, 15.45);
  tl.fromTo(panelUni, { boxShadow: "0 0 0 rgba(127,134,255,0)" }, { boxShadow: "0 0 120px rgba(127,134,255,0.22), 0 30px 90px rgba(0,0,0,0.6)", duration: 1.2, yoyo: true, repeat: 1 }, 15.45);
  tl.call(() => { headlineText.textContent = C.hub; }, null, 16.2);
  tl.to(headline, { opacity: 1, duration: 0.3 }, 16.2);
  tl.to(headline, { opacity: 0, duration: 0.3 }, 17.5);

  // calm cursor + gentle typing
  tl.to(cursor, { x: POS.uniComposer.x, y: POS.uniComposer.y, opacity: 1, duration: 0.5, ease: "power2.inOut" }, 16.0);
  tl.to(cursor, { scale: 0.9, duration: 0.06, yoyo: true, repeat: 1 }, 16.55);
  tl.call(() => { $("uni-input").textContent = ""; }, null, 16.7);
  const typed = C.uniTyped;
  for (let i = 1; i <= typed.length; i++) {
    const ch = typed.slice(0, i);
    tl.call(() => { $("uni-input").textContent = ch; }, null, 16.7 + i * 0.055);
  }
  tl.to(cursor, { x: POS.uniComposer.x + 130, y: POS.uniComposer.y + 6, duration: 1.2, ease: "sine.inOut" }, 18.6);

  // ===== end card =====
  tl.to(panelUni, { opacity: 0.22, scale: 0.94, y: -18, duration: 0.9, ease: "power2.inOut" }, B.endcard);
  tl.to(endcard, { opacity: 1, duration: 0.5 }, B.endcard + 0.35);
  tl.fromTo(".endcard__logo", { scale: 0.7, opacity: 0 }, { scale: 1, opacity: 1, duration: 0.6, ease: "back.out(1.8)" }, B.endcard + 0.4);
  tl.fromTo(".endcard__word", { y: 24, opacity: 0 }, { y: 0, opacity: 1, duration: 0.55, ease: "power3.out" }, B.endcard + 0.6);
  tl.fromTo(".endcard__tag", { y: 14, opacity: 0 }, { y: 0, opacity: 1, duration: 0.5, ease: "power3.out" }, B.endcard + 0.8);
  tl.to(endcardRule, { width: 280, duration: 0.7, ease: "power2.out" }, B.endcard + 0.9);

  // pad tail so the timeline reaches the full duration
  tl.to({}, { duration: 0.01 }, B.end - 0.01);

  // ---------- render API ----------
  window.seek = (time) => { tl.seek(time, false); };
  window.READY = false;
  document.fonts.ready.then(() => { window.READY = true; });
})();
