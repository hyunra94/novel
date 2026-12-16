import { assemble, mp3Gain } from "./mp3.js";
import { mockApi } from "./mock.js";

/* =========================================================
   소설 서재 — 노션 소설 읽기 + 듣기
   화면: #/ 작품 목록 · #/work/:id 회차 목록 · #/ep/:workId/:epId 본문
         #/voices/:workId 목소리 설정 · #/settings 앱 설정
========================================================= */

const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 저장 공간 부족 */ } },
  del(k) { localStorage.removeItem(k); },
};

const DEFAULT_API = "https://novelreader.hyunra94.workers.dev";
let cfg = LS.get("nr.cfg", { apiBase: "", apiKey: "" });
const prefs = Object.assign({
  fontSize: 18, lineHeight: 1.9, theme: "duck", font: "gowun", showNames: true,
  autoNext: true, follow: true, speed: 1, mode: "auto", oneVoice: false, preset: "", engRate: { azure: 1.15 }, autoCpm: 600,
}, LS.get("nr.prefs", {}));
// 기본 테마를 오리로 바꾼 뒤 처음 열 때 한 번: 예전 기본(종이)이던 기기도 오리로
if (!prefs.duckDefault) { if (prefs.theme === "paper") prefs.theme = "duck"; prefs.duckDefault = 1; LS.set("nr.prefs", prefs); }
const savePrefs = () => LS.set("nr.prefs", prefs);

const FONTS = {
  gowun: { label: "고운바탕", css: '"Gowun Batang", serif', url: "https://fonts.googleapis.com/css2?family=Gowun+Batang:wght@400;700&display=swap" },
  nanum: { label: "나눔명조", css: '"Nanum Myeongjo", serif', url: "https://fonts.googleapis.com/css2?family=Nanum+Myeongjo:wght@400;700&display=swap" },
  noto: { label: "본명조", css: '"Noto Serif KR", serif', url: "https://fonts.googleapis.com/css2?family=Noto+Serif+KR:wght@400;700&display=swap" },
  sans: { label: "고딕", css: 'var(--ui)', url: "" },
};
const THEMES = { paper: "종이", white: "흰색", dark: "어두움", black: "검정", duck: "오리" };
const NOTION_COLORS = { default: "#8a8a8a", gray: "#8a8a8a", brown: "#9a6b4f", orange: "#d9730d", yellow: "#b8920a", green: "#448361", blue: "#337ea9", purple: "#9065b0", pink: "#c14c8a", red: "#d44c47" };
const ENGINE_LABEL = { google: "Google", azure: "Azure", elevenlabs: "ElevenLabs" };

const view = $("#view");
const audio = $("#audio");
const state = { engines: null, works: null, work: {}, ep: {}, voiceLists: {} };

/* ---------------- 데이터 보관 (Cache API) ---------------- */

const DATA_CACHE = "nr-data";
async function dataGet(key) {
  try {
    const c = await caches.open(DATA_CACHE);
    const r = await c.match(`/__data/${encodeURIComponent(key)}`);
    return r ? await r.json() : null;
  } catch { return null; }
}
async function dataSet(key, value) {
  try {
    const c = await caches.open(DATA_CACHE);
    await c.put(`/__data/${encodeURIComponent(key)}`, new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } }));
  } catch { /* 무시 */ }
}

/* ---------------- API ---------------- */

async function api(path, opts = {}) {
  if (cfg.apiBase === "mock") return mockApi(path, opts);
  let res;
  try {
    res = await fetch(cfg.apiBase.replace(/\/+$/, "") + path, {
      method: opts.method || "GET",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    const e = new Error("인터넷에 연결되지 않았어요.");
    e.offline = true;
    throw e;
  }
  if (opts.raw) {
    if (!res.ok) { const e = new Error(`불러오지 못했어요 (${res.status})`); e.status = res.status; throw e; }
    return res;
  }
  const data = await res.json().catch(() => ({ ok: false, error: `응답 오류 (${res.status})` }));
  if (!res.ok || data.ok === false) {
    const e = new Error(data.error || `오류 (${res.status})`);
    e.status = res.status;
    e.code = data.code;
    if (data.code === "AUTH") {
      // 앱 키가 바뀌었거나 틀림 → 연결 화면으로
      cfg = { apiBase: cfg.apiBase, apiKey: "" };
      LS.set("nr.cfg", { ...cfg, apiBase: "" });
      cfg.apiBase = "";
      toast("앱 키가 맞지 않아요. 다시 넣어 주세요.", 4000);
      setTimeout(route, 0);
    }
    throw e;
  }
  return data;
}

/* ---------------- 공통 UI ---------------- */

let toastTimer;
function toast(msg, ms = 2400) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), ms);
}

function setHeader(title, { back = null, actions = "" } = {}) {
  $("#title").textContent = title;
  const b = $("#back");
  b.style.visibility = back ? "visible" : "hidden";
  b.onclick = () => { if (back) goUp(back); };
  $("#actions").innerHTML = actions;
  $("#top").classList.remove("hide");
  setProgress(0);
}

function setProgress(p) { $("#progress i").style.width = `${Math.max(0, Math.min(100, p))}%`; }

function openDialog(html, onMount) {
  const d = $("#dlg");
  d.innerHTML = html;
  // 폰에서 창을 열자마자 키보드·자동완성(예전에 친 글자)이 뜨지 않게
  d.querySelectorAll("input, textarea").forEach(i => i.setAttribute("autocomplete", "off"));
  d.showModal();
  const a = document.activeElement;
  if (a && d.contains(a) && a.matches("input, textarea") && !a.hasAttribute("autofocus")) a.blur();
  d.onclick = e => { if (e.target === d) d.close(); };
  d.querySelectorAll("[data-close]").forEach(b => b.onclick = () => d.close());
  onMount?.(d);
  return d;
}

function applyLook() {
  document.documentElement.dataset.theme = prefs.theme === "paper" ? "" : prefs.theme;
  const root = document.documentElement.style;
  root.setProperty("--fs", `${prefs.fontSize}px`);
  root.setProperty("--lh", prefs.lineHeight);
  const f = FONTS[prefs.font] || FONTS.gowun;
  root.setProperty("--font", f.css);
  if ($("#fontlink").getAttribute("href") !== f.url) $("#fontlink").setAttribute("href", f.url);
  // 오리 테마: 버튼·태그에 손글씨 글꼴(개구)
  if (prefs.theme === "duck" && !$("#handfont")) document.head.insertAdjacentHTML("beforeend", '<link id="handfont" rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Gowun+Dodum&display=swap">');
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  document.querySelector('meta[name="theme-color"]').setAttribute("content", bg || "#f7f3ec");
}

function timeAgo(iso) {
  if (!iso) return "";
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (m < 1) return "방금";
  if (m < 60) return `${m}분 전`;
  if (m < 1440) return `${Math.round(m / 60)}시간 전`;
  if (m < 43200) return `${Math.round(m / 1440)}일 전`;
  return new Date(iso).toLocaleDateString("ko-KR");
}

function fmtTime(s) {
  if (!isFinite(s)) return "0:00";
  s = Math.max(0, Math.floor(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/* ---------------- 라우팅 ---------------- */

window.addEventListener("hashchange", route);

/* ---------- 뒤로 가기 ----------
   회차끼리 이동(이전·다음 화, 자동 다음 화, 책갈피)은 기록을 쌓지 않고 바꿔치기한다.
   그래서 뒤로 가기(휴대폰 뒤로 버튼, ‹)를 누르면 거쳐 온 회차들이 아니라 회차 목록 → 메인으로 나간다.
---------------------------------- */
const navStack = [];
let navReplace = false;
const curHash = () => location.hash || "#/";

function trackNav() {
  const h = curHash();
  if (navReplace) { navReplace = false; navStack[Math.max(0, navStack.length - 1)] = h; return; }
  if (navStack[navStack.length - 2] === h) { navStack.pop(); return; }
  if (navStack[navStack.length - 1] !== h) navStack.push(h);
}

function go(path, { replace = false } = {}) {
  if (replace) { navReplace = true; location.replace(`#${path}`); }
  else location.hash = path;
}

// 위 화면으로: 바로 앞 기록이 그 화면이면 진짜 뒤로 가기, 아니면 바꿔치기
function goUp(path) {
  if (navStack[navStack.length - 2] === `#${path}`) history.back();
  else go(path, { replace: true });
}

const onEpRoute = () => curHash().startsWith("#/ep/");

// 앱을 회차 화면에서 바로 열었을 때도 뒤로 가기가 목록 → 메인으로 가게 기록을 깔아 둔다
(function seedHistory() {
  const h0 = location.hash;
  const p = h0.slice(1).split("/").filter(Boolean);
  // 새로 고침할 때마다 기록을 또 깔지 않게, 이 창에서 한 번만
  if (!p.length || p[0] === "setup" || sessionStorage.getItem("nr.seeded")) return;
  sessionStorage.setItem("nr.seeded", "1");
  history.replaceState(null, "", "#/");
  navStack.push("#/");
  if (p[0] === "ep" && p[1]) {
    history.pushState(null, "", `#/work/${p[1]}`);
    navStack.push(`#/work/${p[1]}`);
  }
  history.pushState(null, "", h0);
})();
async function route() {
  trackNav();
  pageRefresh = null;
  hideBubble();
  $("#epinfo")?.classList.remove("show");
  $("#epnav")?.classList.remove("show");
  const parts = (location.hash.slice(1) || "/").split("/").filter(Boolean).map(decodeURIComponent);
  window.scrollTo(0, 0);
  if (!cfg.apiBase || parts[0] === "setup") return viewSetup();
  try {
    if (!parts.length) return await viewWorks();
    if (parts[0] === "work") return await viewWork(parts[1]);
    if (parts[0] === "ep") return await viewReader(parts[1], parts[2], parts[3] != null ? Number(parts[3]) : null);
    if (parts[0] === "voices") return await viewVoices(parts[1]);
    if (parts[0] === "settings") return viewSettings();
    location.hash = "/";
  } catch (e) {
    view.innerHTML = `<div class="empty err">${esc(e.message)}<br><br><button class="btn" onclick="location.reload()">다시 시도</button></div>`;
  }
}

/* ---------------- 처음 연결 ---------------- */

// 연결 바꾸기·예시로 둘러보기를 눌러도 원래 연결(앱 키)은 nr.cfgPrev에 남겨 두고, 취소·예시 끝내기로 돌아간다
const realCfg = () => (cfg.apiBase && cfg.apiBase !== "mock" ? cfg : LS.get("nr.cfgPrev", null)) || { apiBase: "", apiKey: "" };
function useCfg(next) {
  cfg = next;
  LS.set("nr.cfg", cfg);
  LS.del("nr.cfgPrev");
  state.works = null; state.work = {}; state.ep = {};
  location.replace("#/");
  route();
}

function exitMock() {
  const prev = LS.get("nr.cfgPrev", null);
  if (prev?.apiBase && prev.apiKey) useCfg(prev);
  else go("/setup");
}

function viewSetup() {
  const was = realCfg();
  setHeader("소설 서재", cfg.apiBase ? { back: "/" } : {});
  view.innerHTML = `
    <div class="card stack" style="margin-top:20px">
      <h3 style="margin:0">연결하기</h3>
      <p class="muted">Worker 주소와 앱 키(APP_KEY)를 넣어 주세요. 한 번만 넣으면 이 기기에 저장돼요.</p>
      <div class="field"><label>Worker 주소</label><input id="sBase" placeholder="https://novelreader.○○○.workers.dev" value="${esc(was.apiBase || DEFAULT_API)}"></div>
      <div class="field" style="margin-top:10px"><label>앱 키</label><input id="sKey" type="password" value="${esc(was.apiKey || "")}"></div>
      <div class="row end" style="margin-top:14px">
        <button class="btn" id="sMock">예시로 둘러보기</button>
        <button class="btn primary" id="sGo">연결</button>
      </div>
    </div>`;
  $("#sGo").onclick = async () => {
    const next = { apiBase: $("#sBase").value.trim(), apiKey: $("#sKey").value.trim() };
    if (!/^https?:\/\//.test(next.apiBase)) return toast("Worker 주소를 https://로 시작하게 넣어 주세요.");
    const prev = cfg;
    cfg = next;
    try {
      const r = await api("/api/ping");
      state.engines = r.engines;
      toast("연결됐어요");
      useCfg(next);
    } catch (e) {
      cfg = prev;
      toast(e.message, 4000);
    }
  };
  $("#sMock").onclick = () => {
    if (cfg.apiBase && cfg.apiBase !== "mock") LS.set("nr.cfgPrev", cfg);
    cfg = { apiBase: "mock", apiKey: "" };
    LS.set("nr.cfg", cfg);
    state.works = null; state.work = {}; state.ep = {};
    location.replace("#/");
    route();
  };
}

/* ---------------- 작품 목록 ---------------- */

async function viewWorks() {
  setHeader("소설 서재", { actions: `<button class="icon" id="goSearch" aria-label="작품 찾기">🔍</button><button class="icon" id="rfBtn" aria-label="노션에서 새로 불러오기">⟳</button><button class="icon" id="goSettings" aria-label="설정">⚙</button>` });
  $("#goSettings").onclick = () => location.hash = "/settings";
  // 검색: 위 돋보기를 누르면 검색칸을 열고, 다시 누르면 닫으면서 검색어도 비움
  $("#goSearch").onclick = () => {
    const box = $(".search"), q = $("#wq");
    if (!box || !q) return;
    if (box.hidden) { box.hidden = false; box.scrollIntoView({ block: "center", behavior: "smooth" }); q.focus(); }
    else { box.hidden = true; q.value = ""; q.dispatchEvent(new Event("input")); }
  };

  const render = works => {
    if (works) lastWorks = works;
    const last = LS.get("nr.last", null);
    const cont = last ? `
      <div class="card link continue" data-go="#/ep/${last.workId}/${last.epId}">
        <div class="emoji">📖</div>
        <div class="grow"><div class="muted">이어 읽기</div><div class="name">${esc(last.workTitle)}</div><div class="muted">${esc(last.epTitle)}</div></div>
      </div>` : "";
    const card = w => `
      <div class="card link${isHidden(w.id) ? " hid" : ""}" data-go="#/work/${w.id}" data-q="${esc(w.title.toLowerCase())}">
        <div class="emoji" data-st="${stOf(w.id)}">${esc(w.icon || "📘")}</div>
        <div class="grow"><div class="name">${esc(w.title)} <button class="st ${stOf(w.id)}" data-stb="${w.id}" aria-label="읽음 상태 바꾸기">${ST_NAMES[stOf(w.id)]}</button></div><div class="muted"><button class="fin ${finOf(w.id)}" data-fin="${w.id}" aria-label="완결 여부 바꾸기">${FIN_NAMES[finOf(w.id)]}</button> ${prefs.workSort === "read" && LS.get("nr.workAt", {})[w.id] ? `${timeAgo(new Date(LS.get("nr.workAt", {})[w.id]).toISOString())} 읽음` : `${timeAgo(w.lastEdited)} 수정`}${shelvesOf(w.id).length ? ` · ${esc(shelvesOf(w.id).join(", "))}` : ""}</div></div>
        <button class="star s${starOf(w.id)}" data-star="${w.id}" aria-label="별표 바꾸기">${starOf(w.id) === 2 ? "★" : "☆"}</button>
        <button class="icon more" data-more="${w.id}" aria-label="읽음 상태·분류 정하기">⋯</button>
      </div>`;
    let stFilter = LS.get("nr.stFilter", "all");
    if (stFilter !== "all" && !ST_NAMES[stFilter]) stFilter = "all";
    // 숨긴 작품은 평소엔 빼고, '숨김' 칩을 고르면 숨긴 것만
    const hidCount = (works || []).filter(w => isHidden(w.id)).length;
    const inHidden = LS.get("nr.viewFilter", "all") === "hidden" && hidCount > 0;
    const pool = (works || []).filter(w => inHidden === isHidden(w.id));
    const stCount = k => pool.filter(w => stOf(w.id) === k).length;
    // 첫 줄: 읽음 상태 탭 (칸이 붙은 탭)
    const stChips = `<div class="seg st-tabs">${[["all", "전체", pool.length], ...Object.entries(ST_NAMES).map(([k, n]) => [k, n, stCount(k)])]
      .map(([k, n, c]) => `<button class="${stFilter === k ? "on" : ""}" data-stf="${k}">${n} <small>${c}</small></button>`).join("")}</div>`;
    // 둘째 줄: 별표·완결·분류를 한 줄에서 하나만 골라 보기
    const NONE = "__none__";
    const VIEWS = [["all", "전체"], ["s2", "★"], ["s1", "☆"], ["done", "완결"], ["ongoing", "미완결"],
      ...shelves.list.map(n => ["sh:" + n, n]), ...(shelves.list.length ? [["sh:" + NONE, "분류 없음"]] : []), ...(hidCount ? [["hidden", "숨김"]] : [])];
    let vf = LS.get("nr.viewFilter", "all");
    if (!VIEWS.some(([k]) => k === vf)) vf = "all";
    const vPass = (w, k) => k === "all" || k === "hidden" ? true : k === "s2" ? starOf(w.id) === 2 : k === "s1" ? starOf(w.id) === 1
      : (k === "done" || k === "ongoing") ? finOf(w.id) === k
      : k.slice(3) === NONE ? !shelvesOf(w.id).length : shelvesOf(w.id).includes(k.slice(3));
    const byStatus = pool.filter(w => stFilter === "all" || stOf(w.id) === stFilter);
    // 다 읽은 작품은 아래로 (그 안에서는 원래 순서 그대로)
    const workAt = LS.get("nr.workAt", {});
    const byRead = prefs.workSort === "read";
    if (byRead && works) seedWorkAt(works).then(ch => { if (ch && location.hash.replace(/^#/, "") in { "": 1, "/": 1 }) render(lastWorks); });
    let all = byStatus.filter(w => vPass(w, vf));
    if (byRead) all = all.sort((a, b) => (workAt[b.id] || 0) - (workAt[a.id] || 0)); // 안 읽은 작품은 수정순 그대로 뒤에
    all = all.sort((a, b) => (stOf(a.id) === "done") - (stOf(b.id) === "done"));
    const chips = `<div class="chips view-chips">${VIEWS.map(([k, n], i) => (i === 5 ? '<span class="chip-sep"></span>' : "")
      + `<button class="chip ${vf === k ? "on" : ""}" data-vf="${esc(k)}">${esc(n)}${k === "all" ? "" : ` <small>${k === "hidden" ? hidCount : byStatus.filter(w => vPass(w, k)).length}</small>`}</button>`).join("")}
      <button class="chip add" id="shelfEdit">${shelves.list.length ? "✎ 분류" : "＋ 분류"}</button></div>`;
    let body;
    if (!works) body = '<div class="empty loading">불러오는 중…</div>';
    else if (!all.length) body = '<div class="empty">여기에 맞는 작품이 없어요</div>';
    else body = all.map(card).join("");
    // 오리 카드: 숫자를 누르면 그 상태만 보기(한 번 더 누르면 전체), 오리를 누르면 숫자 접기
    const fold = LS.get("nr.heroFold", false);
    const hero = works ? `<div class="duck-hero${fold ? " fold" : ""}"><img src="duck/read.png" alt="접기·펴기" id="duckBtn">
      <div class="stats">${["reading", "none", "done"].map(k => `<button class="${stFilter === k ? "on" : ""}" data-stf="${k}"><i>${stCount(k)}</i>${ST_NAMES[k]}</button>`).join("")}</div></div>` : "";
    const mockBar = cfg.apiBase === "mock" ? `<div class="card mock-bar"><div class="grow"><b>예시로 둘러보는 중</b><div class="muted">진짜 소설이 아니에요</div></div><button class="btn primary small" id="mockExit">예시 끝내기</button></div>` : "";
    view.innerHTML = mockBar + hero + cont + (works ? `<h2 class="sec">작품</h2><div class="search"${workQuery ? "" : " hidden"}><input id="wq" type="search" placeholder="작품 이름으로 찾기" autocomplete="off" value="${esc(workQuery)}"></div>${stChips}${chips}` : "") + body;
    $("#mockExit")?.addEventListener("click", exitMock);
    view.querySelectorAll("[data-go]").forEach(el => el.onclick = e => {
      if (e.target.closest("[data-more], [data-stb], [data-star], [data-fin]")) return;
      const p = el.dataset.go.slice(1);
      const m = p.match(/^\/ep\/([^/]+)\//);
      // 메인에서 바로 회차로 가도 뒤로 가기는 그 작품 회차 목록(상위)으로
      if (m) { history.pushState(null, "", `#/work/${m[1]}`); navStack.push(`#/work/${m[1]}`); }
      location.hash = p;
    });
    view.querySelectorAll("[data-more]").forEach(el => el.onclick = () => openShelfPicker(el.dataset.more, () => render(lastWorks)));
    // 검색: 다시 그리지 않고 카드만 숨겨서 입력하는 동안 키보드가 내려가지 않게
    const applyQuery = () => {
      const q = workQuery.trim().toLowerCase();
      let shown = 0;
      view.querySelectorAll(".card[data-q]").forEach(c => { const ok = !q || c.dataset.q.includes(q); c.hidden = !ok; shown += ok; });
      let none = $("#wqNone");
      if (q && !shown) { if (!none) view.insertAdjacentHTML("beforeend", '<div class="empty" id="wqNone">찾는 작품이 없어요</div>'); }
      else none?.remove();
    };
    $("#wq")?.addEventListener("input", e => { workQuery = e.target.value; applyQuery(); });
    applyQuery();
    view.querySelectorAll("[data-vf]").forEach(el => el.onclick = () => { LS.set("nr.viewFilter", el.dataset.vf === vf ? "all" : el.dataset.vf); render(lastWorks); }); // 고른 칩을 다시 누르면 전체
    view.querySelectorAll("[data-star]").forEach(el => el.onclick = () => {
      const id = el.dataset.star, next = (starOf(id) + 1) % 3;
      setStar(id, next); saveShelvesLocal(); render(lastWorks);
      toast(next ? `${STAR_NAMES[next]} 표시했어요` : "별표를 뺐어요");
    });
    view.querySelectorAll("[data-fin]").forEach(el => el.onclick = () => {
      const id = el.dataset.fin, order = Object.keys(FIN_NAMES);
      const next = order[(order.indexOf(finOf(id)) + 1) % order.length];
      setFin(id, next); saveShelvesLocal(); render(lastWorks);
      toast(`${FIN_NAMES[next]}로 바꿨어요`);
    });
    view.querySelectorAll("[data-stb]").forEach(el => el.onclick = () => {
      const id = el.dataset.stb, order = Object.keys(ST_NAMES);
      const next = order[(order.indexOf(stOf(id)) + 1) % order.length];
      setSt(id, next); saveShelvesLocal(); render(lastWorks);
      toast(`${ST_NAMES[next]}으로 바꿨어요`);
    });
    view.querySelectorAll("[data-stf]").forEach(el => el.onclick = () => { LS.set("nr.stFilter", el.dataset.stf === stFilter ? "all" : el.dataset.stf); render(lastWorks); });
    $("#duckBtn")?.addEventListener("click", () => { const h = $(".duck-hero"); h.classList.toggle("fold"); LS.set("nr.heroFold", h.classList.contains("fold"));
      // 접으면 숫자가 안 보이니 상태 거르기도 풀기
      if (h.classList.contains("fold") && stFilter !== "all") { LS.set("nr.stFilter", "all"); render(lastWorks); } });
    if ($("#shelfEdit")) $("#shelfEdit").onclick = () => openShelfEditor(() => render(lastWorks));
  };

  const fetchWorks = async () => {
    const r = await api("/api/works");
    state.works = r.works;
    dataSet("works", r.works);
    if (location.hash.slice(1) === "/" || !location.hash) render(r.works);
  };
  setRefresh(async () => { await Promise.all([fetchWorks(), pullShelves()]); render(lastWorks); toast("노션에서 새로 불러왔어요"); });

  render(state.works);
  if (!state.works) { const saved = await dataGet("works"); if (saved) render(saved); }
  pullShelves().then(changed => { if (changed && (location.hash.slice(1) === "/" || !location.hash)) render(lastWorks); });
  try {
    await fetchWorks();
  } catch (e) {
    if (!state.works) toast(e.message);
  }
}

/* ---------------- 회차 목록 ---------------- */

async function loadWork(workId, { fresh = false } = {}) {
  if (!fresh && state.work[workId]) return state.work[workId];
  const cached = await dataGet(`work:${workId}`);
  if (cached && !fresh) {
    state.work[workId] = cached;
    refreshWork(workId);
    return cached;
  }
  return refreshWork(workId);
}

async function refreshWork(workId, { strict = false } = {}) {
  try {
    const r = await api(`/api/works/${workId}${strict ? "?fresh=1" : ""}`);
    const title = (state.works || await dataGet("works") || []).find(w => w.id === workId);
    const work = { ...r, title: title?.title || state.work[workId]?.title || "", icon: title?.icon || "" };
    state.work[workId] = work;
    dataSet(`work:${workId}`, work);
    return work;
  } catch (e) {
    if (state.work[workId] && !strict) return state.work[workId];
    throw e;
  }
}

/* ---------- 읽은 기록 (기기끼리 Worker로 동기화) ---------- */

function markRead(epId) {
  const read = new Set(LS.get("nr.read", []));
  if (read.has(epId)) return;
  read.add(epId);
  LS.set("nr.read", [...read]);
  autoDone(epId);
  // 예전에 읽음을 지웠던 회차를 다시 다 읽었으면 그때를 남겨서 지운 기록을 이기게
  const unread = LS.get("nr.unread", {});
  if (unread[epId]) { const ra = LS.get("nr.readAt", {}); ra[epId] = Date.now(); LS.set("nr.readAt", ra); }
  queueSync();
}

// 완결 작품의 회차(번호 없는 프롤로그·에필로그 포함)를 모두 읽었으면 '다 읽음'으로
function autoDone(epId) {
  const [workId, work] = Object.entries(state.work || {}).find(([, w]) => w?.episodes?.some(e => e.id === epId)) || [];
  if (!work || stOf(workId) === "done" || finOf(workId) !== "done") return; // 완결 작품만
  const read = new Set(LS.get("nr.read", []));
  if (!work.episodes.every(e => read.has(e.id))) return;
  setSt(workId, "done"); saveShelvesLocal();
  toast(`"${work.title}" 회차를 모두 읽어서 '다 읽음'으로 바꿨어요`);
}

// 작품별 마지막으로 읽은(들은) 때 — '읽은 순' 정렬용, 기기끼리 동기화
function touchWork(workId) {
  if (!workId) return;
  const m = LS.get("nr.workAt", {}); m[workId] = Date.now(); LS.set("nr.workAt", m);
}

// 처음 한 번: 이 기기에 남은 회차 읽은 위치(시간)로 작품별 마지막 읽은 때를 채움
async function seedWorkAt(works) {
  if (LS.get("nr.workAtSeeded", false)) return false;
  LS.set("nr.workAtSeeded", true);
  const m = LS.get("nr.workAt", {});
  let changed = false;
  for (const w of works) {
    const cached = await dataGet(`work:${w.id}`).catch(() => null);
    const t = Math.max(0, ...(cached?.episodes || []).map(e => LS.get(`nr.pos.${e.id}`, {}).at || 0));
    if (t > (m[w.id] || 0)) { m[w.id] = t; changed = true; }
  }
  if (changed) { LS.set("nr.workAt", m); queueSync(); }
  return changed;
}

// 읽음 지우기: ✓·퍼센트를 없애고, 다른 기기에도 지운 것으로 맞춰지게 지운 때를 남김
function clearRead(epIds) {
  const now = Date.now(), ids = new Set(epIds);
  LS.set("nr.read", LS.get("nr.read", []).filter(id => !ids.has(id)));
  const unread = LS.get("nr.unread", {}), ra = LS.get("nr.readAt", {});
  for (const id of ids) {
    unread[id] = now; delete ra[id];
    if (LS.get(`nr.pos.${id}`, null)) LS.set(`nr.pos.${id}`, { block: 0, pct: 0, at: now, clr: 1 });
  }
  LS.set("nr.unread", unread); LS.set("nr.readAt", ra);
  queueSync();
}

function localProgress() {
  const pos = {};
  for (const k of Object.keys(localStorage)) {
    if (!k.startsWith("nr.pos.")) continue;
    const v = LS.get(k, null);
    if (v?.at) pos[k.slice(7)] = { block: v.block || 0, pct: v.pct || 0, at: v.at, ...(v.clr ? { clr: 1 } : {}) };
  }
  return { read: LS.get("nr.read", []), pos, last: LS.get("nr.last", null), unread: LS.get("nr.unread", {}), readAt: LS.get("nr.readAt", {}), workAt: LS.get("nr.workAt", {}) };
}

function applyProgress(p) {
  if (!p) return;
  const unread = { ...LS.get("nr.unread", {}) }, ra = { ...LS.get("nr.readAt", {}) };
  for (const [id, t] of Object.entries(p.unread || {})) if (t > (unread[id] || 0)) unread[id] = t;
  for (const [id, t] of Object.entries(p.readAt || {})) if (t > (ra[id] || 0)) ra[id] = t;
  LS.set("nr.unread", unread); LS.set("nr.readAt", ra);
  const wa = { ...LS.get("nr.workAt", {}) };
  for (const [id, t] of Object.entries(p.workAt || {})) if (t > (wa[id] || 0)) wa[id] = t;
  LS.set("nr.workAt", wa);
  LS.set("nr.read", [...new Set([...LS.get("nr.read", []), ...(p.read || [])])].filter(id => !((unread[id] || 0) > (ra[id] || 0))));
  for (const [id, v] of Object.entries(p.pos || {})) {
    const cur = LS.get(`nr.pos.${id}`, {});
    if ((v.at || 0) > (cur.at || 0)) { const n = { ...cur, block: v.block, pct: v.pct, at: v.at }; if (v.clr) { n.clr = 1; delete n.listenBlock; } else delete n.clr; LS.set(`nr.pos.${id}`, n); }
  }
  const last = LS.get("nr.last", null);
  if (p.last?.epId && (p.last.at || 0) > (last?.at || 0)) {
    LS.set("nr.last", p.last);
    if (p.last.workId) LS.set(`nr.lastep.${p.last.workId}`, p.last.epId);
  }
}

let syncTimer;
const canSync = () => cfg.apiBase && cfg.apiBase !== "mock" && cfg.apiKey;
function queueSync() {
  if (!canSync()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(pushProgress, 3000);
}
async function pushProgress() {
  clearTimeout(syncTimer);
  if (!canSync()) return;
  try { applyProgress((await api("/api/progress", { method: "PUT", body: localProgress() })).progress); } catch { /* 다음에 다시 */ }
}
async function pullProgress() {
  if (!canSync()) return;
  try { applyProgress((await api("/api/progress")).progress); } catch { /* 오프라인 */ }
}

function epProgress(epId) {
  const p = LS.get(`nr.pos.${epId}`, null);
  return p && !p.clr ? p.pct || 0 : null; // null = 한 번도 안 연 회차(또는 읽음을 지운 회차)
}

async function viewWork(workId) {
  setHeader("", { back: "/", actions: `<button class="icon" id="wMarks" aria-label="책갈피">🔖</button><button class="icon" id="rfBtn" aria-label="노션에서 새로 불러오기">⟳</button><button class="icon" id="goVoices" aria-label="목소리">🎙</button>` });
  $("#wMarks").onclick = () => openMarksDialog(workId);
  $("#goVoices").onclick = () => location.hash = `/voices/${workId}`;
  view.innerHTML = '<div class="empty loading">불러오는 중…</div>';
  let filter = LS.get(`nr.filter.${workId}`, "전체");

  const render = work => {
    $("#title").textContent = work.title || "회차";
    const read = new Set(LS.get("nr.read", []));
    const routes = ["전체", ...work.routes.map(r => r.name)];
    let eps = work.episodes;
    if (filter !== "전체") eps = eps.filter(e => e.route === filter);
    const last = LS.get(`nr.lastep.${workId}`, null);
    const lastEp = last && work.episodes.find(e => e.id === last);
    view.innerHTML = `
      <div class="wk-marks"><div class="seg" id="wFin">${Object.entries(FIN_NAMES).map(([k, n]) => `<button data-v="${k}" class="${String(finOf(workId)) === k ? "on" : ""}">${n}</button>`).join("")}</div><div class="seg" id="wStar">${Object.entries(STAR_NAMES).map(([k, n]) => `<button data-v="${k}" class="${String(starOf(workId)) === k ? "on" : ""}">${n}</button>`).join("")}</div></div>
      <div class="seg st-seg" id="wSt">${Object.entries(ST_NAMES).map(([k, n]) => `<button data-v="${k}" class="${stOf(workId) === k ? "on" : ""}">${n}</button>`).join("")}</div>
      ${lastEp ? `<div class="card link continue" id="cont"><div class="emoji">📖</div><div class="grow"><div class="muted">이어 읽기${epProgress(lastEp.id) && !read.has(lastEp.id) ? ` · ${epProgress(lastEp.id)}%` : ""}</div><div class="name">${esc(lastEp.title)}</div></div></div>` : ""}
      ${routes.length > 2 ? `<div class="chips">${routes.map(r => `<button class="chip ${r === filter ? "on" : ""}" data-r="${esc(r)}">${esc(r)}</button>`).join("")}</div>` : ""}
      <div>${eps.map(e => {
        const pct = epProgress(e.id);
        const isRead = read.has(e.id);
        const reading = !isRead && pct != null;
        const isLast = lastEp && lastEp.id === e.id;
        const cks = (work.checks || []).map(name => `<button class="ck ${e.checks?.[name] ? "on" : ""}" data-ck="${esc(name)}" data-ep="${e.id}" aria-label="${esc(name)}"><b></b>${(work.checks.length > 1 || name !== "체크박스") ? `<small>${esc(name)}</small>` : ""}</button>`).join("");
        return `<div class="ep ${isRead ? "read" : ""} ${reading ? "reading" : ""} ${isLast ? "here" : ""}" data-id="${e.id}">
          <div class="no">${typeof e.no === "number" ? e.no : "·"}${isRead ? '<small>✓</small>' : ""}</div>
          <div class="grow">
            <div class="t">${esc(e.title)}</div>
            ${e.summary ? `<div class="s">${esc(e.summary)}</div>` : ""}
            <div class="meta">${isLast ? '<span class="tag here">📖 여기까지 읽음</span>' : ""}${isRead ? '<span class="tag readtag">✓ 다 읽음</span>' : ""}${reading ? `<span class="tag readtag">${pct ? `${pct}% 읽음` : "열어 봄"}</span>` : ""}${e.route && e.route !== "본편" ? `<span class="tag">${esc(e.route)}</span>` : ""}</div>
            ${reading ? `<div class="bar-mini"><i style="width:${pct}%"></i></div>` : ""}
          </div>${cks ? `<div class="cks">${cks}</div>` : ""}</div>`;
      }).join("") || '<div class="empty">회차가 없어요</div>'}</div>
`;
    // 길게 누르면 그 회차 읽음 지우기
    const askClear = el => {
      const ep = work.episodes.find(x => x.id === el.dataset.id);
      if (!ep || !(read.has(ep.id) || epProgress(ep.id) != null)) return toast("아직 읽은 기록이 없는 회차예요");
      if (!confirm(`"${ep.title}" 읽은 기록(✓·퍼센트)을 지울까요?`)) return;
      clearRead([ep.id]);
      if (LS.get(`nr.lastep.${workId}`, null) === ep.id) localStorage.removeItem(`nr.lastep.${workId}`);
      render(work); toast("읽은 기록을 지웠어요");
    };
    view.querySelectorAll(".ep").forEach(el => {
      let timer = null, longed = false;
      const cancel = () => clearTimeout(timer);
      el.addEventListener("touchstart", e => { if (e.target.closest("[data-ck]")) return; longed = false; timer = setTimeout(() => { longed = true; navigator.vibrate?.(15); askClear(el); }, 550); }, { passive: true });
      el.addEventListener("touchmove", cancel, { passive: true });
      el.addEventListener("touchend", cancel);
      el.addEventListener("contextmenu", e => { e.preventDefault(); if (!longed) askClear(el); });
      el.onclick = e => {
        if (longed) { longed = false; return; }
        if (e.target.closest("[data-ck]")) return;
        location.hash = `/ep/${workId}/${el.dataset.id}`;
      };
    });
    view.querySelectorAll("[data-ck]").forEach(b => b.onclick = e => { e.stopPropagation(); toggleCheck(workId, b.dataset.ep, b.dataset.ck, b); });
    view.querySelectorAll("[data-r]").forEach(el => el.onclick = () => { filter = el.dataset.r; LS.set(`nr.filter.${workId}`, filter); render(work); });
    if ($("#cont")) $("#cont").onclick = () => location.hash = `/ep/${workId}/${lastEp.id}`;
    for (const [box, fn] of [["#wFin", setFin], ["#wStar", setStar]]) $(box).querySelectorAll("[data-v]").forEach(b => b.onclick = () => {
      fn(workId, b.dataset.v); saveShelvesLocal();
      $(box).querySelectorAll("[data-v]").forEach(x => x.classList.toggle("on", x === b));
    });
    $("#wSt").querySelectorAll("[data-v]").forEach(b => b.onclick = () => {
      setSt(workId, b.dataset.v); saveShelvesLocal();
      $("#wSt").querySelectorAll("[data-v]").forEach(x => x.classList.toggle("on", x === b));
    });
  };

  setRefresh(async () => {
    const w = await refreshWork(workId, { strict: true });
    if (location.hash.slice(1) === `/work/${workId}`) render(w);
    toast(`노션에서 새로 불러왔어요 · ${w.episodes.length}화`);
  });
  const work = await loadWork(workId);
  render(work);
  const fresh = await refreshWork(workId).catch(() => null);
  if (fresh && location.hash.slice(1) === `/work/${workId}`) render(fresh);
}

/* ---------------- 본문 ---------------- */

const EP_VER = 2; // Worker의 EP_VER과 같게 (2: 본문 속 그림)
async function loadEpisode(epId, { fresh = false } = {}) {
  if (!fresh && state.ep[epId]) return state.ep[epId];
  let old = null;
  if (!fresh) {
    const cached = await dataGet(`ep:${epId}`);
    if (cached && (cached.v || 1) >= EP_VER) { state.ep[epId] = cached; return cached; }
    old = cached; // 그림이 빠져 있던 예전 저장본: 새로 받되, 안 되면(인터넷 없음) 이걸로
  }
  let r;
  try { r = await api(`/api/episodes/${epId}`); }
  catch (e) { if (old) { state.ep[epId] = old; return old; } throw e; }
  state.ep[epId] = r.episode;
  dataSet(`ep:${epId}`, r.episode);
  return r.episode;
}

function runsHtml(runs) {
  return (runs || []).map(r => {
    let h = esc(r.t).replace(/\n/g, "<br>");
    if (r.b) h = `<b>${h}</b>`;
    if (r.i) h = `<i>${h}</i>`;
    if (r.s) h = `<s>${h}</s>`;
    if (r.u) h = `<u>${h}</u>`;
    return h;
  }).join("");
}

function charColor(work, name) {
  const c = work?.characters?.find(x => x.name === name);
  return NOTION_COLORS[c?.color] || "var(--accent)";
}

function blockHtml(b, i, work) {
  const attr = `data-i="${i}"`;
  switch (b.kind) {
    case "divider": return `<hr ${attr}>`;
    case "image": return `<figure class="pic" ${attr}><img data-img="${esc(b.id)}" data-ver="${esc(b.ver || "")}" data-ext="${esc(b.ext || "")}" alt="${esc(b.plain || "그림")}">${b.plain ? `<figcaption>${esc(b.plain)}</figcaption>` : ""}</figure>`;
    case "scene": return `<div class="scene" ${attr}>${esc(b.plain.replace(/^\s*▌\s*/, ""))}</div>`;
    case "note": return `<p class="note" ${attr}>${runsHtml(b.runs)}</p>`;
    case "heading": return `<h2 ${attr}>${runsHtml(b.runs)}</h2>`;
    case "dialogue": return `<p class="dlg" ${attr}><span class="who" style="color:${charColor(work, b.speaker)}">${esc(b.speaker)}</span>${runsHtml(b.runs)}</p>`;
    default: return `<p class="nar" ${attr}>${runsHtml(b.runs)}</p>`;
  }
}

const reader = { workId: null, epId: null, saveTimer: null, prev: null, next: null };

async function viewReader(workId, epId, jumpBlock = null) {
  reader.workId = workId;
  reader.epId = epId;
  setHeader("", {
    back: `/work/${workId}`,
    actions: `<button class="icon" id="rMarks" aria-label="책갈피">🔖</button><button class="icon" id="rAuto" aria-label="자동 스크롤">⇣</button><button class="icon" id="rListen" aria-label="듣기">🎧</button><button class="icon" id="rLook" aria-label="글자 설정">Aa</button><button class="icon" id="rReload" aria-label="새로고침">⟳</button>`,
  });
  view.innerHTML = '<div class="empty loading">불러오는 중…</div>';

  const work = await loadWork(workId).catch(() => null);
  let ep = await loadEpisode(epId);
  renderReader(work, ep, jumpBlock == null, jumpBlock);
  if (jumpBlock != null) { blockEl(jumpBlock)?.classList.add("flash"); history.replaceState(null, "", `#/ep/${workId}/${epId}`); navStack[navStack.length - 1] = curHash(); }
  $("#rMarks").onclick = () => openMarksDialog(workId);
  setTimeout(() => { if (reader.epId === epId) saveReadPos(); }, 600);

  $("#rLook").onclick = openLookPanel;
  $("#rAuto").onclick = () => auto.on ? stopAuto() : startAuto();
  $("#rListen").onclick = () => startListening(workId, epId, firstVisibleBlock());
  setRefresh(async () => {
    const fresh = await loadEpisode(epId, { fresh: true });
    renderReader(work, fresh, false, firstVisibleBlock());
    toast("노션에서 새로 불러왔어요");
  }, "#rReload");

  const ctx = LS.get("nr.last", {});
  LS.set("nr.last", { ...ctx, workId, epId, workTitle: work?.title || "", epTitle: ep.title, at: Date.now() });
  touchWork(workId);
  LS.set(`nr.lastep.${workId}`, epId);
  queueSync();
  // 회차 번호가 있는 회차를 열 때만 '읽는 중'으로 (번호 빈 프롤로그·외전 등은 그대로)
  const epNo = work?.episodes?.find(e => e.id === epId)?.no;
  if (workId && typeof epNo === "number" && stOf(workId) === "none") { setSt(workId, "reading"); saveShelvesLocal(); }

  // 노션에서 바뀌었으면 조용히 새로 고침
  if (cfg.apiBase !== "mock") {
    api(`/api/episodes/${epId}`).then(r => {
      if (r.episode.lastEdited !== ep.lastEdited && reader.epId === epId) {
        state.ep[epId] = r.episode;
        dataSet(`ep:${epId}`, r.episode);
        renderReader(work, r.episode, false, firstVisibleBlock());
      }
    }).catch(() => {});
  }
}

/* ---------- 본문 속 그림 ----------
   Worker(/api/image/{블록})에서 받아 이 기기(nr-img)에 저장 → 다음엔 인터넷 없이도 보임.
   그림이 늦게 뜨면서 글이 밀리지 않게, 화면 위쪽(이미 지나간 곳)에서 커지면 그만큼 스크롤을 보정 */
async function imageUrl(id, ver, ext) {
  const c = await caches.open("nr-img");
  const key = `/__img/${id}/${encodeURIComponent(ver)}`;
  let r = await c.match(key);
  if (!r) {
    const res = await api(`/api/image/${id}`, { raw: true });
    await c.put(key, res.clone()).catch(() => {});
    r = res;
  }
  return URL.createObjectURL(await r.blob());
}

function fillImages(root) {
  root.querySelectorAll("img[data-img]:not([src])").forEach(async img => {
    const fig = img.closest("figure");
    let url;
    try { url = await imageUrl(img.dataset.img, img.dataset.ver, img.dataset.ext); }
    catch { if (img.dataset.ext) url = img.dataset.ext; else { fig.classList.add("broken"); return; } }
    const before = fig.offsetHeight;
    img.onload = () => {
      fig.classList.add("ready");
      const delta = fig.offsetHeight - before;
      if (delta && fig.getBoundingClientRect().bottom <= 80) {
        window.scrollBy(0, delta);
        if (auto.on) auto.y += delta;
      }
    };
    img.onerror = () => fig.classList.add("broken");
    img.src = url;
  });
}

function renderReader(work, ep, restore, keepBlock) {
  if (reader.epId !== ep.id) return;
  $("#title").textContent = ep.title;
  const eps = work?.episodes || [];
  const idx = eps.findIndex(e => e.id === ep.id);
  const prev = idx > 0 ? eps[idx - 1] : null;
  const next = idx >= 0 && idx < eps.length - 1 ? eps[idx + 1] : null;
  reader.prev = prev;
  reader.next = next;
  view.innerHTML = `
    <div class="ep-top">
      <button class="btn small" id="tPrev" ${prev ? "" : "disabled"}>‹ 이전 화</button>
      <button class="btn small" id="tList">목록</button>
      <button class="btn small" id="tNext" ${next ? "" : "disabled"}>다음 화 ›</button>
    </div>
    <article class="reader ${prefs.showNames ? "" : "nonames"}" id="art">
      <h1>${esc(ep.title)}</h1>
      ${ep.blocks.map((b, i) => blockHtml(b, i, work)).join("")}
    </article>
    ${(work?.checks || []).length ? `<div class="ep-checks">${work.checks.map(name => {
      const on = work.episodes.find(e => e.id === ep.id)?.checks?.[name];
      return `<button class="ck big ${on ? "on" : ""}" data-ck="${esc(name)}" data-ep="${ep.id}"><b></b><span>${esc(name)}</span></button>`;
    }).join("")}</div>` : ""}
    <div class="duck-end"></div>
    <div class="ep-nav">
      <button class="btn" id="pPrev" ${prev ? "" : "disabled"}>◀ 이전 화</button>
      <button class="btn primary" id="pNext" ${next ? "" : "disabled"}>다음 화 ▶</button>
    </div>`;
  if (prev) $("#pPrev").onclick = $("#tPrev").onclick = () => goEp("prev");
  if (next) $("#pNext").onclick = $("#tNext").onclick = () => goEp("next");
  $("#tList").onclick = () => goEp("list");
  view.querySelectorAll(".ep-checks [data-ck]").forEach(b => b.onclick = () => toggleCheck(reader.workId, b.dataset.ep, b.dataset.ck, b));
  $("#art").onclick = onArticleTap;

  if (keepBlock != null) scrollToBlock(keepBlock, false);
  else if (restore) {
    const pos = LS.get(`nr.pos.${ep.id}`, null);
    if (pos?.block > 0) scrollToBlock(pos.block, false);
  }
  if (player.epId === ep.id) markSpeaking(player.curBlock, false);
  paintMarks();
  fillImages(view);
}

function blockEl(i) { return document.querySelector(`#art [data-i="${i}"]`); }

function scrollToBlock(i, smooth = true) {
  const el = blockEl(i);
  if (!el) return;
  const y = el.getBoundingClientRect().top + window.scrollY - window.innerHeight * 0.3;
  window.scrollTo({ top: Math.max(0, y), behavior: smooth ? "smooth" : "auto" });
}

function firstVisibleBlock() {
  const els = document.querySelectorAll("#art [data-i]");
  for (const el of els) if (el.getBoundingClientRect().bottom > 70) return Number(el.dataset.i);
  return 0;
}

// 읽은 위치 저장. 한 번 연 회차는 스크롤하지 않아도 "몇 % 읽음"이 남는다.
// 퍼센트는 지금까지 가장 많이 읽은 값을 남기고(위로 다시 올려도 줄지 않게), 위치는 지금 위치.
function saveReadPos() {
  if (!$("#art") || !reader.epId) return;
  const max = document.documentElement.scrollHeight - window.innerHeight;
  const pct = Math.round(max > 0 ? (window.scrollY / max) * 100 : 100);
  const prev = LS.get(`nr.pos.${reader.epId}`, {});
  delete prev.clr;
  LS.set(`nr.pos.${reader.epId}`, { ...prev, block: firstVisibleBlock(), pct: Math.max(pct, prev.pct || 0), at: Date.now() });
  if (pct > 97) markRead(reader.epId);
  queueSync();
}

// 스크롤: 읽은 위치 저장, 진행 막대, 위쪽 바 숨기기
let lastY = 0;
window.addEventListener("scroll", () => {
  const y = window.scrollY;
  if (!reader.epId || !$("#art")) { lastY = y; return; }
  const max = document.documentElement.scrollHeight - window.innerHeight;
  const pct = max > 0 ? (y / max) * 100 : 100;
  setProgress(pct);
  if (Math.abs(y - lastY) > 8) {
    $("#top").classList.toggle("hide", y > lastY && y > 120);
    $("#epnav")?.classList.remove("show");
  }
  lastY = y;
  hideBubble();
  userScrolledAt = Date.now();
  clearTimeout(reader.saveTimer);
  reader.saveTimer = setTimeout(saveReadPos, 400);
}, { passive: true });


/* ---------------- 자동 스크롤 (눈으로 읽을 때) ----------------
   빠르기는 "분당 글자 수". 지금 읽는 줄(화면 위에서 35%)에 걸린 문단의 글자 수로
   그 문단을 지나가는 시간을 정한다 → 긴 문단은 천천히, 짧은 대사는 빨리.
   손으로 건드리면 잠깐 멈췄다가 이어서, 회차 끝에서는 "다음 화 자동"이면 다음 화로. */
const auto = { on: false, paused: false, holdUntil: 0, touching: false, y: 0, last: 0, raf: 0, bi: 0, pendingEp: null, endAt: 0, wake: null };
const AUTO_LINE = 0.35;

function autoChars(i) {
  const b = state.ep[reader.epId]?.blocks?.[i];
  if (!b || b.kind === "divider") return 0;
  return (b.plain || "").replace(/\s/g, "").length;
}

function startAuto() {
  if (isPlaying()) { toast("듣는 중에는 읽는 곳을 따라가요"); return; }
  auto.on = true; auto.paused = false; auto.pendingEp = null; auto.endAt = 0;
  auto.y = window.scrollY; auto.last = 0; auto.holdUntil = 0;
  hideBubble();
  autoWake(true);
  renderAutoBar();
  cancelAnimationFrame(auto.raf);
  auto.raf = requestAnimationFrame(autoTick);
}

function stopAuto() {
  auto.on = false; auto.pendingEp = null;
  cancelAnimationFrame(auto.raf);
  autoWake(false);
  $("#autobar")?.remove();
  $("#epnav")?.classList.remove("above2");
}

// 자동 스크롤 중에는 화면이 꺼지지 않게
async function autoWake(on) {
  try {
    if (on && !auto.wake && navigator.wakeLock) { auto.wake = await navigator.wakeLock.request("screen"); auto.wake.addEventListener?.("release", () => { auto.wake = null; }); }
    if (!on && auto.wake) { await auto.wake.release(); auto.wake = null; }
  } catch { auto.wake = null; }
}

function renderAutoBar() {
  let bar = $("#autobar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "autobar";
    bar.onclick = e => {
      const b = e.target.closest("[data-a]");
      if (!b) return;
      e.stopPropagation();
      b.blur();
      const a = b.dataset.a;
      if (a === "slow" || a === "fast") {
        prefs.autoCpm = Math.min(2000, Math.max(200, (prefs.autoCpm || 600) + (a === "fast" ? 50 : -50)));
        savePrefs();
      }
      if (a === "pause") return autoTogglePause();
      if (a === "up") return autoStep(-1);
      if (a === "stop") return stopAuto();
      renderAutoBar();
    };
    document.body.appendChild(bar);
  }
  bar.innerHTML = `
    <button data-a="slow" aria-label="느리게">−</button>
    <span><b>${prefs.autoCpm || 600}</b>자/분</span>
    <button data-a="fast" aria-label="빠르게">+</button>
    <button data-a="up" aria-label="한 문단 위로">↑</button>
    <button data-a="pause" aria-label="${auto.paused ? "이어서" : "멈춤"}">${auto.paused ? "▶" : "⏸"}</button>
    <button data-a="stop" aria-label="끄기">✕</button>`;
  bar.classList.toggle("above", !$("#player").hidden);
  $("#epnav")?.classList.add("above2");
}

function autoTick(now) {
  if (!auto.on) return;
  auto.raf = requestAnimationFrame(autoTick);
  const dt = auto.last ? Math.min(0.1, (now - auto.last) / 1000) : 0;
  auto.last = now;

  // 다음 화로 넘어가는 중: 그 화가 그려지면 1초 뒤 이어서
  if (auto.pendingEp) {
    if (!location.hash.startsWith("#/ep/") || reader.epId !== auto.pendingEp) return stopAuto();
    if (!$("#art")) return;
    if (!auto.endAt) auto.endAt = now + 1000;
    if (now < auto.endAt) return;
    auto.pendingEp = null; auto.endAt = 0; auto.y = window.scrollY; auto.bi = 0;
    renderAutoBar();
    return;
  }
  if (!location.hash.startsWith("#/ep/") || !$("#art")) return stopAuto();
  if (isPlaying()) return stopAuto();
  if (auto.paused || auto.touching || $("#dlg").open || coverOn() || !$("#bubble").hidden || now < auto.holdUntil) { auto.y = window.scrollY; return; }
  // 그 사이 손으로 옮겼으면 그 자리에서 이어서
  if (Math.abs(window.scrollY - auto.y) > 3) auto.y = window.scrollY;

  const els = document.querySelectorAll("#art [data-i]");
  if (!els.length) return;
  const line = window.innerHeight * AUTO_LINE;
  let i = Math.min(auto.bi, els.length - 1);
  while (i > 0 && els[i].getBoundingClientRect().top > line) i--;
  while (i < els.length - 1 && els[i + 1].getBoundingClientRect().top <= line) i++;
  auto.bi = i;
  const top = els[i].getBoundingClientRect().top;
  const bottom = i < els.length - 1 ? els[i + 1].getBoundingClientRect().top : els[i].getBoundingClientRect().bottom;
  const secs = Math.max(0.6, autoChars(Number(els[i].dataset.i)) / (prefs.autoCpm || 600) * 60);
  const speed = Math.max(1, bottom - top) / secs; // px/초

  const max = document.documentElement.scrollHeight - window.innerHeight;
  const atEnd = window.scrollY >= max - 1 || els[els.length - 1].getBoundingClientRect().bottom < line;
  if (atEnd) {
    if (!auto.endAt) auto.endAt = now + 2500;
    if (now < auto.endAt) return;
    auto.endAt = 0;
    saveReadPos();
    if (prefs.autoNext && reader.next) {
      auto.pendingEp = reader.next.id;
      toast("다음 화로 넘어가요");
      goEp("next");
    } else { toast("이 화 끝까지 왔어요"); stopAuto(); }
    return;
  }
  auto.endAt = 0;
  auto.y = Math.min(max, auto.y + speed * dt);
  window.scrollTo(0, auto.y);
}

function autoTogglePause() {
  auto.paused = !auto.paused; auto.y = window.scrollY; auto.last = 0;
  renderAutoBar();
}

// 한 문단 위(-1)·아래(+1)로: 그 문단 첫 줄을 읽는 줄에 맞춘다
function autoStep(dir) {
  const els = document.querySelectorAll("#art [data-i]");
  if (!els.length) return;
  const line = window.innerHeight * AUTO_LINE;
  let i = 0;
  while (i < els.length - 1 && els[i + 1].getBoundingClientRect().top <= line + 2) i++;
  const t = Math.max(0, Math.min(els.length - 1, i + dir));
  const y = Math.max(0, els[t].getBoundingClientRect().top + window.scrollY - line);
  auto.bi = t; auto.y = y; auto.last = 0;
  auto.holdUntil = performance.now() + 1200;
  window.scrollTo(0, y);
}

// 키보드: 스페이스 = 멈춤/이어서, ↑/↓ = 한 문단 위/아래 (자동 스크롤 중일 때만)
document.addEventListener("keydown", e => {
  if (!auto.on || e.ctrlKey || e.metaKey || e.altKey || $("#dlg").open) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (e.code === "Space" || e.key === " ") { e.preventDefault(); autoTogglePause(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); autoStep(-1); }
  else if (e.key === "ArrowDown") { e.preventDefault(); autoStep(1); }
});

// 손으로 건드리면 멈췄다가 1.5초 뒤 이어서
document.addEventListener("touchstart", () => { if (auto.on) auto.touching = true; }, { passive: true });
document.addEventListener("touchend", () => { if (auto.on) { auto.touching = false; auto.holdUntil = performance.now() + 1500; } }, { passive: true });
document.addEventListener("touchcancel", () => { auto.touching = false; }, { passive: true });
window.addEventListener("wheel", () => { if (auto.on) auto.holdUntil = performance.now() + 1500; }, { passive: true });
document.addEventListener("visibilitychange", () => { if (!document.hidden && auto.on) { autoWake(true); auto.last = 0; } });

/* ---------------- 글자 설정 ---------------- */

function openLookPanel() {
  const seg = (key, items) => `<div class="seg">${Object.entries(items).map(([k, v]) => `<button data-k="${key}" data-v="${k}" class="${String(prefs[key]) === k ? "on" : ""}">${v}</button>`).join("")}</div>`;
  const d = openDialog(`
    <div class="stack">
      <h3>글자 · 화면</h3>
      <div class="field"><label>글자 크기</label><div class="stepper"><button class="btn small" data-step="fontSize:-1">가−</button><b id="vFs">${prefs.fontSize}</b><button class="btn small" data-step="fontSize:1">가+</button></div></div>
      <div class="field"><label>줄 간격</label><div class="stepper"><button class="btn small" data-step="lineHeight:-0.1">좁게</button><b id="vLh">${prefs.lineHeight.toFixed(1)}</b><button class="btn small" data-step="lineHeight:0.1">넓게</button></div></div>
      <div class="field"><label>글꼴</label>${seg("font", Object.fromEntries(Object.entries(FONTS).map(([k, v]) => [k, v.label])))}</div>
      <div class="field"><label>배경</label>${seg("theme", THEMES)}</div>
      <div class="field"><label>대사 위에 이름</label>${seg("showNames", { true: "보이기", false: "숨기기" })}</div>
      <div class="row end"><button class="btn primary" data-close>닫기</button></div>
    </div>`);
  d.querySelectorAll("[data-step]").forEach(b => b.onclick = () => {
    const [k, v] = b.dataset.step.split(":");
    const lim = k === "fontSize" ? [13, 30] : [1.4, 2.6];
    prefs[k] = Math.round(Math.min(lim[1], Math.max(lim[0], prefs[k] + Number(v))) * 10) / 10;
    savePrefs(); applyLook();
    $("#vFs").textContent = prefs.fontSize;
    $("#vLh").textContent = prefs.lineHeight.toFixed(1);
  });
  d.querySelectorAll(".seg button").forEach(b => b.onclick = () => {
    const k = b.dataset.k;
    prefs[k] = k === "showNames" ? b.dataset.v === "true" : b.dataset.v;
    savePrefs(); applyLook();
    b.parentElement.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    $("#art")?.classList.toggle("nonames", !prefs.showNames);
  });
}

/* ---------------- 문단 눌렀을 때: 듣기 · 고치기 · 메모 ---------------- */

let picked = null;
// 본문을 누르면 위쪽 바와 함께 "몇 화 | 제목 · 작품 · 읽은 %"를 잠깐 보여 준다
let infoTimer;
function showEpInfo() {
  const ep = state.ep[reader.epId];
  if (!ep) return;
  $("#top").classList.remove("hide");
  const work = state.work[reader.workId];
  const max = document.documentElement.scrollHeight - window.innerHeight;
  const pct = max > 0 ? Math.round((window.scrollY / max) * 100) : 100;
  let pill = $("#epinfo");
  if (!pill) { pill = document.createElement("div"); pill.id = "epinfo"; document.body.appendChild(pill); }
  pill.innerHTML = `<b>${esc(ep.title)}</b><span>${esc(work?.title || "")}${work?.title ? " · " : ""}${pct}% 읽음</span>`;
  pill.classList.add("show");
  clearTimeout(infoTimer);
  showEpNav();
  infoTimer = setTimeout(() => { pill.classList.remove("show"); $("#epnav")?.classList.remove("show"); }, 3500);
}

function goEp(where) {
  if (where === "list") goUp(`/work/${reader.workId}`);
  else if (reader[where]) {
    // 다음 화로 넘기면 예전에 읽은 자리 말고 맨 위(0%)부터 — 퍼센트도 새로 쌓임
    if (where === "next") { LS.set(`nr.pos.${reader.next.id}`, { block: 0, pct: 0, at: Date.now() }); queueSync(); }
    go(`/ep/${reader.workId}/${reader[where].id}`, { replace: true });
  }
}

// 본문을 누르면 아래쪽에 "이전 화 · 목록 · 다음 화"가 잠깐 뜬다
function showEpNav() {
  let nav = $("#epnav");
  if (!nav) {
    nav = document.createElement("div");
    nav.id = "epnav";
    nav.onclick = e => {
      const b = e.target.closest("[data-go]");
      if (!b) return;
      e.stopPropagation();
      nav.classList.remove("show");
      goEp(b.dataset.go);
    };
    document.body.appendChild(nav);
  }
  nav.innerHTML = `
    <button data-go="prev" ${reader.prev ? "" : "disabled"}>‹ 이전 화</button>
    <button data-go="list">목록</button>
    <button data-go="next" ${reader.next ? "" : "disabled"}>다음 화 ›</button>`;
  nav.classList.toggle("above", !$("#player").hidden);
  nav.classList.toggle("above2", auto.on);
  nav.classList.add("show");
}

function onArticleTap(e) {
  if (coverOn() || performance.now() - coverAt < 600) return hideBubble(); // 두 번 눌러 가린/푼 직후의 클릭
  if (window.getSelection()?.toString()) return;
  showEpInfo();
  const el = e.target.closest("[data-i]");
  if (!el || el.tagName === "HR") return hideBubble();
  const i = Number(el.dataset.i);
  if (picked === i) return hideBubble();
  showBubble(el, i);
}

function showBubble(el, i) {
  hideBubble();
  picked = i;
  el.classList.add("picked");
  const ep = state.ep[reader.epId];
  const b = ep.blocks[i];
  const canEdit = b.kind !== "divider" && b.kind !== "image";
  const bub = $("#bubble");
  bub.innerHTML = `
    <button data-a="listen">▶ 여기서부터 듣기</button>
    <button data-a="mark">${markAt(i) ? "🔖 책갈피 빼기" : "🔖 책갈피"}</button>
    ${canEdit ? '<button data-a="edit">✏️ 고치기</button><button data-a="memo">💬 메모</button>' : ""}`;
  bub.hidden = false;
  const r = el.getBoundingClientRect();
  const top = r.top + window.scrollY - bub.offsetHeight - 8;
  bub.style.top = `${top < window.scrollY + 60 ? r.bottom + window.scrollY + 8 : top}px`;
  bub.style.left = `${Math.max(8, Math.min(window.innerWidth - bub.offsetWidth - 8, r.left + r.width / 2 - bub.offsetWidth / 2))}px`;
  bub.querySelectorAll("button").forEach(btn => btn.onclick = ev => {
    ev.stopPropagation();
    hideBubble();
    if (btn.dataset.a === "listen") startListening(reader.workId, reader.epId, i);
    if (btn.dataset.a === "edit") openEditDialog(i);
    if (btn.dataset.a === "memo") openMemoDialog(i);
    if (btn.dataset.a === "mark") toggleMark(i);
  });
}

function hideBubble() {
  $("#bubble").hidden = true;
  document.querySelectorAll(".picked").forEach(x => x.classList.remove("picked"));
  picked = null;
}

function openEditDialog(i) {
  const epId = reader.epId;
  const ep = state.ep[epId];
  const b = ep.blocks[i];
  const prefix = b.plain.slice(0, b.prefixLen || 0);
  const body = b.plain.slice(b.prefixLen || 0);
  const kindLabel = b.kind === "dialogue" ? `${b.speaker}의 대사` : b.kind === "scene" ? "장면 머리말" : "서술";
  const d = openDialog(`
    <div class="stack">
      <h3>오타 고치기</h3>
      <p class="muted">${esc(kindLabel)} · 저장하면 노션에 바로 반영돼요. 굵게·기울임은 고친 부분만 앞 글자 서식을 따라가요.</p>
      <textarea id="eText">${esc(body)}</textarea>
      <div class="row end"><button class="btn" data-close>취소</button><button class="btn primary" id="eSave">저장</button></div>
    </div>`);
  const ta = $("#eText", d);
  ta.focus();
  $("#eSave", d).onclick = async () => {
    const newPlain = prefix + ta.value.replace(/\r/g, "");
    if (newPlain === b.plain) return d.close();
    $("#eSave", d).disabled = true;
    try {
      const r = await api(`/api/blocks/${b.id}`, { method: "PATCH", body: { oldText: b.plain, newText: newPlain } });
      if (r.block) ep.blocks[i] = r.block; else ep.blocks.splice(i, 1);
      dataSet(`ep:${epId}`, ep);
      d.close();
      toast("노션에 고쳐 두었어요");
      if (reader.epId === epId) renderReader(state.work[reader.workId], ep, false, i);
    } catch (e) {
      $("#eSave", d).disabled = false;
      toast(e.message, 4000);
    }
  };
}

function openMemoDialog(i) {
  const epId = reader.epId;
  const b = state.ep[epId].blocks[i];
  const snippet = (b.plain || "").slice(0, 120);
  const d = openDialog(`
    <div class="stack">
      <h3>메모 남기기</h3>
      <p class="muted">이 회차 노션 페이지에 댓글로 남겨요. 나중에 노션에서 한꺼번에 고칠 때 좋아요.</p>
      <div class="quote">${esc(snippet)}${b.plain.length > 120 ? "…" : ""}</div>
      <textarea id="mText" placeholder="예: '갈색'을 '회갈색'으로" style="min-height:90px"></textarea>
      <div class="row end"><button class="btn" data-close>취소</button><button class="btn primary" id="mSave">남기기</button></div>
    </div>`);
  $("#mText", d).focus();
  $("#mSave", d).onclick = async () => {
    const memo = $("#mText", d).value.trim();
    if (!memo) return toast("메모를 적어 주세요.");
    $("#mSave", d).disabled = true;
    try {
      await api("/api/comments", { method: "POST", body: { pageId: epId, text: `✏️ 수정 메모\n「${snippet}」\n→ ${memo}` } });
      d.close();
      toast("노션에 메모를 남겼어요");
    } catch (e) {
      $("#mSave", d).disabled = false;
      toast(e.message, 4000);
    }
  };
}

/* =========================================================
   듣기
   - cloud: 문단별 mp3를 Worker에서 받아 한 파일로 이어 붙여 <audio>로 재생
            (화면을 꺼도 계속 재생, 잠금화면 조작 가능)
   - browser: 기기의 음성 합성(speechSynthesis). 무료지만 화면을 끄면 멈출 수 있음
========================================================= */

const player = {
  mode: null, workId: null, epId: null, segs: [], meta: null, url: null,
  index: 0, curBlock: -1, playing: false, token: 0, timer: null,
  sleepAt: 0, sleepEp: false, prefetched: {},
};
let userScrolledAt = 0;

function splitText(text, max) {
  if (text.length <= max) return [text];
  const sentences = text.match(/[^.!?…。]+[.!?…。]*["”’」』)]*\s*/g) || [text];
  const out = [];
  let cur = "";
  for (const s of sentences) {
    if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ""; }
    if (s.length > max) {
      for (let k = 0; k < s.length; k += max) out.push(s.slice(k, k + max).trim());
    } else cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

function voiceFor(b, vs) {
  if (!vs) return null;
  if (prefs.oneVoice) return vs.narrator; // 듣기 설정 "서술 목소리 하나로"
  if (b.kind === "dialogue") return vs.characters?.[b.speaker] || vs.dialogue || vs.narrator;
  return vs.narrator;
}

function browserVoiceSettings(workId) {
  return LS.get(`nr.bv.${workId}`, { narrator: "", dialogue: "", pitch: {} });
}

const AUTO_PITCH = [1.15, 0.85, 1.3, 0.75, 1.05, 0.95, 1.22, 0.8];
function pitchFor(b, bv, work) {
  if (b.kind !== "dialogue") return 1;
  if (bv.pitch?.[b.speaker] != null) return bv.pitch[b.speaker];
  const idx = (work?.characters || []).findIndex(c => c.name === b.speaker);
  return AUTO_PITCH[(idx >= 0 ? idx : b.speaker.length) % AUTO_PITCH.length];
}

function buildSegments(ep, mode, vs, bv, work) {
  const segs = [];
  let pause = 0;
  ep.blocks.forEach((b, bi) => {
    if (b.kind === "divider") { pause = Math.max(pause, 1.1); return; }
    if (b.kind === "scene") { pause = Math.max(pause, 0.8); return; }
    if (!b.speak) return;
    const parts = splitText(b.speak, mode === "cloud" ? 1500 : 220);
    parts.forEach((text, k) => {
      const prevKind = segs[segs.length - 1]?.kind;
      const gap = k > 0 ? 0.1 : Math.max(pause, prevKind && prevKind !== b.kind ? 0.45 : 0.35);
      const seg = { bi, text, kind: b.kind, speaker: b.speaker || "", gap };
      if (mode === "cloud") Object.assign(seg, voiceFor(b, vs) || {});
      else seg.pitch = prefs.oneVoice ? 1 : pitchFor(b, bv, work);
      segs.push(seg);
      pause = 0;
    });
  });
  if (segs[0]) segs[0].gap = 0.2;
  return segs;
}

// 작품 설정 + 공통 인물 목소리를 합친 것 (작품에서 정한 게 우선, 서술은 작품 것만)
function mergeVs(own, common) {
  const p = activePreset();
  if (!own && !common?.characters && !p) return null;
  return {
    narrator: p?.narrator || own?.narrator || null,
    dialogue: p ? (p.dialogue || null) : own?.dialogue || null,
    fallback: own?.fallback || null,
    characters: { ...(common?.characters || {}), ...(own?.characters || {}), ...(p?.characters || {}) },
  };
}

/* ---------- 목소리 프리셋 ----------
   여러 목소리 묶음을 저장해 두고 듣기 설정에서 바꿔 끼운다 (모든 작품에 적용, 기기끼리 공유).
   고른 프리셋: 서술·인물·그 밖의 대사를 프리셋 것으로. 프리셋에 없는 인물은 프리셋의 "그 밖의 대사" → 서술 목소리
-------------------------------------- */
let presets = LS.get("nr.presets", { list: [] });
const activePreset = () => (prefs.preset && presets.list.find(p => p.id === prefs.preset)) || null;

async function pullPresets() {
  if (!canSync()) return presets;
  try { presets = (await api("/api/presets")).presets || { list: [] }; LS.set("nr.presets", presets); } catch { /* 저장본 사용 */ }
  return presets;
}

async function pushPresets(next) {
  const r = cfg.apiBase === "mock" ? { presets: next } : await api("/api/presets", { method: "PUT", body: next });
  presets = r.presets; LS.set("nr.presets", presets);
}

async function getVoiceRaw(workId) {
  if (cfg.apiBase === "mock") return { own: LS.get(`nr.vs.${workId}`, null), common: LS.get("nr.vs._common", null) };
  try {
    const r = await api(`/api/settings/${workId}`);
    LS.set(`nr.vs.${workId}`, r.settings);
    LS.set("nr.vs._common", r.common || null);
    return { own: r.settings, common: r.common || null };
  } catch {
    return { own: LS.get(`nr.vs.${workId}`, null), common: LS.get("nr.vs._common", null) };
  }
}

async function getVoiceSettings(workId) {
  const { own, common } = await getVoiceRaw(workId);
  return mergeVs(own, common);
}

async function getEngines() {
  if (state.engines) return state.engines;
  try { state.engines = (await api("/api/ping")).engines; LS.set("nr.engines", state.engines); }
  catch { state.engines = LS.get("nr.engines", {}); }
  return state.engines;
}

async function decideMode(workId) {
  if (prefs.mode === "browser") return { mode: "browser" };
  const engines = await getEngines();
  const any = engines && Object.values(engines).some(Boolean);
  const vs = any ? await getVoiceSettings(workId) : null;
  if (vs?.narrator) return { mode: "cloud", vs };
  if (prefs.mode === "cloud") {
    toast(any ? "이 작품의 목소리를 먼저 정해 주세요. 지금은 브라우저 음성으로 읽어요." : "Worker에 TTS 키가 없어서 브라우저 음성으로 읽어요.", 4000);
  }
  return { mode: "browser" };
}

async function startListening(workId, epId, fromBlock = null, { autoplay = true, forceMode = null } = {}) {
  stopPlayback(false);
  const token = ++player.token;
  const work = await loadWork(workId).catch(() => null);
  const ep = await loadEpisode(epId);
  const decided = forceMode ? { mode: forceMode, vs: forceMode === "cloud" ? await getVoiceSettings(workId) : null } : await decideMode(workId);
  const bv = browserVoiceSettings(workId);
  touchWork(workId); queueSync();
  Object.assign(player, { mode: decided.mode, workId, epId, work, ep, index: 0, curBlock: -1, meta: null, sleepEp: player.sleepEp });
  player.segs = buildSegments(ep, decided.mode, decided.vs, bv, work);
  if (!player.segs.length) return toast("읽을 글이 없어요.");

  const saved = LS.get(`nr.pos.${epId}`, {});
  const startBlock = fromBlock ?? saved.listenBlock ?? saved.block ?? 0;
  let startIdx = player.segs.findIndex(s => s.bi >= startBlock);
  if (startIdx < 0) startIdx = 0;

  showPlayer();
  setMediaSession();

  if (decided.mode === "browser") {
    player.index = startIdx;
    setStatus("브라우저 음성");
    if (autoplay) browserPlay();
    else updatePlayButton();
    return;
  }

  if (player.segs.find(x => !x.engine || !x.voice)) {
    setStatus("멈춤");
    return cloudFailed(new Error("목소리가 정해지지 않은 부분이 있어요. 목소리 설정을 확인해 주세요."), workId, epId, startBlock);
  }
  player.vs = decided.vs;
  player.cloud = new Map();
  player.refused = 0;
  audio.playbackRate = prefs.speed;
  audio.preservesPitch = true;
  cloudPlay(startIdx, { autoplay });
}

/* ---------- 클라우드 음성: 한 문단씩 ----------
   듣기 시작한 문단부터 만들어서 바로 틀고, 그동안 다음 몇 문단만 미리 만든다.
   멈추면 더 만들지 않으니, 듣지 않은 부분에는 무료 한도를 쓰지 않는다.
   만든 문단은 Worker(R2)와 이 기기(nr-chunks)에 남아서 다시 들을 때는 한도를 쓰지 않는다.
------------------------------------------------- */
// 걸으면서 들을 때 휴대폰 데이터가 잠깐씩 끊겨도 버티게 넉넉히 (예전 3개는 대사 몇 줄이라 금방 바닥났음)
const CLOUD_AHEAD = 8;

// 잠깐 끊긴 연결(인터넷 없음, 서버 5xx, 요청 많음)인지. 이럴 땐 멈추지 않고 다시 시도한다
const transientErr = e => e.offline || (!e.code && (!e.status || e.status >= 500 || e.status === 408 || e.status === 429)) || e.code === "RATE";

// 다음 문단을 기다리는 동안 무음을 틀어 둔다. 소리가 끊기면 휴대폰이 화면 꺼진 앱을 재워서 다음 문단을 못 받아 오기 때문
let silentUrl = null;
function playSilence() {
  if (!silentUrl) silentUrl = URL.createObjectURL(assemble([], { tail: 2 }).blob);
  player.waiting = true;
  audio.loop = true;
  if (audio.src !== silentUrl) audio.src = silentUrl;
  audio.play().catch(() => {});
}

/* 엔진마다 말 빠르기가 달라서(Azure가 느림) 재생 속도에 엔진별 배수를 곱한다. 듣기 설정에서 바꿈 */
const engRate = e => Number(prefs.engRate?.[e]) || 1;
const cloudRate = () => prefs.speed * engRate(player.curEngine);

/* 목소리마다 소리 크기 맞추기
   엔진·목소리마다 녹음 크기가 달라서, 문단 음성을 받을 때 말소리 부분의 크기(dB)를 재고
   목소리별 평균을 기억해 두었다가 mp3 자체를 키우거나 줄여 TARGET에 맞춘다 (아이폰에서도 됨) */
const LOUD_TARGET = -18;   // 사람 귀 기준 말소리 크기 목표
const PEAK_MAX = -1;       // 키워도 가장 큰 소리가 이보다 커지지 않게 (찢어짐 방지)
// 사람 귀 기준(K-weighting, 방송 음량 LUFS와 같은 필터)으로 잰다.
// 그냥 에너지로 재면 낮은 소리가 많은 남자 목소리가 실제보다 크게 재져서 더 많이 줄어들었음
const loudDb = LS.get("nr.loud3", {});
try { localStorage.removeItem("nr.loud"); localStorage.removeItem("nr.loud2"); } catch { /* 예전 값 */ }
let loudCtx = null;

async function kWeighted(buf) {
  const ctx = new OfflineAudioContext(1, buf.length, buf.sampleRate);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const shelf = ctx.createBiquadFilter(); // 높은 소리(말소리 또렷한 부분) +4dB
  shelf.type = "highshelf"; shelf.frequency.value = 1500; shelf.gain.value = 4;
  const hp = ctx.createBiquadFilter(); // 아주 낮은 소리는 거의 안 들리니 뺀다
  hp.type = "highpass"; hp.frequency.value = 100; hp.Q.value = 0.5;
  src.connect(shelf).connect(hp).connect(ctx.destination);
  src.start();
  return (await ctx.startRendering()).getChannelData(0);
}

async function measureDb(bytes) {
  try {
    loudCtx = loudCtx || new OfflineAudioContext(1, 1, 24000);
    const buf = await loudCtx.decodeAudioData(bytes.slice().buffer);
    const raw = buf.getChannelData(0);
    let pk = 0;
    for (let j = 0; j < raw.length; j++) { const x = Math.abs(raw[j]); if (x > pk) pk = x; }
    const d = await kWeighted(buf);
    const win = Math.floor(buf.sampleRate * 0.05);
    let sum = 0, n = 0;
    for (let k = 0; k + win <= d.length; k += win) {
      let e = 0;
      for (let j = k; j < k + win; j++) e += d[j] * d[j];
      e /= win;
      if (e > 1e-5) { sum += e; n++; } // -50dB보다 작은 조용한 구간은 빼고
    }
    return n ? { db: 10 * Math.log10(sum / n), peak: pk > 0 ? 20 * Math.log10(pk) : -99 } : null;
  } catch { return null; }
}

// 목소리마다 말소리 크기를 맞춘 mp3를 돌려준다 (작은 목소리는 키우고 큰 목소리는 줄임).
// 크기는 목소리별 평균으로 정하고, 키울 때는 이 문단의 가장 큰 소리가 PEAK_MAX를 넘지 않게
async function levelBytes(engine, voice, bytes) {
  const id = `${engine}:${voice}`;
  const m = await measureDb(bytes);
  if (!m) return bytes;
  loudDb[id] = loudDb[id] == null ? m.db : loudDb[id] * 0.8 + m.db * 0.2; // 문단마다 크게 흔들리지 않게
  LS.set("nr.loud3", loudDb);
  let steps = Math.round((LOUD_TARGET - loudDb[id]) / 1.5);
  steps = Math.min(steps, Math.floor((PEAK_MAX - m.peak) / 1.5), 16);
  steps = Math.max(steps, -16);
  return steps ? mp3Gain(bytes.slice(), steps) : bytes;
}

function cloudGet(i) {
  const seg = player.segs[i];
  if (!seg) return null;
  let p = player.cloud.get(i);
  if (!p) {
    p = (async () => {
      let key, used = seg;
      try { key = await ttsOnce(seg.engine, seg.voice, seg.text); }
      catch (e) {
        if (e.code !== "REFUSED") throw e;
        const fb = player.vs?.fallback || player.vs?.narrator;
        if (!fb || (fb.engine === seg.engine && fb.voice === seg.voice)) throw e;
        key = await ttsOnce(fb.engine, fb.voice, seg.text);
        used = fb;
        player.refused++;
      }
      const bytes = await chunkBytes(key);
      const lv = await levelBytes(used.engine, used.voice, bytes);
      const blob = assemble([{ bytes: lv, gap: i === 0 ? 0 : seg.gap }], { tail: 0 }).blob;
      return { blob, url: canStream() ? null : URL.createObjectURL(blob), vol: 1, engine: used.engine };
    })();
    p.catch(() => player.cloud.delete(i)); // 실패하면 다음에 다시 시도
    player.cloud.set(i, p);
  }
  return p;
}

/* ---------- 이어 재생(MediaSource) ----------
   문단마다 audio.src를 갈아 끼우면 갤럭시에서 화면을 끄고 들을 때 문단 첫 글자가 잘리거나
   다음 문단에서 그냥 멈췄다. 문단 소리를 한 줄기(MediaSource)에 이어 붙여서 재생기는 한 번 틀면 계속 흐르게 한다.
   다음 문단이 아직 없으면 무음을 조금씩 붙여서 소리가 끊기지 않게(휴대폰이 앱을 재우지 않게) 한다.
   MediaSource로 mp3를 못 트는 브라우저(예전 아이폰 등)는 아래 예전 방식 */
const canStream = () => typeof MediaSource !== "undefined" && MediaSource.isTypeSupported?.("audio/mpeg") && !prefs.noStream;
const XING = 192; // assemble이 맨 앞에 붙이는 Xing 프레임 크기. 이어 붙일 땐 뺀다
let silenceBytes = null;
async function silenceChunk() {
  if (!silenceBytes) silenceBytes = new Uint8Array(await assemble([], { tail: 1 }).blob.arrayBuffer()).subarray(XING);
  return silenceBytes;
}
const sbIdle = sb => sb.updating ? new Promise(r => sb.addEventListener("updateend", r, { once: true })) : Promise.resolve();
const bufEnd = sb => { try { return sb.buffered.length ? sb.buffered.end(sb.buffered.length - 1) : 0; } catch { return 0; } };
const inBuf = t => { const b = audio.buffered; for (let k = 0; k < b.length; k++) if (t >= b.start(k) && t < b.end(k)) return true; return false; };
// 재생이 조금 진행되거나 잠깐 지날 때까지 (화면이 꺼져 있어도 소리가 나는 동안은 timeupdate가 온다)
const tick = ms => new Promise(r => { const f = () => { audio.removeEventListener("timeupdate", f); r(); }; audio.addEventListener("timeupdate", f); setTimeout(f, ms); });

async function sbAppend(st, bytes) {
  const sb = st.sb;
  await sbIdle(sb);
  // 오래 지난 소리는 비워서 버퍼가 넘치지 않게
  const t = audio.currentTime;
  if (t > 120 && sb.buffered.length && sb.buffered.start(0) < t - 60) { sb.remove(0, t - 60); await sbIdle(sb); }
  try { sb.appendBuffer(bytes); }
  catch (e) {
    if (e.name !== "QuotaExceededError") throw e;
    sb.remove(0, Math.max(0.1, t - 10)); await sbIdle(sb);
    sb.appendBuffer(bytes);
  }
  await sbIdle(sb);
}

async function streamPlay(i, { autoplay = true } = {}) {
  const token = player.token;
  if (player.stream?.url) URL.revokeObjectURL(player.stream.url);
  const ms = new MediaSource();
  const st = { ms, sb: null, url: URL.createObjectURL(ms), times: new Map(), next: i };
  player.stream = st;
  player.waiting = false;
  audio.loop = false;
  audio.src = st.url;
  player.index = i;
  onSegment(i);
  if (!player.cloud.has(i)) setStatus("음성 만드는 중…");
  const alive = () => player.stream === st && token === player.token;
  await new Promise(r => ms.addEventListener("sourceopen", r, { once: true }));
  if (!alive()) return;
  st.sb = ms.addSourceBuffer("audio/mpeg");
  st.sb.mode = "sequence";
  let started = false;
  const ahead = () => bufEnd(st.sb) - audio.currentTime;
  try {
    while (alive() && st.next < player.segs.length) {
      // 듣고 있는 곳보다 너무 앞서 만들지는 않는다 (무료 한도)
      if (started && st.next > player.index + CLOUD_AHEAD) { await tick(2000); continue; }
      const k = st.next;
      let got = null;
      for (let attempt = 0; !got && alive(); ) {
        const p = cloudGet(k);
        let res = null;
        while (alive() && !res) {
          res = await Promise.race([p.then(v => ({ v }), e => ({ e })), sleep(400).then(() => null)]);
          // 받는 동안 남은 소리가 2초 아래면 무음을 덧붙여 계속 흐르게
          if (!res && started && !audio.paused && ahead() < 2) {
            await sbAppend(st, await silenceChunk());
          }
        }
        if (!res || !alive()) return;
        if (res.v) { got = res.v; break; }
        if (!transientErr(res.e)) throw res.e;
        if (started && !audio.paused) setStatus("연결이 끊겨서 기다리는 중…");
        else setStatus("연결 기다리는 중…");
        // 잠깐 쉬었다 다시. 쉬는 동안에도 무음은 이어 붙인다
        const until = Date.now() + Math.min(8000, 2000 * ++attempt);
        while (alive() && Date.now() < until) {
          if (started && !audio.paused && ahead() < 2) await sbAppend(st, await silenceChunk());
          await sleep(400);
        }
      }
      if (!alive()) return;
      const bytes = new Uint8Array(await got.blob.arrayBuffer()).subarray(XING);
      if (!alive()) return;
      const start = bufEnd(st.sb);
      await sbAppend(st, bytes);
      if (!alive()) return;
      st.times.set(k, { start, end: bufEnd(st.sb), engine: got.engine });
      player.waiting = false;
      st.next++;
      if (!started) {
        started = true;
        player.curEngine = got.engine;
        audio.playbackRate = cloudRate();
        if (autoplay) await audio.play().catch(() => {});
        updatePlayButton();
        setStatus(player.refused ? `거절된 대사 ${player.refused}줄은 대신 읽어요` : "");
      }
      if (st.next >= player.segs.length - 1) prefetchNextStart();
    }
    if (alive()) { await sbIdle(st.sb); if (ms.readyState === "open") ms.endOfStream(); }
  } catch (e) {
    if (!alive()) return;
    if (!started) { setStatus("멈춤"); updatePlayButton(); }
    return cloudFailed(e, player.workId, player.epId, player.segs[st.next]?.bi ?? 0);
  }
}

// 이어 재생 중 시간 → 지금 읽는 문단
function streamSync() {
  const st = player.stream;
  if (!st) return false;
  const t = audio.currentTime;
  for (const [k, v] of st.times) {
    if (t >= v.start && t < v.end) {
      if (k !== player.index || player.curBlock !== player.segs[k].bi) onSegment(k);
      if (v.engine !== player.curEngine) { player.curEngine = v.engine; audio.playbackRate = cloudRate(); }
      $("#plBar").style.width = `${((k + (t - v.start) / Math.max(0.1, v.end - v.start)) / player.segs.length) * 100}%`;
      player.waiting = false;
      return true;
    }
  }
  // 이어 붙인 문단들 뒤 무음 구간 = 다음 문단 기다리는 중
  player.waiting = [...st.times.values()].every(v => t >= v.end);
  return true;
}

async function cloudPlay(i, { autoplay = true, offset = 0 } = {}) {
  if (i >= player.segs.length) return onEpisodeEnd();
  if (canStream()) {
    // 이미 이어 붙인 문단이면 그 자리로 옮기기만
    const v = player.stream?.times.get(i);
    if (v && inBuf(v.start + 0.05)) {
      audio.currentTime = v.start + 0.01;
      onSegment(i);
      if (autoplay) audio.play().catch(() => {});
      return;
    }
    return streamPlay(i, { autoplay });
  }
  player.stream = null;
  return legacyPlay(i, { autoplay, offset });
}

async function legacyPlay(i, { autoplay = true, offset = 0 } = {}) {
  const token = player.token;
  if (i >= player.segs.length) return onEpisodeEnd();
  player.index = i;
  onSegment(i);
  const ready = player.cloud.has(i);
  if (!ready) setStatus("음성 만드는 중…");
  const wasPlaying = autoplay && (!audio.paused || audio.ended || player.waiting); // 앞 문단이 막 끝난 때도 듣는 중
  try {
    let got;
    for (let attempt = 0; ; attempt++) {
      if (!ready || attempt) { if (wasPlaying) playSilence(); }
      try { got = await cloudGet(i); break; }
      catch (e) {
        if (token !== player.token || player.index !== i) return;
        if (!transientErr(e)) throw e;
        setStatus("연결이 끊겨서 기다리는 중…");
        await sleep(Math.min(8000, 2000 * (attempt + 1)));
        if (token !== player.token || player.index !== i) return;
      }
    }
    const { url, vol, engine } = got;
    if (token !== player.token || player.index !== i) return;
    const userPaused = player.waiting && audio.paused; // 기다리는 동안 멈춤을 눌렀으면 이어서 틀지 않음
    if (userPaused) autoplay = false;
    player.waiting = false;
    audio.loop = false;
    audio.src = url;
    audio.volume = vol;
    player.curEngine = engine;
    audio.playbackRate = cloudRate();
    if (offset) { await new Promise(r => { audio.onloadedmetadata = r; setTimeout(r, 1000); }); audio.currentTime = offset; }
    if (autoplay) await audio.play().catch(() => {});
    updatePlayButton();
    setStatus(player.refused ? `거절된 대사 ${player.refused}줄은 대신 읽어요` : "");
  } catch (e) {
    if (token !== player.token) return;
    setStatus("멈춤");
    updatePlayButton();
    return cloudFailed(e, player.workId, player.epId, player.segs[i]?.bi ?? 0);
  }
  // 다음 몇 문단만 미리 (순서대로)
  (async () => {
    for (let k = i + 1; k <= i + CLOUD_AHEAD && k < player.segs.length; k++) {
      if (token !== player.token) return;
      try { await cloudGet(k); }
      catch (e) {
        if (!transientErr(e)) return;
        await sleep(4000); k--; // 잠깐 끊긴 거면 같은 문단을 다시
      }
    }
  })();
  // 이 화 거의 끝이면 다음 화 첫 문단만 미리
  if (i >= player.segs.length - 2) prefetchNextStart();
}

async function prefetchNextStart() {
  const next = prefs.autoNext ? nextEpisodeOf(player.workId, player.epId) : null;
  if (!next || player.prefetched[next.id]) return;
  player.prefetched[next.id] = true;
  try {
    const ep = await loadEpisode(next.id);
    const segs = buildSegments(ep, "cloud", player.vs, null, player.work);
    for (const x of segs.slice(0, 2)) if (x.engine && x.voice) await chunkBytes(await ttsOnce(x.engine, x.voice, x.text));
  } catch { /* 다음 화는 들을 때 다시 시도 */ }
}

function cloudFailed(e, workId, epId, fromBlock) {
  const quota = e.code === "QUOTA";
  openDialog(`
    <div class="stack">
      <h3>${quota ? "이번 달 무료 한도" : "음성을 만들지 못했어요"}</h3>
      <p>${esc(e.message)}</p>
      ${quota ? '<p class="muted">이미 만든 부분은 저장돼 있어서, 다음 달에 이어서 만들면 돼요. 그동안은 브라우저 음성으로 들을 수 있어요(화면을 끄면 멈출 수 있어요).</p>' : ""}
      <div class="row end"><button class="btn" data-close>닫기</button><button class="btn primary" id="fbBrowser">브라우저 음성으로 듣기</button></div>
    </div>`, d => {
    $("#fbBrowser", d).onclick = () => { d.close(); startListening(workId, epId, fromBlock, { forceMode: "browser" }); };
  });
}

/* ---------- 클라우드 음성 만들기 ---------- */



async function ttsOnce(engine, voice, text) {
  for (let attempt = 0; ; attempt++) {
    try {
      return (await api("/api/tts", { method: "POST", body: { engine, voice, text } })).key;
    } catch (e) {
      if (e.code === "RATE" && attempt < 4) { await sleep(1500 * (attempt + 1)); continue; }
      throw e;
    }
  }
}

async function chunkBytes(key) {
  const c = await caches.open("nr-chunks");
  const url = `/__chunk/${key}`;
  let r = await c.match(url);
  if (!r) {
    const res = await api(`/api/chunk/${key}`, { raw: true });
    await c.put(url, res.clone());
    r = res;
  }
  return new Uint8Array(await r.arrayBuffer());
}

/* ---------- 브라우저 음성 ---------- */

let sysVoices = [];
function loadSysVoices() {
  if (!("speechSynthesis" in window)) return [];
  sysVoices = speechSynthesis.getVoices().filter(v => /^ko/i.test(v.lang));
  return sysVoices;
}
if ("speechSynthesis" in window) {
  loadSysVoices();
  speechSynthesis.onvoiceschanged = loadSysVoices;
}

function pickSysVoice(seg, bv) {
  const uri = seg.kind === "dialogue" ? (bv.dialogue || bv.narrator) : bv.narrator;
  return sysVoices.find(v => v.voiceURI === uri) || sysVoices[0] || null;
}

function browserPlay() {
  if (!("speechSynthesis" in window)) return toast("이 브라우저는 음성 읽기를 지원하지 않아요.");
  speechSynthesis.cancel();
  player.playing = true;
  updatePlayButton();
  const tok = ++player.token;
  const bv = browserVoiceSettings(player.workId);
  const step = () => {
    if (tok !== player.token || !player.playing) return;
    if (checkSleep()) return;
    const s = player.segs[player.index];
    if (!s) return onEpisodeEnd();
    onSegment(player.index);
    player.timer = setTimeout(() => {
      if (tok !== player.token) return;
      const u = new SpeechSynthesisUtterance(s.text);
      u.lang = "ko-KR";
      const v = pickSysVoice(s, bv);
      if (v) u.voice = v;
      u.rate = prefs.speed;
      u.pitch = s.pitch || 1;
      const next = () => { if (tok !== player.token) return; player.index++; step(); };
      u.onend = next;
      u.onerror = ev => { if (ev.error === "interrupted" || ev.error === "canceled") return; next(); };
      speechSynthesis.speak(u);
    }, (s.gap * 1000) / prefs.speed);
  };
  step();
}

function browserPause() {
  player.playing = false;
  player.token++;
  clearTimeout(player.timer);
  speechSynthesis.cancel();
  updatePlayButton();
}

/* ---------- 재생 공통 ---------- */

function showPlayer() {
  $("#player").hidden = false;
  $("#plTitle").textContent = player.ep?.title || "";
  updatePlayButton();
}

function setStatus(s) {
  const extra = player.sleepAt ? ` · ⏾ ${Math.max(0, Math.ceil((player.sleepAt - Date.now()) / 60000))}분` : player.sleepEp ? " · ⏾ 이 화까지" : "";
  $("#plStatus").textContent = (s || (player.mode === "browser" ? "브라우저 음성" : "")) + extra;
}

function isPlaying() {
  return player.mode === "cloud" ? !audio.paused : player.playing;
}

function updatePlayButton() {
  $("#plPlay").textContent = isPlaying() ? "❚❚" : "▶"; $("#plPlay").classList.toggle("playing", isPlaying());
  $("#plSpeed").textContent = `${Number.isInteger(prefs.speed) ? prefs.speed.toFixed(1) : prefs.speed}×`;
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = isPlaying() ? "playing" : "paused";
}

function togglePlay() {
  if (!player.epId) {
    if (reader.epId) startListening(reader.workId, reader.epId, firstVisibleBlock());
    return;
  }
  if (player.mode === "cloud") {
    if (!audio.src) return;
    if (audio.paused) audio.play(); else audio.pause();
  } else {
    if (player.playing) browserPause(); else browserPlay();
  }
}

function stopPlayback(hide = true) {
  player.token++;
  clearTimeout(player.timer);
  if ("speechSynthesis" in window) speechSynthesis.cancel();
  player.playing = false;
  player.waiting = false;
  audio.loop = false;
  audio.pause();
  if (player.stream) { URL.revokeObjectURL(player.stream.url); player.stream = null; }
  if (hide) {
    $("#player").hidden = true;
    markSpeaking(-1);
    player.epId = null;
  }
}

function seekBy(sec) {
  if (player.mode === "cloud") {
    const cur = player.stream?.times.get(player.index);
    if (cur) { if (sec < 0 && audio.currentTime - cur.start > 3) { audio.currentTime = cur.start + 0.01; return; } }
    else if (sec < 0 && audio.currentTime > 3) { audio.currentTime = 0; return; }
    cloudPlay(Math.max(0, Math.min(player.segs.length - 1, player.index + (sec > 0 ? 1 : -1))), { autoplay: !audio.paused });
  } else {
    player.index = Math.max(0, Math.min(player.segs.length - 1, player.index + (sec > 0 ? 1 : -1)));
    if (player.playing) browserPlay(); else onSegment(player.index);
  }
}

function onSegment(idx) {
  const s = player.segs[idx];
  if (!s) return;
  player.index = idx;
  if (s.bi !== player.curBlock) markSpeaking(s.bi, true);
  const pos = LS.get(`nr.pos.${player.epId}`, {});
  pos.listenBlock = s.bi;
  LS.set(`nr.pos.${player.epId}`, pos);
  if (player.mode === "browser") $("#plBar").style.width = `${(idx / player.segs.length) * 100}%`;
}

function markSpeaking(bi, follow = true) {
  player.curBlock = bi;
  document.querySelectorAll(".speaking").forEach(x => x.classList.remove("speaking"));
  if (reader.epId !== player.epId || bi < 0) return;
  const el = blockEl(bi);
  if (!el) return;
  el.classList.add("speaking");
  if (follow && prefs.follow && Date.now() - userScrolledAt > 4000) {
    const r = el.getBoundingClientRect();
    if (r.top < 70 || r.bottom > window.innerHeight - 120) {
      scrollToBlock(bi);
      setTimeout(() => { userScrolledAt = 0; }, 800);
    }
  }
}

audio.addEventListener("timeupdate", () => {
  if (player.mode !== "cloud" || !player.segs.length) return;
  if (player.stream) {
    streamSync();
    if (!$("#plStatus").dataset.lock && !audio.paused && !player.waiting) setStatus(`${player.index + 1} / ${player.segs.length} 문단`);
    else if (player.waiting && !audio.paused) setStatus("연결이 끊겨서 기다리는 중…");
    checkSleep();
    return;
  }
  if (player.waiting) return;
  const d = audio.duration || 1;
  const frac = (player.index + Math.min(1, audio.currentTime / d)) / player.segs.length;
  $("#plBar").style.width = `${frac * 100}%`;
  if (!$("#plStatus").dataset.lock && !audio.paused) setStatus(`${player.index + 1} / ${player.segs.length} 문단`);
  checkSleep();
});
audio.addEventListener("play", updatePlayButton);
audio.addEventListener("pause", updatePlayButton);
audio.addEventListener("ended", () => {
  if (player.mode !== "cloud") return;
  if (checkSleep()) return;
  if (player.stream) return onEpisodeEnd(); // 이어 재생은 회차 끝에서만 끝난다
  cloudPlay(player.index + 1);
});

function nextEpisodeOf(workId, epId) {
  const work = state.work[workId];
  if (!work) return null;
  const eps = work.episodes;
  const i = eps.findIndex(e => e.id === epId);
  return i >= 0 ? eps[i + 1] || null : null;
}

function onEpisodeEnd() {
  const { workId, epId } = player;
  markRead(epId);
  queueSync();
  const pos = LS.get(`nr.pos.${epId}`, {});
  delete pos.listenBlock; delete pos.listenTime;
  player.cloud?.forEach(p => p.then(x => x.url && URL.revokeObjectURL(x.url)).catch(() => {}));
  LS.set(`nr.pos.${epId}`, pos);
  player.playing = false;
  updatePlayButton();
  if (player.sleepEp) { player.sleepEp = false; setStatus("⏾ 이 화까지 듣고 멈췄어요"); return; }
  const next = prefs.autoNext ? nextEpisodeOf(workId, epId) : null;
  if (!next) { setStatus("끝까지 들었어요"); return; }
  if (reader.epId === epId) go(`/ep/${workId}/${next.id}`, { replace: true });
  startListening(workId, next.id, 0);
}


function checkSleep() {
  if (player.sleepAt && Date.now() >= player.sleepAt) {
    player.sleepAt = 0;
    if (player.mode === "cloud") audio.pause(); else browserPause();
    setStatus("⏾ 타이머로 멈췄어요");
    return true;
  }
  return false;
}

function setMediaSession() {
  if (!("mediaSession" in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: player.ep?.title || "",
    artist: player.work?.title || "소설 서재",
    album: "소설 서재",
    artwork: [{ src: new URL("icon-512-duck.png", location.href).href, sizes: "512x512", type: "image/png" }],
  });
  const ms = navigator.mediaSession;
  const set = (a, fn) => { try { ms.setActionHandler(a, fn); } catch { /* 지원 안 함 */ } };
  set("play", () => togglePlay());
  set("pause", () => togglePlay());
  set("seekbackward", () => seekBy(-15));
  set("seekforward", () => seekBy(15));
  set("seekto", d => { if (player.mode === "cloud" && d.seekTime != null) audio.currentTime = d.seekTime; });
  set("nexttrack", () => { const n = nextEpisodeOf(player.workId, player.epId); if (n) startListening(player.workId, n.id, 0); });
  set("previoustrack", () => {
    const s = player.segs[player.index];
    const prev = player.segs.findLastIndex((x, i) => i < player.index && x.bi !== s?.bi);
    if (player.mode === "cloud") cloudPlay(Math.max(0, prev));
    else { player.index = Math.max(0, prev); if (player.playing) browserPlay(); }
  });
}

$("#plPlay").onclick = togglePlay;
$("#plBack").onclick = () => seekBy(-15);
$("#plFwd").onclick = () => seekBy(15);
$("#plSpeed").onclick = () => {
  const steps = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
  prefs.speed = steps[(steps.indexOf(prefs.speed) + 1) % steps.length] || 1;
  savePrefs();
  audio.playbackRate = cloudRate();
  if (player.mode === "browser" && player.playing) browserPlay();
  updatePlayButton();
};
$(".pl-bar").onclick = e => {
  if (player.mode !== "cloud" || !player.segs.length) return;
  const r = e.currentTarget.getBoundingClientRect();
  cloudPlay(Math.min(player.segs.length - 1, Math.floor(((e.clientX - r.left) / r.width) * player.segs.length)), { autoplay: !audio.paused });
};
$(".pl-info").onclick = e => {
  if (e.target.closest(".pl-bar")) return;
  if (player.epId && reader.epId !== player.epId) go(`/ep/${player.workId}/${player.epId}`, { replace: onEpRoute() });
  else if (player.curBlock >= 0) { userScrolledAt = 0; scrollToBlock(player.curBlock); }
};
$("#plMore").onclick = () => {
  const seg = (name, items, cur) => `<div class="seg">${items.map(([v, l]) => `<button data-n="${name}" data-v="${v}" class="${String(cur) === String(v) ? "on" : ""}">${l}</button>`).join("")}</div>`;
  const sleepCur = player.sleepEp ? "ep" : player.sleepAt ? "on" : "0";
  const d = openDialog(`
    <div class="stack">
      <h3>듣기 설정</h3>
      <div class="field"><label>수면 타이머</label>${seg("sleep", [["0", "끄기"], ["15", "15분"], ["30", "30분"], ["60", "1시간"], ["ep", "이 화까지"]], sleepCur === "on" ? "" : sleepCur)}</div>
      <div class="field"><label>목소리</label>${seg("mode", [["auto", "자동"], ["cloud", "클라우드"], ["browser", "브라우저"]], prefs.mode)}<p class="muted" style="margin:6px 0 0">자동: 목소리를 정해 둔 작품은 클라우드 음성, 아니면 브라우저 음성</p></div>
      <div class="field"><label>목소리 프리셋</label>${seg("preset", [["", "작품 설정"], ...presets.list.map(p => [p.id, esc(p.name)])], prefs.preset)}<p class="muted" style="margin:6px 0 0">🎙 목소리 화면에서 지금 설정을 프리셋으로 저장할 수 있어요</p></div>
      <div class="field"><label>인물 목소리</label>${seg("oneVoice", [["false", "인물마다 다르게"], ["true", "서술 목소리 하나로"]], prefs.oneVoice)}<p class="muted" style="margin:6px 0 0">하나로: 대사도 전부 서술 목소리(예: Google)로 읽어요. 한도가 넉넉한 엔진만 써요</p></div>
      <div class="field"><label>엔진별 빠르기</label>
        ${[["azure", "Azure"], ["elevenlabs", "ElevenLabs"], ["google", "Google"]].map(([e, l]) => `<div class="rate-row"><span>${l}</span>${seg("rate:" + e, [["0.9", "0.9"], ["1", "1"], ["1.1", "1.1"], ["1.15", "1.15"], ["1.2", "1.2"], ["1.3", "1.3"]], engRate(e))}</div>`).join("")}
        <p class="muted" style="margin:6px 0 0">엔진마다 말 빠르기가 달라서 따로 맞춰요. 위 재생 속도에 곱해져요</p></div>
      <div class="field"><label>다 들으면 다음 화</label>${seg("autoNext", [["true", "이어서 듣기"], ["false", "멈추기"]], prefs.autoNext)}</div>
      <div class="field"><label>읽는 곳 따라가기</label>${seg("follow", [["true", "켜기"], ["false", "끄기"]], prefs.follow)}</div>
      <div class="row end"><button class="btn" id="plStop">듣기 끝내기</button><button class="btn primary" data-close>닫기</button></div>
    </div>`);
  d.querySelectorAll(".seg button").forEach(b => b.onclick = () => {
    const { n, v } = b.dataset;
    b.parentElement.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    if (n === "sleep") {
      player.sleepEp = v === "ep";
      player.sleepAt = v !== "ep" && v !== "0" ? Date.now() + Number(v) * 60000 : 0;
      setStatus("");
      toast(v === "0" ? "타이머를 껐어요" : v === "ep" ? "이 화까지 듣고 멈춰요" : `${v}분 뒤에 멈춰요`);
    } else if (n === "mode" || n === "oneVoice" || n === "preset") {
      if (n === "mode") prefs.mode = v; else if (n === "preset") prefs.preset = v; else prefs.oneVoice = v === "true";
      savePrefs();
      if (player.epId) startListening(player.workId, player.epId, player.curBlock >= 0 ? player.curBlock : null, { autoplay: isPlaying() });
    } else if (n.startsWith("rate:")) {
      prefs.engRate = { ...(prefs.engRate || {}), [n.slice(5)]: Number(v) };
      savePrefs();
      if (player.mode === "cloud") audio.playbackRate = cloudRate();
    } else {
      prefs[n] = v === "true"; savePrefs();
    }
  });
  $("#plStop", d).onclick = () => { d.close(); stopPlayback(true); };
};
setInterval(() => { if (player.sleepAt && isPlaying()) { checkSleep(); if (player.mode === "browser") setStatus(""); } }, 15000);

/* ---------------- 목소리 설정 ---------------- */

async function voiceList(engine) {
  if (state.voiceLists[engine]) return state.voiceLists[engine];
  const r = await api(`/api/voices?engine=${engine}`);
  state.voiceLists[engine] = r.voices;
  return r.voices;
}

// 회차 DB에 "등장인물" 칸이 없는 작품: 회차 본문의 대사에서 말한 사람을 모아 인물 목록으로 쓴다
// (회차는 한 번 받으면 기기에 남아 있어서 두 번째부터는 빠름)
const MINOR_LINES = 8; // 모든 회차를 합쳐 대사가 이보다 적으면 조연
async function speakersFromEpisodes(work, vs) {
  view.innerHTML = '<div class="empty loading">회차에서 인물을 찾는 중…</div>';
  const count = {};
  const eps = (work.episodes || []).filter(e => e.status !== "기획");
  for (let i = 0; i < eps.length; i += 4) {
    await Promise.all(eps.slice(i, i + 4).map(e => loadEpisode(e.id).then(ep => ep.lastEdited && e.lastEdited && ep.lastEdited !== e.lastEdited ? loadEpisode(e.id, { fresh: true }) : ep).then(ep => { // 노션에서 고친 회차는 새로 받음
      for (const b of ep.blocks || []) if (b.kind === "dialogue" && b.speaker) count[b.speaker] = (count[b.speaker] || 0) + 1;
    }).catch(() => {})));
  }
  // 대사가 적은 인물(조연)은 접어 둔다. 목소리를 정해 둔 인물은 늘 보이게
  const set = vs.characters || {};
  for (const name of Object.keys(set)) count[name] = count[name] || 0;
  work.characters = Object.entries(count).sort((a, b) => b[1] - a[1])
    .map(([name, n]) => ({ name, color: "default", minor: n < MINOR_LINES && !set[name] }));
}

async function viewVoices(workId) {
  setHeader("목소리", { back: `/work/${workId}` });
  view.innerHTML = '<div class="empty loading">불러오는 중…</div>';
  const work = await loadWork(workId);
  $("#title").textContent = `${work.title} · 목소리`;
  const engines = await getEngines();
  const available = Object.entries(engines || {}).filter(([, on]) => on).map(([k]) => k);
  const [raw] = await Promise.all([getVoiceRaw(workId), pullPresets()]);
  const vs = raw.own || { narrator: null, dialogue: null, fallback: null, characters: {} };
  const common = raw.common?.characters || {};
  const bv = browserVoiceSettings(workId);
  if (!work.characters?.length) await speakersFromEpisodes(work, vs);

  const rows = [
    { key: "narrator", name: "서술 (내레이션)", hint: "회색 글씨 부분", required: true },
    ...work.characters.filter(c => !c.minor).map(c => ({ key: `c:${c.name}`, name: c.name, color: NOTION_COLORS[c.color] })),
    ...(work.characters.some(c => c.minor) ? [{ toggle: work.characters.filter(c => c.minor).length }] : []),
    ...work.characters.filter(c => c.minor).map(c => ({ key: `c:${c.name}`, name: c.name, color: NOTION_COLORS[c.color], minor: true })),
    { key: "dialogue", name: "그 밖의 인물 대사", hint: "비워 두면 서술 목소리" },
    { key: "fallback", name: "대사가 거절됐을 때", hint: "ElevenLabs가 거절한 줄만 이 목소리로 (비워 두면 서술 목소리)" },
  ];
  let loaded = null; // 화면에 불러온 프리셋
  const getV = key => {
    const src = loaded ? { narrator: loaded.narrator, dialogue: loaded.dialogue, fallback: vs.fallback, characters: loaded.characters } : vs;
    return key.startsWith("c:") ? src.characters?.[key.slice(2)] : src[key];
  };

  const usageHtml = await usageBlock().catch(() => "");
  const cloudHtml = available.length ? `
    <h2 class="sec">클라우드 음성 · 화면을 꺼도 들려요</h2>
    <div class="card">${usageHtml}
      <p class="muted">인물마다 엔진과 목소리를 골라요. 대사만 ElevenLabs로 읽고 서술은 Google로 읽는 식으로 섞어 쓸 수 있어요. ▶ 미리 듣기도 무료 한도에서 조금 빠져요.</p>
      ${rows.map(r => r.toggle ? `<button class="btn small minor-toggle" id="vsMinor">조연 ${r.toggle}명 더 보기 <span class="muted">(비워 두면 "그 밖의 인물 대사" 목소리)</span></button>` : `
        <div class="voice-row${r.minor ? " minor" : ""}" data-key="${esc(r.key)}">
          <div class="who-name">${r.color ? `<span class="dot" style="background:${r.color}"></span>` : ""}${esc(r.name)} ${r.hint ? `<span class="muted">${esc(r.hint)}</span>` : ""}</div>
          <div class="sel">
            <select class="eng"><option value="">${r.required ? "엔진 선택" : r.key.startsWith("c:") ? (common[r.key.slice(2)] ? `공통: ${esc(common[r.key.slice(2)].label || common[r.key.slice(2)].voice)}` : "그 밖의 인물과 같게") : "서술과 같게"}</option>${available.map(e => `<option value="${e}" ${getV(r.key)?.engine === e ? "selected" : ""}>${ENGINE_LABEL[e]}</option>`).join("")}</select>
            <select class="voi"><option value="">—</option></select>
            <button class="btn small try" title="미리 듣기">▶</button>
          </div>
        </div>`).join("")}
      <p class="muted" style="margin:14px 0 0">인물 칸을 비워 두면 "공통" 목소리로 읽어요. 공통 목소리는 이름이 같은 인물이면 모든 작품에 쓰여요.</p>
      <div class="row end" style="margin-top:10px"><button class="btn" id="vsCommon">인물 목소리를 공통으로</button><button class="btn primary" id="vsSave">저장</button></div>
    </div>
    <h2 class="sec">목소리 프리셋 · 모든 작품</h2>
    <div class="card">
      <p class="muted" style="margin-top:0">위에서 고른 목소리(비워 둔 인물은 공통 목소리)를 이름 붙여 저장해 두고, 듣기 설정(⋯)에서 바꿔 끼워요.</p>
      <div class="preset-list">${presets.list.map(p => `<div class="preset-row${prefs.preset === p.id ? " on" : ""}" data-id="${esc(p.id)}"><div class="grow"><b>${esc(p.name)}</b><div class="muted">서술 ${esc(p.narrator?.label || "작품 설정")} · 인물 ${Object.keys(p.characters || {}).length}명</div></div><button class="btn small" data-use="${esc(p.id)}">${prefs.preset === p.id ? "쓰는 중 ✓" : "쓰기"}</button><button class="btn small" data-load="${esc(p.id)}">불러오기</button><button class="icon" data-del="${esc(p.id)}" aria-label="지우기">✕</button></div>`).join("") || '<p class="muted">아직 없어요</p>'}</div>
      <p class="muted" style="margin:8px 0 0"><b>쓰기</b>: 모든 작품을 이 프리셋 목소리로 들어요 (한 번 더 누르면 작품 설정으로). <b>불러오기</b>: 위 칸에 채워서 고친 뒤 같은 이름으로 저장하면 덮어써요.</p>
      <div class="row end" style="margin-top:10px"><button class="btn" id="vsPreset">지금 설정을 프리셋으로 저장</button></div>
    </div>` : `
    <h2 class="sec">클라우드 음성</h2>
    <div class="card muted">Worker에 TTS API 키를 넣으면 여기서 인물별 목소리를 고를 수 있어요. 그 전에는 브라우저 음성으로 읽어요.</div>`;

  const sysOpts = sel => `<option value="">기본 목소리</option>${loadSysVoices().map(v => `<option value="${esc(v.voiceURI)}" ${v.voiceURI === sel ? "selected" : ""}>${esc(v.name)}</option>`).join("")}`;
  const browserHtml = `
    <h2 class="sec">브라우저 음성 · 무료, 이 기기에만 저장</h2>
    <div class="card">
      <p class="muted">기기에 깔린 한국어 목소리로 읽어요. 목소리가 1~2개뿐인 기기가 많아서 인물마다 높낮이를 다르게 해서 구분해요. 휴대폰에서는 화면을 끄면 멈출 수 있어요.</p>
      <div class="voice-row"><div class="who-name">서술</div><div class="sel two"><select id="bvN">${sysOpts(bv.narrator)}</select><button class="btn small" data-btry="narr">▶</button></div></div>
      <div class="voice-row"><div class="who-name">대사</div><div class="sel two"><select id="bvD">${sysOpts(bv.dialogue)}</select><button class="btn small" data-btry="dlg">▶</button></div></div>
      ${work.characters.filter(c => !c.minor).map((c, i) => {
        const p = bv.pitch?.[c.name] ?? AUTO_PITCH[i % AUTO_PITCH.length];
        return `<div class="voice-row"><div class="who-name"><span class="dot" style="background:${NOTION_COLORS[c.color]}"></span>${esc(c.name)} <span class="muted">높낮이 <b data-pv="${esc(c.name)}">${p.toFixed(2)}</b></span></div>
          <div class="sel two"><input type="range" min="0.5" max="1.6" step="0.05" value="${p}" data-pitch="${esc(c.name)}"><button class="btn small" data-btry="c:${esc(c.name)}">▶</button></div></div>`;
      }).join("")}
    </div>`;

  view.innerHTML = cloudHtml + browserHtml;

  // 클라우드: 엔진 고르면 목소리 목록 채우기
  const fillVoices = async row => {
    const eng = $(".eng", row).value;
    const sel = $(".voi", row);
    if (!eng) { sel.innerHTML = '<option value="">—</option>'; return; }
    sel.innerHTML = "<option>불러오는 중…</option>";
    try {
      const list = await voiceList(eng);
      const cur = getV(row.dataset.key);
      const gname = g => ({ FEMALE: "여", MALE: "남", Female: "여", Male: "남", female: "여", male: "남" }[g] || "");
      sel.innerHTML = list.map(v => `<option value="${esc(v.id)}" ${cur?.voice === v.id ? "selected" : ""}>${esc(v.name)}${gname(v.gender) ? ` · ${gname(v.gender)}` : ""}${eng === "google" ? ` · ${v.family}` : ""}</option>`).join("");
    } catch (e) {
      sel.innerHTML = '<option value="">불러오지 못함</option>';
      toast(e.message, 4000);
    }
  };
  view.querySelectorAll(".voice-row[data-key]").forEach(row => {
    $(".eng", row).onchange = () => fillVoices(row);
    if ($(".eng", row).value) fillVoices(row);
    $(".try", row).onclick = async () => {
      const engine = $(".eng", row).value;
      const voice = $(".voi", row).value;
      if (!engine || !voice) return toast("엔진과 목소리를 먼저 골라 주세요.");
      const who = row.dataset.key.startsWith("c:") ? row.dataset.key.slice(2) : "";
      const text = who ? `안녕하세요, 저는 ${who}이에요. 오늘 밤은 비가 많이 오네요.` : "우산은 택시에 두고 내렸다. 그걸 언덕을 절반쯤 오르고 나서야 알았다.";
      try {
        const key = await ttsOnce(engine, voice, text);
        const bytes = await chunkBytes(key);
        const a = new Audio(URL.createObjectURL(new Blob([await levelBytes(engine, voice, bytes)], { type: "audio/mpeg" })));
        a.playbackRate = engRate(engine);
        a.play();
      } catch (e) { toast(e.message, 4000); }
    };
  });

  // 지금 화면에서 고른 인물 목소리를 모든 작품 공통으로 (원래 공통에 있던 다른 인물은 그대로)
  if ($("#vsMinor")) $("#vsMinor").onclick = () => { $("#vsMinor").remove(); view.querySelectorAll(".voice-row.minor").forEach(x => x.classList.remove("minor")); };
  $("#vsCommon") && ($("#vsCommon").onclick = async () => {
    const chars = { ...common };
    let n = 0;
    for (const row of view.querySelectorAll('.voice-row[data-key^="c:"]')) {
      const engine = $(".eng", row).value, voice = $(".voi", row).value;
      if (engine && voice) { chars[row.dataset.key.slice(2)] = { engine, voice, label: $(".voi", row).selectedOptions[0]?.textContent || "" }; n++; }
    }
    if (!n) return toast("공통으로 할 인물 목소리를 먼저 골라 주세요.");
    const body = { narrator: null, dialogue: null, fallback: null, characters: chars };
    try {
      const r = cfg.apiBase === "mock" ? { settings: body } : await api("/api/settings/_common", { method: "PUT", body });
      LS.set("nr.vs._common", r.settings);
      toast(`인물 ${n}명 목소리를 모든 작품 공통으로 저장했어요`);
    } catch (e) { toast(e.message, 4000); }
  });

  $("#vsPreset") && ($("#vsPreset").onclick = () => {
    const pick = row => { const engine = $(".eng", row).value, voice = $(".voi", row).value; return engine && voice ? { engine, voice, label: $(".voi", row).selectedOptions[0]?.textContent || "" } : null; };
    const p = { narrator: null, dialogue: null, characters: { ...common } };
    for (const row of view.querySelectorAll(".voice-row[data-key]")) {
      const k = row.dataset.key, v = pick(row);
      if (k.startsWith("c:")) { if (v) p.characters[k.slice(2)] = v; } else if (k === "narrator" || k === "dialogue") p[k] = v;
    }
    if (!p.narrator) return toast("서술 목소리를 먼저 골라 주세요.");
    openDialog(`<div class="stack"><h3>프리셋 이름</h3><input id="psName" autofocus maxlength="20" placeholder="예: 구글, 남/여" value="${esc(loaded?.name || "")}"><div class="row end"><button class="btn" data-close>취소</button><button class="btn primary" id="psOk">저장</button></div></div>`, d => {
      $("#psOk", d).onclick = async () => {
        const name = $("#psName", d).value.trim();
        if (!name) return toast("이름을 넣어 주세요.");
        const old = presets.list.find(x => x.name === name);
        const list = presets.list.map(x => x === old ? { ...p, id: old.id, name } : x);
        if (!old) list.push({ id: crypto.randomUUID(), name, ...p });
        try { await pushPresets({ list }); d.close(); toast(`"${name}" 프리셋을 저장했어요`); viewVoices(workId); }
        catch (e) { toast(e.message, 4000); }
      };
    });
  });
  view.querySelectorAll("[data-use]").forEach(b => b.onclick = () => {
    const p = presets.list.find(x => x.id === b.dataset.use);
    prefs.preset = prefs.preset === b.dataset.use ? "" : b.dataset.use;
    savePrefs();
    toast(prefs.preset ? `이제 "${p?.name}" 목소리로 들어요` : "작품 설정 목소리로 들어요");
    viewVoices(workId);
  });
  view.querySelectorAll("[data-load]").forEach(b => b.onclick = () => {
    const p = presets.list.find(x => x.id === b.dataset.load);
    if (!p) return;
    loaded = p;
    for (const row of view.querySelectorAll(".voice-row[data-key]")) {
      if (row.dataset.key === "fallback") continue;
      const v = getV(row.dataset.key);
      $(".eng", row).value = v && available.includes(v.engine) ? v.engine : "";
      fillVoices(row);
    }
    view.querySelector(".voice-row[data-key]")?.scrollIntoView({ behavior: "smooth", block: "center" });
    toast(`"${p.name}"을 위에 불러왔어요. 고친 뒤 같은 이름으로 저장하면 덮어써요`, 3500);
  });
  view.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
    const p = presets.list.find(x => x.id === b.dataset.del);
    if (!p || !confirm(`"${p.name}" 프리셋을 지울까요?`)) return;
    try {
      await pushPresets({ list: presets.list.filter(x => x.id !== p.id) });
      if (prefs.preset === p.id) { prefs.preset = ""; savePrefs(); }
      viewVoices(workId);
    } catch (e) { toast(e.message, 4000); }
  });

  $("#vsSave") && ($("#vsSave").onclick = async () => {
    const next = { narrator: null, dialogue: null, fallback: null, characters: {} };
    for (const row of view.querySelectorAll(".voice-row[data-key]")) {
      const engine = $(".eng", row).value;
      const voice = $(".voi", row).value;
      const v = engine && voice ? { engine, voice, label: $(".voi", row).selectedOptions[0]?.textContent || "" } : null;
      const k = row.dataset.key;
      if (k.startsWith("c:")) { if (v) next.characters[k.slice(2)] = v; } else next[k] = v;
    }
    if (!next.narrator) return toast("서술 목소리는 꼭 골라 주세요.");
    try {
      const r = cfg.apiBase === "mock" ? { settings: next } : await api(`/api/settings/${workId}`, { method: "PUT", body: next });
      LS.set(`nr.vs.${workId}`, r.settings);
      toast("저장했어요");
    } catch (e) { toast(e.message, 4000); }
  });

  // 브라우저 음성
  const saveBv = () => LS.set(`nr.bv.${workId}`, bv);
  $("#bvN").onchange = e => { bv.narrator = e.target.value; saveBv(); };
  $("#bvD").onchange = e => { bv.dialogue = e.target.value; saveBv(); };
  view.querySelectorAll("[data-pitch]").forEach(inp => inp.oninput = () => {
    bv.pitch = bv.pitch || {};
    bv.pitch[inp.dataset.pitch] = Number(inp.value);
    view.querySelector(`[data-pv="${CSS.escape(inp.dataset.pitch)}"]`).textContent = Number(inp.value).toFixed(2);
    saveBv();
  });
  view.querySelectorAll("[data-btry]").forEach(btn => btn.onclick = () => {
    if (!("speechSynthesis" in window)) return toast("이 브라우저는 음성 읽기를 지원하지 않아요.");
    const k = btn.dataset.btry;
    const isChar = k.startsWith("c:");
    const name = isChar ? k.slice(2) : "";
    const seg = { kind: k === "narr" ? "narration" : "dialogue", speaker: name };
    const u = new SpeechSynthesisUtterance(isChar ? `안녕하세요, 저는 ${name}이에요.` : k === "narr" ? "우산은 택시에 두고 내렸다." : "오늘 밤은 비가 많이 오네요.");
    u.lang = "ko-KR";
    const v = pickSysVoice(seg, bv);
    if (v) u.voice = v;
    u.pitch = isChar ? pitchFor({ kind: "dialogue", speaker: name }, bv, work) : 1;
    u.rate = prefs.speed;
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  });
}

async function usageBlock() {
  if (cfg.apiBase === "mock") return "";
  const { usage } = await api("/api/usage");
  const rows = usage.rows.map(r => ({ label: `${ENGINE_LABEL[r.engine]}${r.family !== "all" ? ` ${r.family}` : ""}`, used: r.used, limit: r.limit }));
  if (usage.eleven) rows.push({ label: "ElevenLabs (실제 계정)", used: usage.eleven.used, limit: usage.eleven.limit });
  if (!rows.length) return `<p class="muted">${usage.month} 사용량: 아직 없음</p>`;
  return `<div class="usage"><div class="muted">${usage.month} 무료 한도 사용량 (${Math.round(usage.stopRatio * 100)}%에서 멈춤)</div>${rows.map(r => {
    const pct = r.limit ? Math.min(100, (r.used / r.limit) * 100) : 0;
    return `<div class="u">${esc(r.label)} · ${r.used.toLocaleString()} / ${r.limit.toLocaleString()}자<div class="bar-mini"><i style="width:${pct}%"></i></div></div>`;
  }).join("")}</div>`;
}

/* ---------------- 앱 설정 ---------------- */

function viewSettings() {
  setHeader("설정", { back: "/" });
  view.innerHTML = `
    <h2 class="sec">연결</h2>
    <div class="card">
      <div class="muted">${cfg.apiBase === "mock" ? "예시 데이터로 보는 중" : esc(cfg.apiBase)}</div>
      <div class="row" style="margin-top:10px"><button class="btn small" id="stRe">${cfg.apiBase === "mock" ? "예시 끝내기" : "연결 바꾸기"}</button></div>
    </div>
    <h2 class="sec">화면</h2>
    <div class="card"><div class="field"><label>테마</label><div class="seg" id="stTheme">${Object.entries(THEMES).map(([k, v]) => `<button data-v="${k}" class="${prefs.theme === k ? "on" : ""}">${v}</button>`).join("")}</div></div>
      <div class="field"><label>작품 순서</label><div class="seg" id="stSort">${[["edited", "노션 수정 순"], ["read", "최근 읽은 순"]].map(([k, v]) => `<button data-v="${k}" class="${(prefs.workSort || "edited") === k ? "on" : ""}">${v}</button>`).join("")}</div></div></div>
    <h2 class="sec">앱 잠금</h2>
    <div class="card">
      <p class="muted" style="margin-top:0">${lockOn() ? "켜짐 · 앱을 열 때와 1분 넘게 다른 화면에 있다 돌아올 때 비밀번호를 물어요." : "꺼짐 · 이 기기에서 앱을 열 때마다 물어볼 비밀번호를 정할 수 있어요."}</p>
      <div class="row">${lockOn()
        ? '<button class="btn small" id="lkChange">비밀번호 바꾸기</button><button class="btn small" id="lkOff">잠금 끄기</button>'
        : '<button class="btn small primary" id="lkOn">비밀번호 정하기</button>'}</div>
      <div id="bioRow"></div>
    </div>
    <h2 class="sec">앱 설치</h2>
    <div class="card">
      <p class="muted" style="margin-top:0">${isStandalone() ? "앱으로 설치해서 쓰고 있어요." : "홈 화면에 설치하면 주소창 없이 앱처럼 열려요."}</p>
      ${isStandalone() ? "" : '<button class="btn small primary" id="stInstall">앱으로 설치</button>'}
    </div>
    <h2 class="sec">저장 공간</h2>
    <div class="card">
      <p class="muted" id="stUse">계산 중…</p>
      <div class="row"><button class="btn small" id="stClearAudio">저장된 음성 지우기</button><button class="btn small" id="stClearText">저장된 본문 지우기</button></div>
    </div>
    <h2 class="sec">사용량</h2>
    <div class="card" id="stUsage"><p class="muted">불러오는 중…</p></div>`;
  $("#stRe").onclick = () => cfg.apiBase === "mock" ? exitMock() : go("/setup");
  $("#stSort").querySelectorAll("[data-v]").forEach(b => b.onclick = () => {
    prefs.workSort = b.dataset.v; savePrefs();
    $("#stSort").querySelectorAll("[data-v]").forEach(x => x.classList.toggle("on", x === b));
  });
  $("#stTheme").querySelectorAll("[data-v]").forEach(b => b.onclick = () => {
    prefs.theme = b.dataset.v; savePrefs(); applyLook();
    $("#stTheme").querySelectorAll("[data-v]").forEach(x => x.classList.toggle("on", x === b));
  });
  $("#stClearAudio").onclick = async () => {
    await caches.delete("nr-audio"); await caches.delete("nr-chunks");
    Object.keys(localStorage).filter(k => k.startsWith("nr.am.")).forEach(k => localStorage.removeItem(k));
    toast("저장된 음성을 지웠어요 (서버에 만든 음성은 남아 있어서 다시 받을 때 무료예요)"); viewSettings();
  };
  $("#stClearText").onclick = async () => { await caches.delete(DATA_CACHE); state.ep = {}; toast("저장된 본문을 지웠어요"); viewSettings(); };
  if ($("#lkOn")) $("#lkOn").onclick = () => openPinDialog("set");
  if ($("#lkChange")) $("#lkChange").onclick = () => openPinDialog("change");
  if ($("#lkOff")) $("#lkOff").onclick = () => openPinDialog("off");
  if (lockOn()) bioAvailable().then(ok => {
    const row = $("#bioRow");
    if (!row) return;
    if (!ok && !bioOn()) { row.innerHTML = '<p class="muted" style="margin:10px 0 0">이 기기(브라우저)에서는 지문·얼굴 인식을 쓸 수 없어요.</p>'; return; }
    row.innerHTML = `<div class="row" style="margin-top:10px;align-items:center"><span class="grow">지문·얼굴 인식으로 풀기 <span class="muted">${bioOn() ? "켜짐" : "꺼짐"}</span></span><button class="btn small ${bioOn() ? "" : "primary"}" id="bioBtn">${bioOn() ? "끄기" : "켜기"}</button></div>
      <p class="muted" style="margin:6px 0 0">휴대폰에 "소설 서재 잠금" 패스키가 하나 생겨요. 안 될 때는 숫자 비밀번호로 풀어요.</p>`;
    $("#bioBtn").onclick = async () => {
      if (bioOn()) { LS.del(BIO_KEY); toast("지문·얼굴 인식을 껐어요"); return viewSettings(); }
      if (await bioEnable()) {
        if (await bioUnlock()) toast("지문·얼굴 인식으로 풀 수 있어요");
        else { LS.del(BIO_KEY); toast("확인이 안 돼서 켜지 않았어요"); }
        viewSettings();
      }
    };
  });
  if ($("#stInstall")) $("#stInstall").onclick = installApp;
  navigator.storage?.estimate?.().then(({ usage }) => { $("#stUse").textContent = `이 기기에 저장된 양: 약 ${(usage / 1048576).toFixed(1)}MB`; }).catch(() => {});
  usageBlock().then(h => { $("#stUsage").innerHTML = h || '<p class="muted">예시 모드에서는 사용량이 없어요.</p>'; }).catch(e => { $("#stUsage").innerHTML = `<p class="muted">${esc(e.message)}</p>`; });
}

/* ---------------- 앱 잠금 ----------------
   이 기기에서만 쓰는 비밀번호. 해시만 저장한다.
   (본문을 가리는 화면 잠금이고, 진짜 보호는 Worker의 앱 키)
------------------------------------------- */

const LOCK_KEY = "nr.lock";
const RELOCK_MS = 60 * 1000;
const lockOn = () => Boolean(LS.get(LOCK_KEY, null));
let hiddenAt = 0;

// 잠금을 푼 뒤 새로고침·자동 업데이트로 다시 열릴 때는 다시 묻지 않는다.
// 같은 창에서만 기억하고(sessionStorage), 앱을 닫았다 열거나 1분 넘게 비우면 다시 잠근다.
const AWAKE_KEY = "nr.awake";
const markAwake = () => { if (!document.body.classList.contains("locked")) sessionStorage.setItem(AWAKE_KEY, String(Date.now())); };
const stillAwake = () => Date.now() - Number(sessionStorage.getItem(AWAKE_KEY) || 0) < RELOCK_MS;
window.addEventListener("pagehide", markAwake);

/* 지문·얼굴 인식으로 풀기 (패스키/WebAuthn)
   휴대폰이 지문·얼굴로 본인 확인을 하고, 앱은 "확인됨" 신호만 받는다(생체 정보는 기기 밖으로 안 나감).
   서버 검사 없이 이 기기 안에서만 쓰는 화면 잠금이라 숫자 비밀번호와 같은 수준. 안 되면 숫자로 푼다. */
const BIO_KEY = "nr.bio";
const bioOn = () => lockOn() && Boolean(LS.get(BIO_KEY, null)?.id);
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));

async function bioAvailable() {
  try { return Boolean(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); }
  catch { return false; }
}

async function bioEnable() {
  try {
    const cred = await navigator.credentials.create({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: "소설 서재", id: location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "소설 서재 잠금", displayName: "소설 서재 잠금" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
      attestation: "none",
      timeout: 60000,
    } });
    if (!cred) return false;
    LS.set(BIO_KEY, { id: b64u(cred.rawId) });
    return true;
  } catch (e) {
    toast(e?.name === "NotAllowedError" ? "취소했어요" : "이 기기에서는 지문·얼굴 인식을 쓸 수 없어요");
    return false;
  }
}

// 성공하면 true. 본인 확인(UV) 표시가 있는지도 본다
async function bioUnlock() {
  const bio = LS.get(BIO_KEY, null);
  if (!bio?.id) return false;
  try {
    const a = await navigator.credentials.get({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rpId: location.hostname,
      allowCredentials: [{ type: "public-key", id: unb64u(bio.id), transports: ["internal", "hybrid"] }],
      userVerification: "required",
      timeout: 60000,
    } });
    const flags = new Uint8Array(a?.response?.authenticatorData || new ArrayBuffer(0))[32] || 0;
    return Boolean(a) && b64u(a.rawId) === bio.id && (flags & 0x04) !== 0;
  } catch { return false; }
}

async function pinHash(pin, salt) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}:${pin}`));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function pinMatches(pin) {
  const lock = LS.get(LOCK_KEY, null);
  return Boolean(lock) && (await pinHash(pin, lock.salt)) === lock.hash;
}

async function savePin(pin) {
  const salt = [...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, "0")).join("");
  LS.set(LOCK_KEY, { salt, hash: await pinHash(pin, salt), len: pin.length });
}

// 휴대폰 잠금화면 같은 숫자 키패드. cfg.len을 알면 그 자리 수를 다 누르는 순간 확인한다.
function pinPad(host, cfg) {
  let pin = "", busy = false;
  const keyHandler = e => {
    if (!host.isConnected || document.querySelector("dialog[open]")) return;
    if (/^\d$/.test(e.key)) press(e.key);
    else if (e.key === "Backspace") press("del");
    else if (e.key === "Enter") press("ok");
  };
  const pad = {
    step(next) { cfg = next; pin = ""; render(); },
    fail(msg) {
      pin = "";
      drawDots();
      setSub(msg, true);
      const d = $(".pin-dots", host);
      d.classList.remove("shake"); void d.offsetWidth; d.classList.add("shake");
      navigator.vibrate?.(60);
    },
    close() { document.removeEventListener("keydown", keyHandler); host.remove(); },
  };
  function render() {
    host.innerHTML = `
      ${cfg.cancel ? '<button class="pin-cancel" data-cancel>취소</button>' : ""}
      <div class="pin">
        <img src="icon.svg" alt="" width="56" height="56">
        <h2>${esc(cfg.title)}</h2>
        <p class="pin-sub"></p>
        <div class="pin-dots"></div>
        <div class="pin-pad">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<button data-n="${n}">${n}</button>`).join("")}
          ${cfg.len ? "<span></span>" : '<button class="pin-ok" data-ok>확인</button>'}
          <button data-n="0">0</button>
          <button class="pin-del" data-del aria-label="지우기">⌫</button>
        </div>
        ${cfg.foot || ""}
      </div>`;
    setSub(cfg.sub || "");
    drawDots();
    host.querySelectorAll("[data-n]").forEach(b => b.onclick = () => press(b.dataset.n));
    $("[data-del]", host).onclick = () => press("del");
    if ($("[data-ok]", host)) $("[data-ok]", host).onclick = () => press("ok");
    if ($("[data-cancel]", host)) $("[data-cancel]", host).onclick = () => { pad.close(); cfg.cancel(); };
    cfg.mount?.(host, pad);
  }
  function setSub(t, err = false) {
    const s = $(".pin-sub", host);
    s.textContent = t;
    s.classList.toggle("err", err);
  }
  function drawDots() {
    const n = cfg.len || Math.max(4, pin.length);
    $(".pin-dots", host).innerHTML = Array.from({ length: n }, (_, i) => `<i class="${i < pin.length ? "on" : ""}"></i>`).join("");
    const ok = $("[data-ok]", host);
    if (ok) ok.disabled = pin.length < 4;
  }
  function press(k) {
    if (busy) return;
    if ($(".pin-sub.err", host)) setSub(cfg.sub || "");
    if (k === "ok") { if (!cfg.len && pin.length >= 4) submit(); return; }
    if (k === "del") pin = pin.slice(0, -1);
    else if (pin.length < (cfg.len || 12)) pin += k;
    drawDots();
    if (cfg.len && pin.length === cfg.len) submit();
  }
  async function submit() {
    busy = true;
    const p = pin;
    await new Promise(r => setTimeout(r, 120)); // 마지막 점이 채워지는 게 보이게
    try { await cfg.onPin(p, pad); } finally { busy = false; }
  }
  document.addEventListener("keydown", keyHandler);
  render();
  return pad;
}

function forgotDialog() {
  openDialog(`
    <div class="stack">
      <h3>비밀번호를 잊었어요</h3>
      <p>이 기기에 저장된 앱 데이터(연결 정보, 저장된 본문과 음성, 읽던 위치, 잠금)를 모두 지우고 처음부터 시작해요. 노션의 소설은 그대로예요. 다시 쓰려면 앱 키를 넣어야 해요.</p>
      <div class="row end"><button class="btn" data-close>취소</button><button class="btn primary" id="lkReset">모두 지우기</button></div>
    </div>`, d => {
    $("#lkReset", d).onclick = async () => {
      Object.keys(localStorage).filter(k => k.startsWith("nr.")).forEach(k => localStorage.removeItem(k));
      for (const name of ["nr-data", "nr-audio", "nr-chunks"]) await caches.delete(name);
      location.reload();
    };
  });
}

function showLock() {
  if (!lockOn() || document.getElementById("lock")) return Promise.resolve();
  if (stillAwake()) { markAwake(); return Promise.resolve(); }
  sessionStorage.removeItem(AWAKE_KEY);
  return new Promise(resolve => {
    const el = document.createElement("div");
    el.id = "lock";
    document.body.appendChild(el);
    document.body.classList.add("locked");
    let fails = 0;
    let waitUntil = 0;
    pinPad(el, {
      title: "소설 서재",
      sub: "비밀번호를 눌러 주세요",
      len: LS.get(LOCK_KEY, {}).len || null,
      foot: `${bioOn() ? '<button class="pin-bio" id="lkBio">지문·얼굴 인식으로 풀기</button>' : ""}<button class="pin-link" id="lkForgot">비밀번호를 잊었어요</button>`,
      mount: (h, pad) => {
        $("#lkForgot", h).onclick = forgotDialog;
        const bioBtn = $("#lkBio", h);
        if (!bioBtn) return;
        let trying = false;
        const tryBio = async () => {
          if (trying) return;
          trying = true;
          const ok = await bioUnlock();
          trying = false;
          if (!ok || !h.isConnected) return;
          pad.close();
          document.body.classList.remove("locked");
          markAwake();
          resolve();
        };
        bioBtn.onclick = tryBio;
        if (!document.hidden) setTimeout(tryBio, 300); // 열자마자 한 번 물어봄 (막히면 버튼으로)
      },
      onPin: async (pin, pad) => {
        if (Date.now() < waitUntil) return pad.fail(`${Math.ceil((waitUntil - Date.now()) / 1000)}초 뒤에 다시 해 주세요`);
        if (await pinMatches(pin)) {
          pad.close();
          document.body.classList.remove("locked");
          markAwake();
          resolve();
          return;
        }
        fails++;
        if (fails >= 5) { waitUntil = Date.now() + 30000; fails = 0; pad.fail("5번 틀려서 30초 동안 기다려야 해요"); }
        else pad.fail(`비밀번호가 달라요 (${fails}/5)`);
      },
    });
  });
}

// 설정 → 앱 잠금: 정하기 / 바꾸기 / 끄기도 같은 키패드 화면으로
function openPinDialog(mode) {
  const el = document.createElement("div");
  el.id = "pinsheet";
  document.body.appendChild(el);
  const cancel = () => {};
  const done = msg => { pad.close(); toast(msg); viewSettings(); };
  const newCfg = () => ({
    title: mode === "set" ? "잠금 비밀번호 정하기" : "새 비밀번호",
    sub: "숫자 4~12자리를 누르고 확인",
    cancel,
    onPin: first => pad.step({
      title: "한 번 더",
      sub: "같은 비밀번호를 다시 눌러 주세요",
      len: first.length,
      cancel,
      onPin: async second => {
        if (second !== first) { pad.step(newCfg()); pad.fail("두 번 누른 비밀번호가 달라요. 처음부터 다시 정해 주세요"); return; }
        await savePin(second);
        done(mode === "set" ? "잠금을 켰어요" : "비밀번호를 바꿨어요");
      },
    }),
  });
  const pad = pinPad(el, mode === "set" ? newCfg() : {
    title: "지금 비밀번호",
    sub: mode === "off" ? "잠금을 끄려면 지금 비밀번호를 눌러 주세요" : "바꾸기 전에 지금 비밀번호를 눌러 주세요",
    len: LS.get(LOCK_KEY, {}).len || null,
    cancel,
    onPin: async (pin, p) => {
      if (!(await pinMatches(pin))) return p.fail("비밀번호가 달라요");
      if (mode === "off") { LS.del(LOCK_KEY); LS.del(BIO_KEY); done("잠금을 껐어요"); }
      else p.step(newCfg());
    },
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = Date.now();
    markAwake();
    pushProgress();
    if (lockOn()) document.body.classList.add("veil"); // 최근 앱 화면에 본문이 보이지 않게
    return;
  }
  document.body.classList.remove("veil");
  if (lockOn() && hiddenAt && Date.now() - hiddenAt > RELOCK_MS) { hideBubble(); showLock(); }
});

/* ---------------- 두 번 눌러 가리기 ----------------
   소설을 읽는 티가 나지 않게, 아무 곳이나 두 번 빠르게 누르면 "불러오는 중…" 화면으로 덮는다.
   다시 두 번 누르면 원래대로. 듣던 소리와 자동 스크롤 위치는 그대로(자동 스크롤은 가린 동안 멈춤).
   popover로 띄워서 열려 있던 창(dialog)보다도 위에 덮인다.
---------------------------------------------------- */
const cover = document.createElement("div");
cover.id = "cover";
cover.setAttribute("popover", "manual");
cover.innerHTML = '<div class="spin"></div><p>불러오는 중…</p>';
document.body.append(cover);
let coverAt = 0;
function coverOn() { return cover.classList.contains("on"); }
function setCover(on) {
  coverAt = performance.now();
  hideBubble();
  window.getSelection()?.removeAllRanges();
  cover.classList.toggle("on", on);
  try { on ? cover.showPopover() : cover.hidePopover(); } catch { /* popover 없는 브라우저는 z-index로 */ }
  if (!on && auto.on) { auto.y = window.scrollY; auto.last = 0; auto.holdUntil = performance.now() + 800; }
}
let lastTap = { t: 0, x: 0, y: 0 };
document.addEventListener("pointerup", e => {
  if (e.pointerType === "mouse" && e.button !== 0) return;
  const now = performance.now();
  // 버튼·입력칸·창 안에서 두 번 누른 건 가리기로 치지 않음 (속도 버튼 연타 등)
  if (!coverOn() && e.target.closest?.("button, a, input, textarea, select, label, [contenteditable], dialog, #player, #autobar, #bubble")) { lastTap.t = 0; return; }
  if (now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 40) {
    lastTap.t = 0;
    setCover(!coverOn());
    return;
  }
  lastTap = { t: now, x: e.clientX, y: e.clientY };
}, true);

/* ---------------- 앱 설치 ---------------- */

let installPrompt = null;
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); installPrompt = e; });
window.addEventListener("appinstalled", () => { installPrompt = null; toast("앱으로 설치했어요"); });

function isStandalone() {
  return matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

async function installApp() {
  if (installPrompt) {
    installPrompt.prompt();
    await installPrompt.userChoice.catch(() => null);
    installPrompt = null;
    return;
  }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  openDialog(`
    <div class="stack">
      <h3>앱으로 설치하기</h3>
      ${ios
        ? "<p>Safari 아래쪽 <b>공유 버튼(□↑)</b> → <b>홈 화면에 추가</b> → <b>추가</b>를 눌러 주세요. (iPhone은 Safari에서만 설치돼요)</p>"
        : "<p>브라우저 메뉴(⋮)에서 <b>앱 설치</b> 또는 <b>홈 화면에 추가</b>를 눌러 주세요.</p>"}
      <div class="row end"><button class="btn primary" data-close>확인</button></div>
    </div>`);
}

/* ---------------- 책갈피 ----------------
   문단마다 여러 개. Worker KV `marks`로 기기끼리 합친다(지운 것도 전달).
------------------------------------------ */

let marks = LS.get("nr.marks", { items: [] });
const liveMarks = () => marks.items.filter(m => !m.del);
let marksTimer;

function markAt(i) {
  const b = state.ep[reader.epId]?.blocks[i];
  return liveMarks().find(m => m.epId === reader.epId && (b?.id ? m.blockId === b.id : m.i === i));
}

function markIndex(m, ep) {
  if (!ep) return m.i;
  const j = m.blockId ? ep.blocks.findIndex(b => b.id === m.blockId) : -1;
  return j >= 0 ? j : Math.min(m.i, ep.blocks.length - 1);
}

function saveMarks() {
  LS.set("nr.marks", marks);
  clearTimeout(marksTimer);
  marksTimer = setTimeout(pushMarks, 800);
}

async function pushMarks() {
  try {
    const r = await api("/api/marks", { method: "PUT", body: marks });
    marks = r.marks;
    LS.set("nr.marks", marks);
  } catch { /* 다음에 다시 보냄 */ }
}

async function pullMarks() {
  try {
    const r = await api("/api/marks");
    const map = new Map(r.marks.items.map(m => [m.id, m]));
    let mine = false;
    for (const m of marks.items) {
      const o = map.get(m.id);
      if (!o || (o.at || 0) < (m.at || 0)) { map.set(m.id, m); mine = true; }
    }
    marks = { items: [...map.values()] };
    LS.set("nr.marks", marks);
    if (mine) pushMarks();
    if (reader.epId && $("#art")) paintMarks();
  } catch { /* 오프라인이면 기기 저장본 */ }
}

function toggleMark(i) {
  const old = markAt(i);
  if (old) {
    Object.assign(old, { del: true, at: Date.now() });
    toast("책갈피를 뺐어요");
  } else {
    const ep = state.ep[reader.epId];
    const work = state.work[reader.workId];
    const b = ep.blocks[i];
    marks.items.unshift({
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      workId: reader.workId, epId: ep.id, blockId: b.id || "", i,
      text: (b.plain || "").replace(/^\s*▌\s*/, "").slice(0, 80) || (b.kind === "image" ? "(그림)" : "(구분선)"),
      epTitle: ep.title, workTitle: work?.title || "", at: Date.now(),
    });
    toast("🔖 책갈피에 넣었어요");
  }
  saveMarks();
  paintMarks();
}

function paintMarks() {
  document.querySelectorAll("#art .marked").forEach(el => el.classList.remove("marked"));
  const ep = state.ep[reader.epId];
  for (const m of liveMarks()) if (m.epId === reader.epId) blockEl(markIndex(m, ep))?.classList.add("marked");
}

function openMarksDialog(workId) {
  const draw = d => {
    const list = liveMarks().filter(m => m.workId === workId).sort((a, b) => b.at - a.at);
    $("#mkList", d).innerHTML = list.length ? list.map(m => `
      <div class="mark-row" data-go="${m.id}">
        <div class="grow"><div class="t">${esc(m.epTitle)}</div><div class="s">${esc(m.text)}</div><div class="muted">${timeAgo(new Date(m.at).toISOString())}</div></div>
        <button class="icon" data-del="${m.id}" aria-label="지우기">✕</button>
      </div>`).join("") : '<p class="muted">아직 책갈피가 없어요. 본문에서 문단을 누르고 🔖 책갈피를 눌러 보세요.</p>';
    d.querySelectorAll("[data-del]").forEach(b => b.onclick = e => {
      e.stopPropagation();
      const m = marks.items.find(x => x.id === b.dataset.del);
      Object.assign(m, { del: true, at: Date.now() });
      saveMarks();
      paintMarks();
      draw(d);
    });
    d.querySelectorAll("[data-go]").forEach(row => row.onclick = async () => {
      const m = marks.items.find(x => x.id === row.dataset.go);
      d.close();
      const ep = m.epId === reader.epId ? state.ep[m.epId] : await loadEpisode(m.epId).catch(() => null);
      const idx = markIndex(m, ep);
      if (m.epId === reader.epId && $("#art")) { scrollToBlock(idx); const el = blockEl(idx); el?.classList.remove("flash"); void el?.offsetWidth; el?.classList.add("flash"); }
      else go(`/ep/${m.workId}/${m.epId}/${idx}`, { replace: onEpRoute() });
    });
  };
  const d = openDialog(`<div class="stack"><h3>🔖 책갈피</h3><div id="mkList" class="mark-list"></div>
    <div class="row end"><button class="btn primary" data-close>닫기</button></div></div>`);
  draw(d);
  pullMarks().then(() => { if (d.open) draw(d); });
}

/* ---------------- 회차 체크박스 (노션에 바로 저장) ---------------- */

async function toggleCheck(workId, epId, prop, btn) {
  const work = state.work[workId];
  const ep = work?.episodes.find(e => e.id === epId);
  if (!ep) return;
  const value = !ep.checks?.[prop];
  const apply = v => {
    ep.checks = { ...ep.checks, [prop]: v };
    btn?.classList.toggle("on", v);
    dataSet(`work:${workId}`, work);
  };
  apply(value);
  btn && (btn.disabled = true);
  try {
    await api(`/api/pages/${epId}/checkbox`, { method: "PATCH", body: { prop, value } });
  } catch (e) {
    apply(!value);
    toast(e.status === 403 || /permission|권한/i.test(e.message) ? "노션 통합에 '콘텐츠 업데이트' 권한이 필요해요" : e.message);
  } finally {
    btn && (btn.disabled = false);
  }
}

/* ---------------- 작품 분류 (책장) ----------------
   앱에서 정하는 분류. Worker KV에 저장해서 기기끼리 같다. 노션은 건드리지 않는다.
--------------------------------------------------- */

// 작품 읽음 상태: 없으면 안 읽음. 회차를 처음 열면 저절로 '읽는 중'
const ST_NAMES = { none: "안 읽음", reading: "읽는 중", done: "다 읽음" };
let shelves = normShelves(LS.get("nr.shelves", null));

// 예전에는 작품마다 분류 하나(문자열)였다 → 배열로
function normShelves(x) {
  const out = { list: [], of: {}, st: {}, fin: {}, star: {}, hide: {}, mig: 0, at: 0, ...(x || {}) };
  out.st = Object.fromEntries(Object.entries(out.st || {}).filter(([, v]) => ST_NAMES[v]));
  out.fin = Object.fromEntries(Object.entries(out.fin || {}).filter(([, v]) => v === "done" || v === "ongoing"));
  out.star = Object.fromEntries(Object.entries(out.star || {}).filter(([, v]) => v === 1 || v === 2));
  out.hide = Object.fromEntries(Object.entries(out.hide || {}).filter(([, v]) => v === 1));
  out.of = Object.fromEntries(Object.entries(out.of || {}).map(([id, v]) => [id, [].concat(v).filter(n => out.list.includes(n))]).filter(([, v]) => v.length));
  return out;
}
const shelvesOf = id => shelves.of[id] || [];
// 작품마다 정해진 바탕색 번호 (오리 테마에서 아이콘 뒤 동그란 바탕)
const toneOf = id => [...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 5;
const stOf = id => shelves.st?.[id] || "none";
function setSt(id, v) {
  if (v === "none") delete shelves.st[id]; else shelves.st[id] = v;
}
// 완결 여부, 별표(1 = ☆ 나름, 2 = ★ 극호) — 분류와 따로
const FIN_NAMES = { ongoing: "미완결", done: "완결" }; // 따로 안 정하면 미완결
const STAR_NAMES = { 0: "없음", 1: "☆", 2: "★" };
const finOf = id => shelves.fin?.[id] === "done" ? "done" : "ongoing";
const starOf = id => shelves.star?.[id] || 0;
const isHidden = id => !!shelves.hide?.[id];
function setFin(id, v) { if (v === "done") shelves.fin[id] = "done"; else delete shelves.fin[id]; }
function setStar(id, v) { v = +v; if (!v) delete shelves.star[id]; else shelves.star[id] = v; }
// 예전에 분류로 만들어 둔 완결·미완결·극호·나름을 새 표시로 한 번만 옮김
function migrateShelves() {
  if (shelves.mig >= 1) return false;
  const MOVE = { "완결": ["fin", "done"], "미완결": ["fin", "ongoing"], "나름": ["star", 1], "극호": ["star", 2] };
  for (const [id, names] of Object.entries(shelves.of)) {
    for (const n of names) {
      const m = MOVE[n]; if (!m) continue;
      if (m[0] === "fin" && !shelves.fin[id]) shelves.fin[id] = m[1];
      if (m[0] === "star" && (shelves.star[id] || 0) < m[1]) shelves.star[id] = m[1];
    }
    const keep = names.filter(n => !MOVE[n]);
    if (keep.length) shelves.of[id] = keep; else delete shelves.of[id];
  }
  shelves.list = shelves.list.filter(n => !MOVE[n]);
  shelves.mig = 1;
  saveShelvesLocal();
  return true;
}
let lastWorks = null;
let workQuery = ""; // 작품 목록 검색어 (앱을 다시 열면 비움)

async function pullShelves() {
  try {
    const r = await api("/api/shelves");
    if ((r.shelves?.at || 0) <= (shelves.at || 0) && shelves.at) {
      if ((r.shelves?.at || 0) < shelves.at) pushShelves();
      return migrateShelves(); // 서버와 맞춘 뒤에만 옮김 (오래된 저장본으로 덮어쓰지 않게)
    }
    shelves = normShelves(r.shelves);
    LS.set("nr.shelves", shelves);
    migrateShelves();
    return true;
  } catch { return false; }
}

function saveShelvesLocal() {
  shelves.at = Date.now();
  LS.set("nr.shelves", shelves);
  pushShelves();
}

async function pushShelves() {
  try { await api("/api/shelves", { method: "PUT", body: shelves }); }
  catch (e) { if (!e.offline) toast(e.message); }
}

function openShelfPicker(workId, onDone) {
  const w = (lastWorks || []).find(x => x.id === workId);
  const sel = new Set(shelvesOf(workId));
  let st = stOf(workId), fin = finOf(workId), star = starOf(workId);
  const d = openDialog(`
    <div class="stack">
      <h3>${esc(w?.title || "작품")}</h3>
      <div class="seg" id="stPick">${Object.entries(ST_NAMES).map(([k, n]) => `<button data-st="${k}" class="${st === k ? "on" : ""}">${n}</button>`).join("")}</div>
      <div class="wk-marks"><div class="seg" id="fnPick">${Object.entries(FIN_NAMES).map(([k, n]) => `<button data-fn="${k}" class="${String(fin) === k ? "on" : ""}">${n}</button>`).join("")}</div><div class="seg" id="srPick">${Object.entries(STAR_NAMES).map(([k, n]) => `<button data-sr="${k}" class="${String(star) === k ? "on" : ""}">${n}</button>`).join("")}</div></div>
      <h4 style="margin:6px 0 0">분류</h4>
      <p class="muted" style="margin:0">여러 개 고를 수 있어요.</p>
      <div class="shelf-pick" id="shPick"></div>
      <div class="row"><input id="shNew" placeholder="새 분류 이름 (예: 연재 중)" maxlength="20"><button class="btn" id="shAdd">추가</button></div>
      <div class="row end"><button class="linkbtn" id="shClr" hidden>읽은 기록 지우기</button><span class="grow"></span><button class="btn" id="shHide">${isHidden(workId) ? "다시 보이기" : "목록에서 숨기기"}</button><button class="btn primary" id="shDone">완료</button></div>
    </div>`);
  const draw = () => {
    $("#shPick", d).innerHTML = shelves.list.length
      ? shelves.list.map(n => `<button class="chip ${sel.has(n) ? "on" : ""}" data-s="${esc(n)}">${sel.has(n) ? "✓ " : ""}${esc(n)}</button>`).join("")
      : '<span class="muted">아직 분류가 없어요. 아래에서 만들어 주세요.</span>';
    d.querySelectorAll("[data-s]").forEach(b => b.onclick = () => {
      const n = b.dataset.s;
      sel.has(n) ? sel.delete(n) : sel.add(n);
      draw();
    });
  };
  draw();
  d.querySelectorAll("[data-fn]").forEach(b => b.onclick = () => { fin = b.dataset.fn; d.querySelectorAll("[data-fn]").forEach(x => x.classList.toggle("on", x === b)); });
  d.querySelectorAll("[data-sr]").forEach(b => b.onclick = () => { star = b.dataset.sr; d.querySelectorAll("[data-sr]").forEach(x => x.classList.toggle("on", x === b)); });
  d.querySelectorAll("[data-st]").forEach(b => b.onclick = () => {
    st = b.dataset.st;
    d.querySelectorAll("[data-st]").forEach(x => x.classList.toggle("on", x === b));
  });
  $("#shAdd", d).onclick = () => {
    const name = $("#shNew", d).value.trim();
    if (!name) return;
    if (!shelves.list.includes(name)) shelves.list.push(name);
    sel.add(name);
    $("#shNew", d).value = "";
    draw();
  };
  $("#shNew", d).onkeydown = e => { if (e.key === "Enter") $("#shAdd", d).click(); };
  // 읽은 기록 지우기: 자주 안 쓰니 작품 메뉴 안에만 작게 둠 (회차 하나는 회차 목록에서 길게 누르기)
  dataGet(`work:${workId}`).catch(() => null).then(cached => {
    const ids = (cached?.episodes || []).map(e => e.id), read = new Set(LS.get("nr.read", []));
    if (!ids.some(id => read.has(id) || epProgress(id) != null)) return;
    const b = $("#shClr", d); b.hidden = false;
    b.onclick = () => {
      if (!confirm(`"${w?.title || "이 작품"}"의 모든 회차 읽은 기록(✓·퍼센트·여기까지 읽음)을 지울까요?\n회차 하나만 지우려면 회차 목록에서 그 회차를 길게 누르세요.`)) return;
      clearRead(ids);
      localStorage.removeItem(`nr.lastep.${workId}`);
      b.hidden = true;
      toast("이 작품 읽은 기록을 모두 지웠어요");
    };
  });
  $("#shHide", d).onclick = () => {
    const hide = !isHidden(workId);
    if (hide) shelves.hide[workId] = 1; else delete shelves.hide[workId];
    $("#shDone", d).click();
    toast(hide ? "목록에서 숨겼어요 · 맨 끝 '숨김'에서 볼 수 있어요" : "다시 보이게 했어요");
  };
  $("#shDone", d).onclick = () => {
    const names = shelves.list.filter(n => sel.has(n));
    if (names.length) shelves.of[workId] = names; else delete shelves.of[workId];
    setSt(workId, st); setFin(workId, fin); setStar(workId, star);
    saveShelvesLocal();
    d.close();
    onDone();
  };
}

function openShelfEditor(onDone) {
  // orig: 원래 이름 (이름을 바꿔도 그 분류에 넣어 둔 작품이 따라가게)
  const items = shelves.list.map(n => ({ name: n, orig: n }));
  const d = openDialog(`<div class="stack"><h3>분류 편집</h3><div id="shList"></div>
    <div class="row"><input id="shNew" placeholder="새 분류 이름" maxlength="20"><button class="btn" id="shAdd">추가</button></div>
    <p class="muted" style="margin:0">작품 목록에서 작품 오른쪽 ⋯를 누르면 분류를 정할 수 있어요. 노션은 바뀌지 않아요.</p>
    <div class="row end"><button class="btn" data-close>취소</button><button class="btn primary" id="shSave">저장</button></div></div>`);
  const draw = () => {
    $("#shList", d).innerHTML = items.length ? items.map((it, i) => `
      <div class="shelf-row">
        <input value="${esc(it.name)}" data-i="${i}" maxlength="20" autocomplete="off">
        <button class="icon" data-up="${i}" ${i ? "" : "disabled"} aria-label="위로">↑</button>
        <button class="icon" data-down="${i}" ${i < items.length - 1 ? "" : "disabled"} aria-label="아래로">↓</button>
        <button class="icon" data-del="${i}" aria-label="지우기">✕</button>
      </div>`).join("") : '<p class="muted">아직 분류가 없어요.</p>';
    d.querySelectorAll("#shList input").forEach(inp => inp.oninput = () => { items[inp.dataset.i].name = inp.value; });
    d.querySelectorAll("[data-up]").forEach(b => b.onclick = () => { const i = +b.dataset.up; [items[i - 1], items[i]] = [items[i], items[i - 1]]; draw(); });
    d.querySelectorAll("[data-down]").forEach(b => b.onclick = () => { const i = +b.dataset.down; [items[i + 1], items[i]] = [items[i], items[i + 1]]; draw(); });
    d.querySelectorAll("[data-del]").forEach(b => b.onclick = () => { items.splice(+b.dataset.del, 1); draw(); });
  };
  draw();
  $("#shAdd", d).onclick = () => {
    const n = $("#shNew", d).value.trim();
    if (n && !items.some(it => it.name === n)) items.push({ name: n, orig: null });
    $("#shNew", d).value = "";
    draw();
  };
  $("#shNew", d).onkeydown = e => { if (e.key === "Enter") $("#shAdd", d).click(); };
  $("#shSave", d).onclick = () => {
    const clean = items.map(it => String(it.name).trim().slice(0, 20));
    if (clean.some(n => !n)) return toast("빈 이름이 있어요");
    if (new Set(clean).size !== clean.length) return toast("같은 이름이 두 개 있어요");
    const of = {};
    for (const [id, names] of Object.entries(shelves.of)) {
      const kept = [].concat(names).map(name => items.findIndex(it => it.orig === name)).filter(i => i >= 0).map(i => clean[i]);
      if (kept.length) of[id] = [...new Set(kept)];
    }
    shelves.list = clean;
    shelves.of = of;
    saveShelvesLocal();
    d.close();
    onDone();
  };
}

/* ---------------- 노션에서 새로 불러오기 ----------------
   목록·본문은 저장본을 먼저 보여 주고 뒤에서 조용히 새로 받는다.
   ⟳ 버튼이나 맨 위에서 아래로 당기면 지금 바로 노션에서 다시 받는다.
---------------------------------------------------------- */

let pageRefresh = null;
let refreshing = false;

function setRefresh(fn, btnSel = "#rfBtn") {
  pageRefresh = fn;
  const btn = $(btnSel);
  if (btn) btn.onclick = runRefresh;
}

async function runRefresh() {
  if (!pageRefresh || refreshing) return;
  const fn = pageRefresh;
  refreshing = true;
  document.body.classList.add("refreshing");
  ptrEl().classList.add("spin");
  try { await fn(); }
  catch (e) { toast(e.message || "불러오지 못했어요"); }
  finally {
    refreshing = false;
    document.body.classList.remove("refreshing");
    ptrEl().classList.remove("spin");
  }
}

function ptrEl() {
  let el = $("#ptr");
  if (!el) { el = document.createElement("div"); el.id = "ptr"; el.innerHTML = "<span>⟳</span>"; document.body.appendChild(el); }
  return el;
}

const PTR_GO = 80;
let ptr = null;
document.addEventListener("touchstart", e => {
  if (!pageRefresh || refreshing || window.scrollY > 0 || e.touches.length !== 1) return;
  if (document.body.classList.contains("locked") || document.querySelector("dialog[open], #pinsheet")) return;
  ptr = { y: e.touches[0].clientY, d: 0 };
}, { passive: true });
document.addEventListener("touchmove", e => {
  if (!ptr) return;
  ptr.d = window.scrollY > 0 ? 0 : Math.max(0, e.touches[0].clientY - ptr.y);
  const el = ptrEl();
  const d = Math.min(ptr.d, 130);
  el.style.setProperty("--pull", `${d * 0.6}px`);
  el.style.setProperty("--turn", `${d * 3}deg`);
  el.classList.toggle("pulling", d > 4);
  el.classList.toggle("ready", ptr.d > PTR_GO);
}, { passive: true });
document.addEventListener("touchend", () => {
  if (!ptr) return;
  const go = ptr.d > PTR_GO && window.scrollY <= 0;
  ptr = null;
  const el = ptrEl();
  el.classList.remove("pulling", "ready");
  el.style.removeProperty("--pull");
  el.style.removeProperty("--turn");
  if (go) { navigator.vibrate?.(15); runRefresh(); }
});

/* ---------------- 시작 ---------------- */

applyLook();
document.addEventListener("click", e => { if (!e.target.closest("#bubble") && !e.target.closest("#art")) hideBubble(); });
if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
  // 새 버전이 올라오면 바로 새로 열어서 옛 화면이 남지 않게 (듣는 중이면 멈춘 뒤에)
  const hadController = Boolean(navigator.serviceWorker.controller);
  let updateReady = false;
  const reloadIfIdle = () => { if (updateReady && !isPlaying() && !document.querySelector("dialog[open]")) location.reload(); };
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadController) { updateReady = true; reloadIfIdle(); } });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    navigator.serviceWorker.getRegistration().then(r => r?.update()).catch(() => {});
    reloadIfIdle();
  });
  window.addEventListener("hashchange", reloadIfIdle);
}
// 예전 방식(회차 전체 음성) 저장본은 더 안 씀
caches.delete("nr-audio").catch(() => {});

showLock().then(async () => {
  route();
  // 다른 기기에서 읽은 기록을 받아 오고, 목록 화면이면 다시 그린다
  pullMarks();
  pullPresets();
  await pullProgress();
  if (!location.hash.startsWith("#/ep/") && cfg.apiBase) route();
});

/* ---------- 확대 막기 ----------
   viewport의 user-scalable=no를 무시하는 브라우저(아이폰 Safari 등)를 위해
   두 손가락 확대와 Ctrl+휠 확대를 직접 막는다(두 번 탭 확대는 CSS touch-action으로). 글자 크기는 설정에서 바꾼다.
-------------------------------- */
document.addEventListener("gesturestart", e => e.preventDefault(), { passive: false });
document.addEventListener("touchmove", e => { if (e.touches.length > 1 || (e.scale && e.scale !== 1)) e.preventDefault(); }, { passive: false });
document.addEventListener("wheel", e => { if (e.ctrlKey) e.preventDefault(); }, { passive: false });
