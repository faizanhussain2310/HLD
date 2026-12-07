// Shared interactive components for the system-design pages.
//   SD.page()                 side rail + chapter reveal + flip cards
//   SD.journey(el, cfg)       one request end-to-end, happy path + break at any hop
//   SD.race(el, cfg)          two concurrent requests vs one DB row, per strategy
//   SD.estimate(el, cfg)      sliders → live capacity numbers
//   SD.schema(el, cfg)        which DB + table-by-table explorer
//   SD.ladder(el, cfg)        deep-dive topics as Bad → Good → Great
(function () {
  const h = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const strip = s => s.replace(/<[^>]+>/g, "");
  const KIND = { ok: "Happy step", bad: "Breaks here", retry: "Retry", fix: "Recovers", info: "Note" };

  /* ───────── page chrome ───────── */
  function page() {
    const rail = document.querySelector(".rail"), chs = [...document.querySelectorAll(".chapter")];
    chs.forEach((c, i) => {
      const a = h("a", "ch", `<span class="n">${i + 1}</span>${c.dataset.title}`);
      a.href = "#" + c.id;
      rail.insertBefore(a, rail.querySelector(".notes"));
    });
    const links = [...rail.querySelectorAll("a.ch")];
    const io = new IntersectionObserver(es => es.forEach(e => {
      if (!e.isIntersecting) return;
      e.target.classList.add("in");
      const k = chs.indexOf(e.target);
      links.forEach((l, j) => { l.classList.toggle("on", j === k); if (j < k) l.classList.add("seen"); });
    }), { rootMargin: "-35% 0px -55% 0px" });
    const reveal = new IntersectionObserver(es => es.forEach(e => e.isIntersecting && e.target.classList.add("in")), { threshold: .05 });
    chs.forEach(c => { io.observe(c); reveal.observe(c); });
    document.addEventListener("click", e => { const f = e.target.closest(".flip"); if (f) f.classList.toggle("on"); });
  }

  /* ───────── journey ───────── */
  function journey(root, cfg) {
    const done = new Set(JSON.parse(localStorage.getItem("journey:" + cfg.key) || "[]"));
    const hopOf = id => cfg.hops.find(x => x.id === id);
    let scen = null, steps = [], i = 0, timer = null;

    root.className = "j";
    root.innerHTML = `
      <div class="j-top">
        <div class="seg"><button class="h">✅ Happy path</button><button class="f">💥 Break something ▾</button></div>
        <span class="j-scen"></span>
        <div class="j-prog"><svg class="ring" viewBox="0 0 40 40"><circle class="bg" cx="20" cy="20" r="16"/><circle class="fg" cx="20" cy="20" r="16" stroke-dasharray="100.5" stroke-dashoffset="100.5"/></svg><span class="j-pt"></span></div>
      </div>
      <div class="j-pop"></div>
      <div class="j-board"><svg class="j-wires"></svg><div class="j-packet"></div></div>
      <div class="j-narr"><div class="j-ic"></div><div><div class="j-meta"></div><div class="j-text"></div></div></div>
      <div class="j-ctrl">
        <button class="btn icon" data-a="back" title="Back (←)">◀</button>
        <button class="btn primary" data-a="play">▶ Play</button>
        <button class="btn icon" data-a="next" title="Next (→)">▶</button>
        <div class="j-scrub"></div><span class="j-count"></span>
      </div>
      <div class="j-stores"></div>`;
    const $ = s => root.querySelector(s);
    const board = $(".j-board"), wires = $(".j-wires"), packet = $(".j-packet"), pop = $(".j-pop");

    const nodes = {};
    cfg.hops.forEach(x => {
      const nf = cfg.failures.filter(f => f.hop === x.id).length;
      const n = h("div", "node " + x.type + (nf ? " has-f" : ""),
        `<span class="icon">${x.icon}</span><div class="t">${x.name}</div><div class="s">${x.sub || ""}</div>` + (nf ? `<span class="j-bolt">⚡${nf}</span>` : ""));
      n.title = `What does ${x.name} do?`;
      n.appendChild(h("div", "j-order"));
      n.onclick = () => info(x);
      board.appendChild(n); nodes[x.id] = n;
    });

    // click a box → plain-language card: what / why this / if it dies, + break buttons
    const infoEl = h("div", "j-info");
    board.after(infoEl);
    function info(x) {
      if (infoEl.dataset.id === x.id && infoEl.classList.contains("open")) return closeInfo();
      const a = x.about || {}, fs = cfg.failures.filter(f => f.hop === x.id);
      const seen = steps.slice(0, i + 1).map((s, j) => s.hop === x.id ? j + 1 : 0).filter(Boolean);
      infoEl.dataset.id = x.id;
      infoEl.innerHTML = `<button class="j-x" title="close">✕</button>
        <div class="j-ih"><span class="j-ii">${x.icon}</span><div><div class="j-in">${x.name}</div><div class="j-is">${x.sub || ""}${seen.length ? ` · ran at step${seen.length > 1 ? "s" : ""} ${seen.join(", ")}` : ""}</div></div></div>
        <div class="j-ig">
          ${a.what ? `<div><span class="k">🧩 What it does</span>${a.what}</div>` : ""}
          ${a.why ? `<div><span class="k">🤔 Why this, not something else</span>${a.why}</div>` : ""}
          ${a.fails ? `<div><span class="k">💥 If it dies</span>${a.fails}</div>` : ""}
        </div>
        ${a.analogy ? `<div class="j-ia">💡 ${a.analogy}</div>` : ""}
        ${fs.length ? `<div class="j-ib"><span class="k" style="margin:0">Watch it break:</span>${fs.map(f => `<button class="btn" data-f="${f.id}">💥 ${f.title}</button>`).join("")}</div>` : ""}`;
      infoEl.classList.add("open");
      infoEl.querySelector(".j-x").onclick = closeInfo;
      infoEl.querySelectorAll("[data-f]").forEach(b => b.onclick = () => { closeInfo(); load(cfg.failures.find(f => f.id === b.dataset.f)); });
      for (const [id, n] of Object.entries(nodes)) n.classList.toggle("j-sel", id === x.id);
    }
    function closeInfo() { infoEl.classList.remove("open"); Object.values(nodes).forEach(n => n.classList.remove("j-sel")); }

    function buildPop() {
      pop.innerHTML = `<div class="k" style="padding:6px 10px 2px">Pick where it breaks</div>`;
      cfg.failures.forEach(f => {
        const b = h("button", "", `<span class="ic">${hopOf(f.hop).icon}</span><span><b>${f.title}</b><br><span class="muted" style="font-size:.76rem">at ${hopOf(f.hop).name}</span></span><span class="tick ${done.has(f.id) ? "ok" : ""}">${done.has(f.id) ? "✓ seen" : "not yet"}</span>`);
        b.onclick = () => { pop.classList.remove("open"); load(f); };
        pop.appendChild(b);
      });
    }
    $(".seg .h").onclick = () => { pop.classList.remove("open"); load(null); };
    $(".seg .f").onclick = e => { e.stopPropagation(); buildPop(); pop.classList.toggle("open"); };
    document.addEventListener("click", e => { if (!pop.contains(e.target)) pop.classList.remove("open"); });

    function load(s) {
      stop(); scen = s; i = 0;
      steps = s ? [...cfg.happy.slice(0, s.at), ...s.steps.map(x => ({ ...x, branch: true })), ...(s.resume != null ? cfg.happy.slice(s.resume) : [])] : cfg.happy;
      $(".seg .h").classList.toggle("on", !s); $(".seg .f").classList.toggle("on", !!s);
      $(".j-scen").innerHTML = s ? `Breaking: <b>${s.title}</b>` : (cfg.tagline || "Everything works. Follow the request.");
      $(".j-scrub").innerHTML = steps.map((x, j) => `<i data-j="${j}" data-kind="${x.kind || "ok"}" title="${j + 1}. ${strip(x.text).replace(/"/g, "'")}"></i>`).join("");
      render();
    }

    function stateAt(k) {
      const st = { ...cfg.initial }, down = {}, chg = new Set();
      for (let j = 0; j <= k; j++) for (const [key, v] of Object.entries(steps[j].set || {})) {
        if (key.startsWith("down:")) down[key.slice(5)] = v; else { st[key] = v; if (j === k) chg.add(key); }
      }
      return { st, down, chg };
    }

    const center = n => [n.offsetLeft + n.offsetWidth / 2, n.offsetTop + n.offsetHeight / 2];
    function drawWires() {
      const path = [];
      steps.slice(0, i + 1).forEach(x => { if (path[path.length - 1] !== x.hop) path.push(x.hop); });
      let d = "";
      for (let j = 1; j < path.length; j++) {
        const [x1, y1] = center(nodes[path[j - 1]]), [x2, y2] = center(nodes[path[j]]);
        const my = (y1 + y2) / 2 - (y1 === y2 ? 26 : 0);
        d += `<path class="${j === path.length - 1 ? "last" : ""}" ${j === path.length - 1 ? 'style="stroke:var(--kc)"' : ""} d="M${x1},${y1} Q${(x1 + x2) / 2},${my} ${x2},${y2}"/>`;
      }
      wires.innerHTML = d;
      const seen = new Set(path);
      for (const [id, n] of Object.entries(nodes)) n.classList.toggle("visited", seen.has(id));
      // order badges: which step numbers ran at each box (last 3 shown, current highlighted)
      const order = {};
      steps.slice(0, i + 1).forEach((x, j) => (order[x.hop] ||= []).push(j));
      for (const [id, n] of Object.entries(nodes)) {
        const js = order[id] || [];
        n.querySelector(".j-order").innerHTML = (js.length > 3 ? `<i class="more">+${js.length - 3}</i>` : "") +
          js.slice(-3).map(j => `<i class="${j === i ? "cur" : ""}" data-kind="${steps[j].kind || "ok"}">${j + 1}</i>`).join("");
      }
    }

    function render() {
      const s = steps[i], kind = s.kind || "ok", hop = hopOf(s.hop);
      const { st, down, chg } = stateAt(i);
      root.dataset.kind = kind;
      for (const [id, n] of Object.entries(nodes)) { n.classList.toggle("j-active", id === s.hop); n.classList.toggle("j-down", !!down[id]); }
      drawWires();
      const [x] = center(nodes[s.hop]);
      packet.style.left = x + "px"; packet.style.top = nodes[s.hop].offsetTop + "px"; // ride the top edge, keep label readable
      $(".j-ic").textContent = hop.icon;
      $(".j-meta").textContent = `${KIND[kind]} · ${hop.name}`;
      const t = $(".j-text"); t.innerHTML = s.text; t.style.animation = "none"; t.offsetHeight; t.style.animation = "";
      $(".j-count").textContent = `${i + 1} / ${steps.length}`;
      [...$(".j-scrub").children].forEach((e, j) => { e.classList.toggle("past", j < i); e.classList.toggle("cur", j === i); });

      const groups = {};
      for (const [key, v] of Object.entries(st)) { const [g, k] = key.split(" › "); (groups[g] ||= []).push([key, k, v]); }
      $(".j-stores").innerHTML = Object.entries(groups).map(([g, kvs]) =>
        `<div class="store"><div class="sh">${g}</div>${kvs.map(([key, k, v]) => `<div class="kv${chg.has(key) ? " chg" : ""}"><span>${k}</span><b>${v}</b></div>`).join("")}</div>`).join("");

      if (scen && i === steps.length - 1 && !done.has(scen.id)) { done.add(scen.id); localStorage.setItem("journey:" + cfg.key, JSON.stringify([...done])); }
      const n = cfg.failures.length;
      $(".ring .fg").style.strokeDashoffset = 100.5 * (1 - done.size / n);
      $(".j-pt").innerHTML = done.size === n ? "<b style='color:var(--green)'>All failures explored 🏆</b>" : `<b>${done.size}/${n}</b> failures explored`;
    }

    const go = k => { i = Math.max(0, Math.min(steps.length - 1, k)); render(); };
    function stop() { clearInterval(timer); timer = null; $('[data-a="play"]').textContent = "▶ Play"; }
    function play() {
      if (timer) return stop();
      if (i === steps.length - 1) go(0);
      $('[data-a="play"]').textContent = "⏸ Pause";
      timer = setInterval(() => (i < steps.length - 1 ? go(i + 1) : stop()), 2800);
    }
    $(".j-ctrl").onclick = e => {
      const j = e.target.dataset.j, a = e.target.dataset.a;
      if (j != null) { stop(); return go(+j); }
      if (a === "play") return play();
      if (a) { stop(); go(a === "next" ? i + 1 : i - 1); }
    };
    document.addEventListener("keydown", e => {
      if (e.target.matches("input,textarea") || !isVisible(root)) return;
      if (e.key === "ArrowRight") { stop(); go(i + 1); }
      if (e.key === "ArrowLeft") { stop(); go(i - 1); }
    });
    new ResizeObserver(() => steps.length && render()).observe(board);
    load(null);
  }
  const isVisible = el => { const r = el.getBoundingClientRect(); return r.top < innerHeight * .7 && r.bottom > innerHeight * .3; };

  /* ───────── race: two requests, one row ───────── */
  function race(root, cfg) {
    let s = cfg.strategies[0], i = -1;
    root.innerHTML = `<div class="race-tabs"></div>
      <div class="race"><div class="race-setup">${cfg.setup}</div>
        <div class="race-grid">
          <div><div class="lane-h"><span class="dot" style="background:var(--blue)"></span>${cfg.lanes.a}</div><div class="lane a"></div></div>
          <div><div class="row-card"><div class="rt">${cfg.row}</div><div class="kvs"></div><div class="lock"></div></div></div>
          <div><div class="lane-h"><span class="dot" style="background:var(--purple)"></span>${cfg.lanes.b}</div><div class="lane b"></div></div>
        </div>
        <div class="race-ctrl"><button class="btn" data-a="reset">↺ Reset</button><button class="btn primary" data-a="next">Next tick ▶</button><button class="btn" data-a="all">Run all ⏩</button><span class="j-count"></span></div>
        <div class="race-v"></div></div>`;
    const $ = q => root.querySelector(q);
    const tabs = $(".race-tabs");
    cfg.strategies.forEach(st => {
      const b = h("button", "race-tab", `${st.name} <span class="vd ${st.tag}">${st.tag.toUpperCase()}</span>`);
      b.onclick = () => { s = st; i = -1; render(); };
      st.btn = b; tabs.appendChild(b);
    });
    function render() {
      cfg.strategies.forEach(st => st.btn.classList.toggle("on", st === s));
      const row = { ...cfg.initial };
      s.steps.slice(0, i + 1).forEach(x => Object.assign(row, x.set || {}));
      const last = s.steps[i]?.set || {};
      const ev = (x, lane) => x.lane === lane ? `<div class="ev" data-kind="${x.kind || "info"}">${x.text}</div>` : `<div class="ev ghost">.</div>`;
      $(".lane.a").innerHTML = s.steps.slice(0, i + 1).map(x => ev(x, "a")).join("");
      $(".lane.b").innerHTML = s.steps.slice(0, i + 1).map(x => ev(x, "b")).join("");
      $(".kvs").innerHTML = Object.entries(row).filter(([k]) => k !== "lock").map(([k, v]) => `<div class="kv${k in last ? " chg" : ""}"><span>${k}</span><b>${v}</b></div>`).join("");
      const lk = $(".lock"); lk.textContent = row.lock ? `🔒 locked by ${row.lock}` : "🔓 no lock"; lk.classList.toggle("held", !!row.lock);
      const end = i === s.steps.length - 1;
      $(".row-card").classList.toggle("boom", end && s.tag === "bad");
      $(".row-card").classList.toggle("safe", end && s.tag !== "bad");
      $(".race-v").innerHTML = end ? `<div class="verdict ${s.tag}">${s.verdict}</div>` : "";
      $(".j-count").textContent = `tick ${i + 1} / ${s.steps.length}`;
    }
    $(".race-ctrl").onclick = e => {
      const a = e.target.dataset.a;
      if (a === "reset") i = -1;
      if (a === "next") i = Math.min(s.steps.length - 1, i + 1);
      if (a === "all") i = s.steps.length - 1;
      render();
    };
    render();
  }

  /* ───────── estimation ───────── */
  function estimate(root, cfg) {
    root.className = "est";
    root.innerHTML = `<div class="card est-in"></div><div class="est-out"></div>`;
    const ins = root.querySelector(".est-in"), out = root.querySelector(".est-out"), v = {};
    cfg.inputs.forEach(x => {
      v[x.id] = x.value;
      const l = h("label", "", `${x.label}<b></b><input type="range" min="${x.min}" max="${x.max}" step="${x.step}" value="${x.value}">`);
      const show = () => l.querySelector("b").textContent = (x.fmt || String)(v[x.id]);
      l.querySelector("input").oninput = e => { v[x.id] = +e.target.value; show(); calc(); };
      show(); ins.appendChild(l);
    });
    function calc() {
      out.innerHTML = cfg.compute(v).map(m => `<div class="metric${m.hot ? " hot" : ""}"><div class="v">${m.v}</div><div class="l">${m.l}</div>${m.h ? `<div class="h">${m.h}</div>` : ""}${m.pct != null ? `<div class="bar" style="width:${Math.min(100, m.pct)}%"></div>` : ""}</div>`).join("");
    }
    calc();
  }

  /* ───────── database explorer ───────── */
  function schema(root, cfg) {
    root.innerHTML = `<span class="k">Which database? tap each to see why</span><div class="db-pick"></div>
      <span class="k">${cfg.tables.length} tables. Click one.</span><div class="db-tables"><div class="db-tabs"></div><div class="db-view"></div></div>`;
    const pick = root.querySelector(".db-pick");
    cfg.options.forEach((o, j) => {
      const b = h("div", "db-opt" + (j === 0 ? " on" : ""), `<div class="nm">${o.name}<span class="vd ${o.verdict}">${o.tag}</span></div><div class="why">${o.why}</div>`);
      b.onclick = () => b.classList.toggle("on");
      pick.appendChild(b);
    });
    const tabs = root.querySelector(".db-tabs"), view = root.querySelector(".db-view");
    const BADGE = { PK: "pk", UNIQUE: "uq", FK: "fk", CHECK: "ck" };
    function show(t) {
      [...tabs.children].forEach(b => b.classList.toggle("on", b.t === t));
      view.innerHTML = `<h3>${t.name}</h3><div class="purpose">${t.purpose}</div>
        <table class="cols">${t.cols.map(([n, ty, note, bs = ""]) => `<tr><td>${n}${bs.split(" ").filter(Boolean).map(b => `<span class="badge ${BADGE[b] || "pk"}">${b}</span>`).join("")}</td><td>${ty}</td><td>${note || ""}</td></tr>`).join("")}</table>
        ${t.rows ? `<div class="rows"><span class="k" style="margin-top:4px">sample rows</span><table><tr>${t.rows[0].map(c => `<th>${c}</th>`).join("")}</tr>${t.rows.slice(1).map((r, j) => `<tr style="animation-delay:${j * .07}s">${r.map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div>` : ""}
        ${t.note ? `<div class="db-note">${t.note}</div>` : ""}`;
      view.style.animation = "none"; view.offsetHeight; view.style.animation = "";
    }
    cfg.tables.forEach(t => {
      const b = h("button", "db-tab", `<span class="st">${t.store || ""}</span><div class="nm">${t.name}</div><div class="ps">${t.short || ""}</div>`);
      b.t = t; b.onclick = () => show(t); tabs.appendChild(b);
    });
    show(cfg.tables[0]);
  }

  /* ───────── deep-dive ladder ───────── */
  function ladder(root, cfg) {
    root.innerHTML = `<div class="dd-tabs"></div><div class="ladder"></div>`;
    const tabs = root.querySelector(".dd-tabs"), lad = root.querySelector(".ladder");
    function show(t) {
      [...tabs.children].forEach(b => b.classList.toggle("on", b.t === t));
      lad.innerHTML = ["bad", "good", "great"].map(k => `<div class="rung ${k}"><h4>${k.toUpperCase()}</h4>${t[k]}</div>`).join("");
    }
    cfg.forEach(t => { const b = h("button", "dd-tab", t.name); b.t = t; b.onclick = () => show(t); tabs.appendChild(b); });
    show(cfg[0]);
  }

  window.SD = { page, journey, race, estimate, schema, ladder };
})();
