// 우리집 웹 화면. 앱(NativeBridge)이 집 서버(HA)와 구글 홈 연결을 맡고, 여기서는 화면과 판단을 맡는다.
// 규칙: 집 서버가 연결돼 있고 그 기기가 살아 있으면 집 서버(로컬), 아니면 구글 홈.
// 명령을 보내면 8초 동안 목표 상태를 먼저 보여 주고(pending), 기기 값이 따라오면 확정한다.
"use strict";

const WEB_VERSION = "1.97";
const NEED_BRIDGE = 1;
const C = window.CONFIG;
const N = window.NativeBridge || null;
const $ = (id) => document.getElementById(id);
const byId = Object.fromEntries(C.tiles.map((t) => [t.id, t]));

// ---------- 상태 ----------
const S = {
  ha: { status: N ? "CONNECTING" : "NO_BRIDGE", error: null, attempts: 0, lastConnected: 0, url: "", states: {} },
  google: { permission: null, error: null, readAt: 0, devices: [] },
  overrides: {}, // id -> {on, until, start, src, batch}
  room: "fav", // fav(즐겨찾기) / on(켜진 기기) / 전체 / 방 이름
  info: { bridge: 0, app: "?", network: "?" },
};
const pending = {}; // reqId -> resolve
let reqSeq = 0;

// ---------- 이 폰의 화면 설정(localStorage, 공개 저장소에 올라가지 않음) ----------
const P = Object.assign({
  fav: ["geone", "geokeo", "tidong", "byeokdong", "tv", "ac_living", "light_anbang", "ac_anbang"],
  fit: true, idleMin: 0, outVacuum: false, view: "fav",
  roomNames: {}, roomColors: {},
}, JSON.parse(localStorage.getItem("prefs") || "{}"));

// ---------- 방 이름·색 (방 이름을 길게 눌러 바꾼다) ----------
const ROOM_DEFAULT = { 거실: "#4f8cff", 주방: "#ff8a3d", 안방: "#b07cff", 윤수방: "#4cc38a", 컴퓨터방: "#ff6b8b" };
const PALETTE = ["#4f8cff", "#36b9d6", "#4cc38a", "#a3c84a", "#e6c84a", "#ff8a3d", "#ff6b8b", "#e05a5a", "#b07cff", "#8a8a8a"];
function roomName(r) { return P.roomNames[r] || r; }
function roomColor(r) { return P.roomColors[r] || ROOM_DEFAULT[r] || "#8a8a8a"; }
// 색을 어두운 바탕(#262626)에 a 만큼 섞은 흐린 색
function tint(hex, a) {
  const n = parseInt(hex.slice(1), 16), base = [0x26, 0x26, 0x26];
  return "rgb(" + [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c, i) => Math.round(base[i] + (c - base[i]) * a)).join(",") + ")";
}
function openRoomEdit(r) {
  let color = roomColor(r);
  openStatic((body) => {
    body.append(el("h2", "", `방 설정: ${roomName(r)}`));
    body.append(el("div", "note", "이름"));
    const inp = el("input"); inp.type = "text"; inp.value = roomName(r); inp.maxLength = 12;
    body.append(inp);
    body.append(el("div", "note", "색 (이 방 기기 버튼의 바탕이 이 색으로 흐리게 바뀝니다)"));
    const sw = el("div", "swatches");
    const paint = () => sw.querySelectorAll("button").forEach((b) => b.classList.toggle("sel", b.dataset.c === color));
    for (const c of PALETTE) {
      const b = el("button", "swatch"); b.dataset.c = c; b.style.background = c;
      b.onclick = () => { color = c; paint(); };
      sw.append(b);
    }
    body.append(sw); paint();
    body.append(row(
      btn("저장", "primary", () => {
        const name = inp.value.trim();
        if (name && name !== r) P.roomNames[r] = name; else delete P.roomNames[r];
        if (color !== ROOM_DEFAULT[r]) P.roomColors[r] = color; else delete P.roomColors[r];
        savePrefs(); closeDetail(); buildRooms(); buildGrid(); paintTiles();
        toast(`✅ ${roomName(r)}: 저장했습니다`);
      }),
      btn("처음대로", "outline", () => { inp.value = r; color = ROOM_DEFAULT[r] || "#8a8a8a"; paint(); }),
      btn("닫기", "ghost", closeDetail)));
  });
}
P.fav = P.fav.filter((id) => byId[id]);
S.room = P.view;
// 1.96: 대기 화면 기본을 10초로 (한 번만 바꾸고, 그 뒤로는 설정에서 고른 값을 따른다)
if (!P.idle10) { P.idleMin = 1 / 6; P.idle10 = true; savePrefs(); }
function savePrefs() { localStorage.setItem("prefs", JSON.stringify(P)); }

// ---------- 앱과 주고받기 ----------
window.__native = (event, data) => {
  if (event === "net") { S.info.network = data.network; return; }
  if (event === "ha") S.ha = data;
  else if (event === "google") S.google = data;
  else if (event === "result") { const r = pending[data.reqId]; delete pending[data.reqId]; if (r) r(data); }
  else if (event === "message") toast(data.text);
  else if (event === "resume") { S.info.network = data.network; backToApp(); checkUpdate(); }
  update();
};

function native(fn, ...args) {
  return new Promise((resolve) => {
    const reqId = "r" + ++reqSeq;
    pending[reqId] = resolve;
    try { N[fn](reqId, ...args); } catch (e) { delete pending[reqId]; resolve({ ok: false, error: String(e.message || e) }); }
  });
}
const haCall = (domain, service, entity, data = {}) => native("haCall", domain, service, entity, JSON.stringify(data));
const googleCmd = (deviceId, action) => native("googleCommand", deviceId, action);

// ---------- 구글 기기 찾기 ----------
function googleDevice(t) {
  const devs = S.google.devices || [];
  if (t.google) {
    const room = t.googleRoom || t.room;
    const exact = devs.find((d) => d.name === t.google && d.room === room);
    if (exact) return exact;
    const same = devs.filter((d) => d.name === t.google);
    if (same.length === 1) return same[0];
  }
  if (t.kind === "DEHUMIDIFIER") {
    // 구글 홈 이름을 모를 때: 같은 방에서 습도 기능이 있는 기기 하나
    const h = devs.filter((d) => d.room === t.room && d.hum);
    if (h.length === 1) return h[0];
    const n = devs.filter((d) => d.room === t.room && /제습|dehumid/i.test(d.name));
    if (n.length === 1) return n[0];
  }
  if (t.kind === "VACUUM") {
    const v = devs.filter((d) => (d.types || []).includes("RoboticVacuumCleanerDevice"));
    return v.length === 1 ? v[0] : null;
  }
  return null;
}

function googleState(t) {
  const d = googleDevice(t);
  if (!d || !d.online) return null;
  if (t.kind === "VACUUM") {
    if (!d.vac) return null;
    const on = d.vac.op === 1;
    return { on, online: true, source: "GOOGLE", detail: VAC_OP[d.vac.op] || (on ? "청소 중" : "대기") };
  }
  if (t.kind === "AC" && d.thermo) {
    const th = d.thermo;
    const on = typeof d.on === "boolean" ? d.on : th.mode != null && th.mode !== "off";
    // 모드 목록: 기기가 알려준 동작 방식(seq)으로 난방 포함 여부를 정한다
    const heat = /Heating|Reheat/.test(th.seq || "") && !/^Cooling/.test(th.seq || "");
    const modes = heat ? ["cool", "heat", "dry", "fan_only", "auto"] : ["cool", "dry", "fan_only", "auto"];
    const ac = { mode: on ? th.mode : "off", target: th.target, current: th.current, modes,
      min: th.min ?? 18, max: th.max ?? 30, step: 1, via: "GOOGLE" };
    const detail = on ? `${modeKo(ac.mode)} ${ac.target != null ? fmt(ac.target) + "°" : ""}`.trim()
      : "꺼짐" + (ac.current != null ? ` · 실내 ${fmt(ac.current)}°` : "");
    return { on, online: true, source: "GOOGLE", detail, ac };
  }
  if (t.kind === "DEHUMIDIFIER" && d.hum) {
    const h = d.hum, on = d.on === true;
    const dh = { target: h.target, current: h.current, mode: null, modes: [], min: h.min ?? 30, max: h.max ?? 70,
      via: "GOOGLE", canSet: h.canSet };
    return { on, online: true, source: "GOOGLE", dh,
      detail: [on ? "켜짐" : "꺼짐", h.current != null ? `현재 ${Math.round(h.current)}%` : null].filter(Boolean).join(" · ") };
  }
  if (typeof d.on !== "boolean") return null;
  return { on: d.on, online: true, source: "GOOGLE", detail: d.on ? "켜짐" : "꺼짐" };
}
const VAC_OP = { 0: "정지", 1: "청소 중", 2: "일시정지", 3: "오류", 64: "복귀 중", 65: "충전 중", 66: "충전대" };

// ---------- 상태 합치기 ----------
function haUsable(t) {
  if (S.ha.status !== "CONNECTED" || !t.ha) return null;
  const s = S.ha.states[t.ha];
  return s && !["unavailable", "unknown"].includes(s.state) ? s : null;
}

function fromHa(t, s) {
  const a = s.attributes || {}, st = s.state;
  switch (t.kind) {
    case "AC": {
      const on = st !== "off";
      const ac = { mode: st, target: a.temperature ?? null, current: a.current_temperature ?? null, modes: a.hvac_modes || [],
        min: a.min_temp ?? 18, max: a.max_temp ?? 30, step: a.target_temp_step ?? 1 };
      const detail = on ? `${modeKo(st)} ${ac.target != null ? fmt(ac.target) + "°" : ""}`.trim()
        : "꺼짐" + (ac.current != null ? ` · 실내 ${fmt(ac.current)}°` : "");
      return { on, online: true, source: "HA", detail, ac };
    }
    case "DEHUMIDIFIER": {
      const on = st === "on";
      const dh = { target: a.humidity ?? null, current: a.current_humidity ?? null, mode: a.mode || null,
        modes: a.available_modes || [], min: a.min_humidity ?? 30, max: a.max_humidity ?? 70 };
      return { on, online: true, source: "HA", detail: [on ? "켜짐" : "꺼짐", dh.current != null ? `현재 ${dh.current}%` : null].filter(Boolean).join(" · "), dh };
    }
    case "VACUUM": {
      const b = t.haBattery && S.ha.states[t.haBattery] ? Math.round(parseFloat(S.ha.states[t.haBattery].state)) : null;
      const battery = Number.isFinite(b) ? b : null;
      const vac = { state: st, battery, fan: a.fan_speed || null, fans: a.fan_speed_list || [] };
      return { on: st === "cleaning", online: true, source: "HA", detail: [vacKo(st), battery != null ? battery + "%" : null].filter(Boolean).join(" · "), vac };
    }
    default:
      return { on: st === "on", online: true, source: "HA", detail: st === "on" ? "켜짐" : "꺼짐" };
  }
}

function rawState(t) {
  const h = haUsable(t);
  return h ? fromHa(t, h) : googleState(t);
}

function tileState(t) {
  const base = rawState(t) || { on: null, online: false, source: null, detail: "연결 안 됨" };
  const ov = S.overrides[t.id];
  if (ov && ov.until > Date.now() && base.on !== ov.on) {
    const detail = t.kind === "VACUUM" ? (ov.on ? "청소 시작 중…" : "복귀 명령 중…") : ov.on ? "켜는 중…" : "끄는 중…";
    return { ...base, on: ov.on, pending: true, detail };
  }
  return base;
}

// 기기 값이 목표에 도달했거나(성공) 시간이 지난(응답 없음) override 를 치우고 결과를 알린다
function settleOverrides() {
  const now = Date.now();
  for (const [id, o] of Object.entries(S.overrides)) {
    const t = byId[id];
    const cur = rawState(t);
    const ok = cur && cur.on === o.on;
    if (!ok && o.until > now) continue;
    delete S.overrides[id];
    const via = o.src === "HA" ? "로컬" : "구글";
    if (o.batch) batchResult(o.batch, nameOf(t), ok);
    else if (ok) {
      const what = t.kind === "VACUUM" ? (o.on ? "청소 시작" : "복귀 시작") : o.on ? "켜짐" : "꺼짐";
      toast(`✅ ${nameOf(t)} ${what} (${via}, ${((now - o.start) / 1000).toFixed(1)}초)`);
    } else toast(`⚠️ ${nameOf(t)}: 명령은 보냈지만 8초 안에 상태가 바뀌지 않았습니다 (${via})`);
  }
}

// ---------- 명령 ----------
async function setPower(id, on, batch = null) {
  const t = byId[id];
  const src = tileState(t).source;
  if (!src) {
    if (batch) batchResult(batch, nameOf(t), false);
    else toast(`❌ ${nameOf(t)}: 지금 제어할 경로가 없습니다 (집 서버·구글 홈 모두 연결 안 됨)`);
    return;
  }
  const now = Date.now();
  S.overrides[id] = { on, until: now + 8000, start: now, src, batch };
  update();
  let r;
  if (src === "HA") {
    if (t.kind === "VACUUM") r = await haCall("vacuum", on ? "start" : "return_to_base", t.ha);
    else {
      const domain = { AC: "climate", DEHUMIDIFIER: "humidifier" }[t.kind] || t.ha.split(".")[0];
      r = await haCall(domain, on ? "turn_on" : "turn_off", t.ha);
    }
  } else {
    const d = googleDevice(t);
    r = d ? await googleCmd(d.id, t.kind === "VACUUM" ? (on ? "vac_start" : "vac_home") : on ? "on" : "off")
      : { ok: false, error: "구글 홈에서 기기를 찾을 수 없음" };
  }
  if (!r.ok) {
    delete S.overrides[id];
    if (batch) batchResult(batch, nameOf(t), false);
    else toast(`❌ ${nameOf(t)} 제어 실패: ${r.error}`);
    update();
  }
}

function allLightsOff() {
  const targets = C.tiles.filter((t) => t.kind === "LIGHT" && tileState(t).on === true).map((t) => t.id);
  if (!targets.length) return toast("켜진 조명이 없습니다");
  const b = { label: "일괄소등", total: targets.length, ok: [], fail: [] };
  b.undo = () => { const r = { label: "되돌리기", total: targets.length, ok: [], fail: [] }; targets.forEach((id) => setPower(id, true, r)); };
  toast(`일괄소등: 조명 ${targets.length}개에 끄기 명령을 보냈습니다…`);
  targets.forEach((id) => setPower(id, false, b));
}

function batchResult(b, who, ok) {
  (ok ? b.ok : b.fail).push(who);
  if (b.ok.length + b.fail.length !== b.total) return;
  toast(b.fail.length ? `⚠️ ${b.label}: ${b.ok.length}개 완료, ${b.fail.length}개 응답 없음/실패 (${b.fail.join(", ")})`
    : `✅ ${b.label}: ${b.total}개 모두 완료`, b.undo);
}

// 에어컨 온도·모드: 지금 경로(집 서버/구글 홈)로 보낸다
async function acSet(id, what, kind, value) {
  const t = byId[id], s = tileState(t);
  if (s.source === "HA") {
    return kind === "temp" ? haSet(id, "climate", "set_temperature", { temperature: value }, what)
      : haSet(id, "climate", "set_hvac_mode", { hvac_mode: value }, what);
  }
  if (S.info.bridge < 2) return toast(`❌ 구글 홈으로 온도·모드를 바꾸려면 앱 1.1 이상이 필요합니다 (지금 ${S.info.app})`);
  const d = googleDevice(t);
  if (!d) return toast(`❌ ${nameOf(t)}: 구글 홈에서 기기를 찾을 수 없음`);
  const r = await googleCmd(d.id, kind === "temp" ? `thermo_temp:${value}` : `thermo_mode:${value}`);
  toast(r.ok ? `✅ ${nameOf(t)} ${what} 설정 완료 (구글)` : `❌ ${nameOf(t)} ${what} 실패 (구글): ${r.error}`);
}

// 제습기 목표 습도: 지금 경로로 보낸다
async function humSet(id, value) {
  const t = byId[id], s = tileState(t), what = `목표 습도 ${value}%`;
  if (s.source === "HA") return haSet(id, "humidifier", "set_humidity", { humidity: value }, what);
  if (S.info.bridge < 3) return toast(`❌ 구글 홈으로 습도를 바꾸려면 앱 1.2 이상이 필요합니다 (지금 ${S.info.app})`);
  const d = googleDevice(t);
  if (!d) return toast(`❌ ${nameOf(t)}: 구글 홈에서 기기를 찾을 수 없음`);
  const r = await googleCmd(d.id, `hum_set:${value}`);
  toast(r.ok ? `✅ ${nameOf(t)} ${what} 설정 완료 (구글)` : `❌ ${nameOf(t)} ${what} 실패 (구글): ${r.error}`);
}

// TV 리모컨: 집 서버(삼성 TV 직접)가 되면 그쪽 키, 아니면 구글 홈 명령
const TV_KEYS = { up: "KEY_UP", down: "KEY_DOWN", left: "KEY_LEFT", right: "KEY_RIGHT", ok: "KEY_ENTER", back: "KEY_RETURN",
  home: "KEY_HOME", vol_up: "KEY_VOLUP", vol_down: "KEY_VOLDOWN", mute: "KEY_MUTE", ch_up: "KEY_CHUP", ch_down: "KEY_CHDOWN",
  source: "KEY_SOURCE", play: "KEY_PLAY", pause: "KEY_PAUSE" };
const TV_GOOGLE = { vol_up: "tv_vol_up", vol_down: "tv_vol_down", ch_up: "tv_ch_up", ch_down: "tv_ch_down", play: "tv_play",
  pause: "tv_pause", source: "tv_input_next" };
const TV_KO = { up: "위", down: "아래", left: "왼쪽", right: "오른쪽", ok: "확인", back: "뒤로", home: "홈", vol_up: "음량 ＋",
  vol_down: "음량 －", mute: "음소거", ch_up: "채널 ＋", ch_down: "채널 －", source: "입력 전환", play: "재생", pause: "일시정지" };
function tvRemotePath(t) {
  const r = t.haRemote && S.ha.status === "CONNECTED" && S.ha.states[t.haRemote];
  if (r && !["unavailable", "unknown"].includes(r.state)) return "HA";
  const d = googleDevice(t);
  return d && d.online && d.tv && S.info.bridge >= 4 ? "GOOGLE" : null;
}
async function tvKey(id, key) {
  const t = byId[id], path = tvRemotePath(t), what = TV_KO[key];
  let r;
  if (path === "HA") r = await haCall("remote", "send_command", t.haRemote, { command: TV_KEYS[key] });
  else if (path === "GOOGLE" && TV_GOOGLE[key]) r = await googleCmd(googleDevice(t).id, TV_GOOGLE[key]);
  else return toast(`❌ TV ${what}: 지금 이 버튼을 보낼 경로가 없습니다` + (path === "GOOGLE" ? " (방향키·홈·뒤로·음소거는 집 Wi-Fi에서만 됩니다)" : ""));
  // 리모컨은 자주 누르니 성공은 짧게, 실패만 자세히
  toast(r.ok ? `✅ TV ${what} (${path === "HA" ? "로컬" : "구글"})` : `❌ TV ${what} 실패: ${r.error}`);
}
function paintTvRemote(body, t) {
  const path = tvRemotePath(t), d = googleDevice(t), g = (d && d.tv) || {};
  const ok = (k) => path === "HA" || (path === "GOOGLE" && TV_GOOGLE[k] &&
    ({ vol_up: g.hasVol, vol_down: g.hasVol, ch_up: g.hasCh, ch_down: g.hasCh, play: g.hasPlay, pause: g.hasPlay, source: g.hasInput })[k]);
  const k = (key, cls = "outline", text = TV_KO[key]) => { const b = btn(text, cls + " key", () => tvKey(t.id, key)); if (!ok(key)) b.disabled = true; return b; };
  body.append(el("div", "label", "리모컨" + (path === "HA" ? " (집 서버, 로컬)" : path === "GOOGLE" ? " (구글 홈)" : "")));
  if (!path) {
    body.append(el("p", "note", S.info.bridge < 4 && d && d.online ? "구글 홈으로 리모컨을 쓰려면 앱 1.3 이상을 설치해 주세요."
      : "TV가 꺼져 있거나 연결된 경로가 없습니다. TV를 켠 뒤 다시 열어 주세요."));
    return;
  }
  const pad = el("div", "dpad");
  [["", null], ["up", "▲"], ["", null], ["left", "◀"], ["ok", "확인"], ["right", "▶"], ["", null], ["down", "▼"], ["", null]]
    .forEach(([key, txt]) => pad.append(key ? k(key, key === "ok" ? "primary" : "outline", txt) : el("span", "")));
  const remote = el("div", "remote"), keys = el("div", "remote-keys");
  remote.append(pad, keys);
  body.append(remote);
  keys.append(row(k("back", "outline", "↩ 뒤로"), k("home", "outline", "⌂ 홈"), k("source", "outline", "입력")));
  keys.append(row(el("span", "note", "음량"), k("vol_down", "outline", "－"), k("vol_up", "outline", "＋"), k("mute", "outline", "음소거"),
    path === "GOOGLE" && g.vol != null ? el("span", "note", `${g.vol}`) : null));
  keys.append(row(el("span", "note", "채널"), k("ch_down", "outline", "－"), k("ch_up", "outline", "＋"),
    k("play", "outline", "▶ 재생"), k("pause", "outline", "❚❚")));
  if (path === "GOOGLE") body.append(el("p", "note", "구글 홈 경로에서는 방향키·확인·뒤로·홈·음소거가 안 됩니다. 집 Wi-Fi에서는 모든 버튼이 됩니다."));
}

async function haSet(id, domain, service, data, what, done = "설정 완료") {
  const t = byId[id];
  const r = await haCall(domain, service, t.ha, data);
  toast(r.ok ? `✅ ${nameOf(t)} ${what} ${done}` : `❌ ${nameOf(t)} ${what} 실패: ${r.error}`);
}

// ---------- 화면: 타일 ----------
const tileEls = {};
let gridKey = "";
function viewTiles() {
  if (S.room === "fav") return P.fav.map((id) => byId[id]).filter(Boolean);
  if (S.room === "on") return C.tiles.filter((t) => tileState(t).on === true || S.overrides[t.id]);
  return C.tiles.filter((t) => S.room === "전체" || t.room === S.room);
}
function buildGrid() {
  const g = $("grid");
  g.innerHTML = "";
  for (const k of Object.keys(tileEls)) delete tileEls[k];
  const list = viewTiles();
  gridKey = list.map((t) => t.id).join(",");
  const flat = S.room === "fav" || S.room === "on";
  if (!list.length) {
    g.append(el("div", "empty", S.room === "fav" ? "즐겨찾기가 없습니다. 기기를 길게 눌러 ★를 누르거나, 설정 → 즐겨찾기에서 고르세요."
      : S.room === "on" ? "✓ 켜진 조명·가전이 없습니다." : "기기가 없습니다."));
  }
  let lastRoom = null;
  for (const t of list) {
    if (S.room === "전체" && t.room !== lastRoom) { const h = el("div", "room-h", roomName(t.room)); h.style.color = roomColor(t.room); g.append(h); lastRoom = t.room; }
    const e = el("div", "tile");
    e.style.setProperty("--tint", tint(roomColor(t.room), 0.22));
    e.style.setProperty("--tint-dead", tint(roomColor(t.room), 0.08));
    e.innerHTML = `<div class="name"></div><div class="detail"></div><div class="badge"></div>`;
    e.querySelector(".name").textContent = flat ? nameOf(t) : t.label in { 조명: 1, 에어컨: 1, 제습기: 1 } && t.room !== "거실" ? `${roomName(t.room)} ${t.label}` : t.label;
    onPress(e, () => { const s = tileState(t); setPower(t.id, !(s.on ?? false)); }, () => openDetail(t.id));
    tileEls[t.id] = e;
    g.append(e);
  }
  buildViewTools();
  paintWeatherCard();
  applyFit();
}
// "켜진 기기" 화면은 목록이 바뀌면 다시 그린다(명령 중인 기기는 끝날 때까지 남겨 둔다)
function refreshOnView() {
  if (S.room === "on" && viewTiles().map((t) => t.id).join(",") !== gridKey) buildGrid();
}
function buildViewTools() {
  const box = $("view-tools");
  box.innerHTML = "";
  if (S.room !== "on") return;
  const on = C.tiles.filter((t) => tileState(t).on === true);
  if (!on.length) return;
  box.append(row(
    btn(`모두 끄기 (${on.length})`, "danger", () => offBatch(on.map((t) => t.id), "모두 끄기")),
    on.some((t) => t.kind === "LIGHT") ? btn("조명만 끄기", "outline", allLightsOff) : null));
}
function offBatch(ids, label) {
  if (!ids.length) return toast("켜진 기기가 없습니다");
  const b = { label, total: ids.length, ok: [], fail: [] };
  b.undo = () => { const r = { label: "되돌리기", total: ids.length, ok: [], fail: [] }; ids.forEach((id) => setPower(id, true, r)); };
  toast(`${label}: ${ids.length}개에 끄기 명령을 보냈습니다…`);
  ids.forEach((id) => setPower(id, false, b));
}

// 즐겨찾기·켜진 기기 화면에서 "화면에 맞추기"가 켜져 있으면 스크롤 없이 한 화면에 들어가게 버튼 크기를 정한다
function applyFit() {
  const g = $("grid");
  const tiles = [...g.querySelectorAll(".tile")];
  const on = P.fit && (S.room === "fav" || S.room === "on") && tiles.length > 0;
  g.classList.toggle("fit", on);
  if (!on) { g.style.gridTemplateColumns = ""; g.style.removeProperty("--th"); g.style.removeProperty("--ts"); return; }
  const gap = 10, W = g.clientWidth, H = window.innerHeight - g.getBoundingClientRect().top - 12, n = tiles.length;
  let best = null;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const w = (W - gap * (cols - 1)) / cols, h = (H - gap * (rows - 1)) / rows;
    if (w < 64) break;
    const th = Math.min(h, w * 0.95, 170);
    const score = Math.min(w, th * 1.4) - (th < 48 ? 1000 : 0);
    if (!best || score > best.score) best = { cols, th, score };
  }
  g.style.gridTemplateColumns = `repeat(${best.cols}, 1fr)`;
  g.style.setProperty("--th", Math.max(40, Math.floor(best.th)) + "px");
  g.style.setProperty("--ts", Math.max(0.6, Math.min(1.3, best.th / 110)).toFixed(2));
}
window.addEventListener("resize", () => applyFit());

function paintTiles() {
  for (const [id, e] of Object.entries(tileEls)) {
    if (!e.isConnected) continue;
    const t = byId[id], s = tileState(t);
    e.className = "tile" + (!s.online ? " dead" : s.on ? " on" : "") + (t.kind === "AC" ? " sky" : ["DEHUMIDIFIER", "PURIFIER", "VACUUM"].includes(t.kind) ? " mint" : "") + (s.pending ? " pending" : "") + (S.room !== "fav" && P.fav.includes(id) ? " fav" : "");
    setText(e.querySelector(".detail"), s.detail || "…");
    setText(e.querySelector(".badge"), s.source === "HA" ? "로컬" : s.source === "GOOGLE" ? "구글" : "");
  }
}

function buildRooms() {
  const nav = $("rooms");
  nav.innerHTML = "";
  for (const [r, label] of [["fav", "★ 즐겨찾기"], ["on", "켜짐"], ["전체", "전체"], ...C.rooms.map((x) => [x, roomName(x)])]) {
    const isRoom = C.rooms.includes(r);
    const b = el("button", "chip" + (S.room === r ? " on" : "") + (r === "on" ? " oncount" : ""), label);
    const go = () => { S.room = r; P.view = r; savePrefs(); buildRooms(); buildGrid(); paintTiles(); };
    if (isRoom) {
      b.style.setProperty("--rc", roomColor(r));
      b.classList.add("room");
      onPress(b, go, () => openRoomEdit(r));
    } else b.onclick = go;
    nav.append(b);
  }
}
function paintRooms() {
  const n = C.tiles.filter((t) => tileState(t).on === true).length;
  const b = document.querySelector("#rooms .oncount");
  setText(b, n ? `켜짐 ${n}` : "켜짐 0");
  if (b) b.classList.toggle("lit", n > 0);
}

// 짧게 누르면 tap, 0.5초 이상이면 long
function onPress(e, tap, long) {
  let timer = null, fired = false, sx = 0, sy = 0;
  e.addEventListener("pointerdown", (ev) => { fired = false; sx = ev.clientX; sy = ev.clientY; timer = setTimeout(() => { fired = true; long(); }, 500); });
  e.addEventListener("pointermove", (ev) => { if (Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 12) clearTimeout(timer); });
  e.addEventListener("pointerup", () => { clearTimeout(timer); if (!fired) tap(); });
  e.addEventListener("pointercancel", () => clearTimeout(timer));
  e.addEventListener("contextmenu", (ev) => ev.preventDefault());
}

// ---------- 화면: 상단 배너 ----------
function paintBanners() {
  const out = [];
  const g = S.google;
  if (!N) out.push(["이 화면은 '우리집' 앱 안에서 열어야 기기를 제어할 수 있습니다.", null]);
  else {
    if (S.info.bridge < NEED_BRIDGE) out.push(["앱이 오래됐습니다. 새 앱을 설치해 주세요.", null]);
    if (g.permission && g.permission !== "GRANTED") out.push(["구글 홈 권한이 필요합니다.", ["권한 요청", () => N.googlePermission()]]);
    if (g.error) out.push(["구글 홈: " + g.error, ["다시 읽기", refreshGoogle]]);
    const st = S.ha.status;
    if (st === "NO_TOKEN") out.push(["집 서버 토큰이 설정되지 않았습니다. 집 밖에서는 구글 홈으로 제어합니다.", ["설정", openSettings]]);
    else if (st === "AUTH_FAILED") out.push(["집 서버 토큰이 맞지 않습니다.", ["설정", openSettings]]);
  }
  paintHaDot();
  const key = JSON.stringify(out.map((o) => o[0]));
  const box = $("banners");
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.innerHTML = "";
  requestAnimationFrame(() => applyFit());
  for (const [text, act] of out) {
    const b = el("div", "banner");
    b.append(el("span", "", text));
    if (act) { const btn = el("button", "ghost", act[0]); btn.onclick = act[1]; b.append(btn); }
    box.append(b);
  }
}

// 집 서버에 닿지 않을 때는 배너 대신 '설정' 버튼에 작은 점만 찍는다(화면이 흔들리지 않게).
// 재연결 시도 중(CONNECTING)에는 직전 상태를 그대로 둔다.
let haDotOn = false;
function paintHaDot() {
  const st = S.ha.status;
  if (st === "CONNECTED" || st === "NO_TOKEN" || st === "AUTH_FAILED" || !N) haDotOn = false;
  else if (st === "UNREACHABLE" || st === "ERROR") haDotOn = true;
  const b = $("open-settings");
  b.classList.toggle("ha-off", haDotOn);
  b.title = haDotOn ? "집 서버에 닿지 않음 — 구글 홈으로 제어 중" : "설정";
}

// ---------- 화면: 상세 ----------
let detailId = null, detailKey = "";
function openDetail(id) { detailId = id; detailKey = ""; $("dialog").classList.remove("hidden"); paintDetail(); }
function closeDetail() { detailId = null; $("dialog").classList.add("hidden"); }
// 한 번 그리고 마는 창(외출, 날씨)
function openStatic(render) {
  detailId = null;
  wxOpenAt = 0;
  const body = $("dialog-body");
  body.innerHTML = "";
  body.classList.remove("wide");
  render(body);
  $("dialog").classList.remove("hidden");
  markScroll(body);
}
// 내용이 창보다 길면 아래쪽에 "더 있음" 그림자를 보여 준다(스크롤바와 함께)
function markScroll(box) {
  requestAnimationFrame(() => {
    const more = box.scrollHeight - box.clientHeight - box.scrollTop > 4;
    box.classList.toggle("more", more);
    box.classList.toggle("scrolly", box.scrollHeight > box.clientHeight + 4);
  });
}
$("dialog-body").addEventListener("scroll", (e) => markScroll(e.currentTarget));
window.addEventListener("resize", () => markScroll($("dialog-body")));
function dialogOpen() { return !$("dialog").classList.contains("hidden"); }
$("dialog").addEventListener("click", (e) => { if (e.target.id === "dialog") closeDetail(); });

function paintDetail() {
  if (!detailId) return;
  const t = byId[detailId], s = tileState(t);
  const key = JSON.stringify(s);
  if (key === detailKey) return;
  detailKey = key;
  const body = $("dialog-body");
  body.innerHTML = "";
  // 왼쪽(가로 화면): 이름·상태·켜기/끄기·닫기, 오른쪽: 세부 조작
  const L = el("div", "d-info"), R = el("div", "d-ctl"), wrap = el("div", "d-wrap");
  L.append(el("h2", "", nameOf(t)));
  L.append(el("div", "", `상태: ${s.detail || "?"}  ·  경로: ${s.source === "HA" ? "집 서버(로컬)" : s.source === "GOOGLE" ? "구글 홈" : "없음"}`));
  const vac = t.kind === "VACUUM";
  const fav = P.fav.includes(t.id);
  L.append(row(btn(vac ? "청소 시작" : "켜기", "primary", () => setPower(t.id, true)), btn(vac ? "충전대로" : "끄기", "outline", () => setPower(t.id, false)),
    chip(fav ? "★ 즐겨찾기" : "☆ 즐겨찾기", fav, () => toggleFav(t.id))));

  if (t.kind === "TV") paintTvRemote(R, t);
  if (s.ac) {
    const ac = s.ac;
    R.append(el("div", "label", "희망 온도"));
    R.append(row(
      btn("－", "outline", () => { if (ac.target == null) return; const v = Math.max(ac.min, ac.target - ac.step); acSet(t.id, `희망 온도 ${fmt(v)}°`, "temp", v); }),
      el("span", "big", ac.target != null ? fmt(ac.target) + "°" : "-"),
      btn("＋", "outline", () => { if (ac.target == null) return; const v = Math.min(ac.max, ac.target + ac.step); acSet(t.id, `희망 온도 ${fmt(v)}°`, "temp", v); }),
      ac.current != null ? el("span", "note", `실내 ${fmt(ac.current)}°`) : null));
    R.append(el("div", "label", "모드"));
    R.append(row(...ac.modes.filter((m) => m !== "off").map((m) =>
      chip(modeKo(m), ac.mode === m, () => acSet(t.id, `모드 ${modeKo(m)}`, "mode", m)))));
  }
  if (s.dh) {
    const dh = s.dh;
    R.append(el("div", "label", "목표 습도"));
    R.append(row(
      btn("－", "outline", () => dh.target != null && humSet(t.id, Math.max(dh.min, dh.target - 5))),
      el("span", "big", dh.target != null ? dh.target + "%" : "-"),
      btn("＋", "outline", () => dh.target != null && humSet(t.id, Math.min(dh.max, dh.target + 5))),
      dh.current != null ? el("span", "note", `현재 ${dh.current}%`) : null));
    if (dh.modes.length) {
      R.append(el("div", "label", "모드"));
      R.append(row(...dh.modes.map((m) => chip(m, dh.mode === m, () => haSet(t.id, "humidifier", "set_mode", { mode: m }, `모드 ${m}`)))));
    }
  }
  if (s.vac) {
    const v = s.vac;
    R.append(row(
      btn("일시정지", "outline", () => haSet(t.id, "vacuum", "pause", {}, "일시정지", "명령 보냄")),
      btn("위치 알림", "outline", () => haSet(t.id, "vacuum", "locate", {}, "위치 알림(소리)", "명령 보냄"))));
    if (v.fans.length) {
      R.append(el("div", "label", "흡입력"));
      R.append(row(...v.fans.filter((f) => f !== "custom").map((f) =>
        chip(fanKo(f), v.fan === f, () => haSet(t.id, "vacuum", "set_fan_speed", { fan_speed: f }, `흡입력 ${fanKo(f)}`)))));
    }
  }
  if (s.source === "GOOGLE" && ["AC", "DEHUMIDIFIER", "VACUUM"].includes(t.kind)) {
    const note = vac ? "구글 홈 경로에서는 청소 시작·복귀만 됩니다. 일시정지·흡입력·배터리는 집 서버가 연결돼 있을 때 됩니다."
      : t.kind === "AC" && s.ac ? (S.info.bridge < 2 ? "구글 홈으로 온도·모드를 바꾸려면 앱 1.1 이상을 설치해 주세요." : "구글 홈 경로로 온도·모드를 조절합니다. 반영까지 몇 초 걸릴 수 있습니다.")
      : t.kind === "AC" ? "구글 홈이 이 에어컨의 온도 정보를 알려주지 않아 켜고 끄기만 됩니다."
      : t.kind === "DEHUMIDIFIER" && s.dh ? (S.info.bridge < 3 ? "구글 홈으로 습도를 바꾸려면 앱 1.2 이상을 설치해 주세요." : "구글 홈 경로로 목표 습도를 조절합니다. 모드는 집 서버가 연결돼 있을 때 바뀝니다.")
      : "구글 홈 경로에서는 켜고 끄기만 됩니다. 습도·모드는 집 서버가 연결돼 있을 때 조절됩니다.";
    L.append(el("p", "note", note));
  }
  const close = row(btn("닫기", "ghost", closeDetail)); close.classList.add("d-close");
  L.append(close);
  wrap.append(L);
  if (R.childElementCount) { wrap.append(R); wrap.classList.add("split"); }
  body.append(wrap);
  body.classList.toggle("wide", R.childElementCount > 0);
  markScroll(body);
}

// ---------- 화면: 설정 ----------
let settingsOpen = false, settingsKey = "";
function openSettings() { settingsOpen = true; settingsKey = ""; buildSettings(); $("settings").classList.remove("hidden"); }
function closeSettings() { settingsOpen = false; $("settings").classList.add("hidden"); }

function buildSettings() {
  const root = $("settings");
  let p = root;
  root.innerHTML = "";
  const head = el("div", "row");
  head.append(el("h1", "", "설정"), btn("닫기", "ghost", closeSettings));
  p.append(head);
  const cols = el("div", "set-cols"); root.append(cols);
  const sec = (title) => { const d = el("div", "set-sec"); d.append(el("h3", "", title)); cols.append(d); return d; };

  p = sec("집 서버(Home Assistant)");
  p.append(el("div", "", null, "ha-status"));
  const cfg = N ? JSON.parse(N.haConfig()) : { url: "", token: "" };
  p.append(el("div", "label", "주소"));
  const url = el("input"); url.type = "text"; url.value = cfg.url; p.append(url);
  p.append(el("div", "label", "장기 액세스 토큰"));
  p.append(el("div", "note", cfg.token ? `저장된 토큰: ${cfg.token}` : "저장된 토큰 없음"));
  const tok = el("textarea"); tok.placeholder = "새 토큰을 붙여넣으세요 (비워 두면 기존 토큰 유지)"; p.append(tok);
  const tokMsg = el("div", "note", ""); p.append(tokMsg);
  tok.oninput = () => {
    const v = tok.value.trim();
    const prob = v ? tokenProblem(v) : null;
    tokMsg.className = prob ? "warn" : "ok";
    tokMsg.textContent = !v ? "" : prob ? "⚠️ " + prob : `✓ 형식 정상 (${v.length}자)`;
  };
  p.append(row(
    btn("저장하고 연결", "primary", () => {
      if (!N) return toast("앱 안에서만 됩니다");
      const v = tok.value.trim();
      const prob = v ? tokenProblem(v) : null;
      if (prob) return toast("❌ 저장 안 함: " + prob);
      const err = N.haConfigure(url.value.trim(), v);
      if (err) return toast("❌ 저장 안 함: " + err);
      toast("저장했습니다. 집 서버에 연결을 시도합니다…");
      settingsKey = ""; buildSettings();
    }),
    btn("다시 연결", "outline", () => { if (N) { N.haReconnect(); toast("집 서버에 다시 연결합니다…"); } })));
  p.append(el("p", "note", "토큰 만들기: 집 Wi-Fi 에서 브라우저로 집 서버 주소를 열고 → 프로필 → 보안 → 장기 액세스 토큰 → 만들기. 토큰은 이 폰의 앱 안에만 저장됩니다."));

  p = sec("구글 홈");
  p.append(el("div", "", null, "g-status"));
  p.append(row(btn("권한 요청/변경", "outline", () => N && N.googlePermission()), btn("기기 다시 읽기", "outline", refreshGoogle)));

  p = sec("즐겨찾기");
  const fitSw = el("label", "switch");
  fitSw.append(el("span", "", "버튼을 화면 크기에 맞추기 (끄면 스크롤)"));
  const fitCb = el("input"); fitCb.type = "checkbox"; fitCb.checked = P.fit;
  fitCb.onchange = () => { P.fit = fitCb.checked; savePrefs(); applyFit(); toast(P.fit ? "즐겨찾기 버튼을 화면에 맞춥니다" : "즐겨찾기 버튼을 원래 크기로 두고 스크롤합니다"); };
  fitSw.append(fitCb); p.append(fitSw);
  // 즐겨찾기: 위 줄 = 즐겨찾기(순서대로), 아래 줄 = 나머지. 위에서 하나를 눌러 고른 뒤 ◀ ▶ 로 옮기거나 뺀다.
  const favBox = el("div", "favpick"); p.append(favBox);
  let favSel = null;
  const paintFavList = () => {
    favBox.innerHTML = "";
    if (!P.fav.includes(favSel)) favSel = null;
    favBox.append(el("div", "label", "즐겨찾기 순서 — 눌러서 고른 뒤 옮기거나 빼기"));
    const onRow = el("div", "chips");
    P.fav.forEach((id, i) => onRow.append(chip(`${i + 1}. ${nameOf(byId[id])}`, favSel === id, () => { favSel = favSel === id ? null : id; paintFavList(); })));
    if (!P.fav.length) onRow.append(el("span", "note", "없음 — 아래에서 눌러 추가하세요"));
    favBox.append(onRow);
    const i = P.fav.indexOf(favSel);
    const l = btn("◀ 앞으로", "outline", () => { moveFav(i, -1); paintFavList(); }); l.disabled = i <= 0;
    const r = btn("뒤로 ▶", "outline", () => { moveFav(i, 1); paintFavList(); }); r.disabled = i < 0 || i === P.fav.length - 1;
    const x = btn("빼기", "outline", () => { toggleFav(favSel, true); favSel = null; paintFavList(); }); x.disabled = i < 0;
    favBox.append(row(l, r, x));
    const rest = C.tiles.filter((t) => !P.fav.includes(t.id));
    if (rest.length) {
      favBox.append(el("div", "label", "추가하려면 누르세요"));
      const offRow = el("div", "chips");
      rest.forEach((t) => offRow.append(chip("＋ " + nameOf(t), false, () => { toggleFav(t.id, true); paintFavList(); })));
      favBox.append(offRow);
    }
  };
  paintFavList();

  p = sec("외출");
  const vSw = el("label", "switch");
  vSw.append(el("span", "", "외출할 때 로봇청소기 청소 시작 (기본값)"));
  const vCb = el("input"); vCb.type = "checkbox"; vCb.checked = P.outVacuum;
  vCb.onchange = () => { P.outVacuum = vCb.checked; savePrefs(); toast(P.outVacuum ? "외출 시 청소 시작을 기본으로 켭니다" : "외출 시 청소 시작을 기본으로 끕니다"); };
  vSw.append(vCb); p.append(vSw);

  p = sec("화면");
  p.append(el("div", "label", "화면 방향"));
  const curO = N && S.info.bridge >= 5 ? N.orientation() : "auto";
  p.append(row(...[["auto", "자동"], ["portrait", "세로"], ["landscape", "가로"]].map(([m, ko]) =>
    chip(ko, curO === m, () => { setOrientation(m); settingsKey = ""; buildSettings(); }))));
  p.append(el("div", "label", "대기 화면 (터치가 없으면 어둡게 시계·날씨만 표시, 설정·상세 창에서는 최소 1분)"));
  p.append(row(...[[0, "끔"], [1 / 6, "10초"], [1, "1분"], [3, "3분"], [10, "10분"]].map(([m, ko]) =>
    chip(ko, Math.abs(P.idleMin - m) < 1e-6, () => { P.idleMin = m; savePrefs(); toast(m ? `${ko} 동안 터치가 없으면 대기 화면으로 바뀝니다 (설정·상세 창에서는 최소 1분)` : "대기 화면을 끕니다"); settingsKey = ""; buildSettings(); }))));
  const sw = el("label", "switch");
  sw.append(el("span", "", "벽 모드 (화면 꺼짐 방지, 상태바 숨김)"));
  const cb = el("input"); cb.type = "checkbox"; cb.checked = N ? N.wallMode() : false;
  cb.onchange = () => { if (N) { N.setWallMode(cb.checked); toast(cb.checked ? "벽 모드 켬: 화면이 꺼지지 않고 상태바를 숨깁니다" : "벽 모드 끔"); } };
  sw.append(cb); p.append(sw);
  p.append(row(btn("화면 새로 받기", "outline", () => (N ? N.reload() : location.reload()))));
  p.append(el("div", "note", null, "versions"));
  paintSettings();
}

function paintSettings() {
  if (!settingsOpen) return;
  const ha = S.ha, g = S.google;
  const key = JSON.stringify([ha.status, ha.error, ha.attempts, ha.lastConnected, Object.keys(ha.states).length, g, S.info, Math.floor(Date.now() / 5000)]);
  if (key === settingsKey) return;
  settingsKey = key;
  const [icon, title, color] = {
    CONNECTED: ["✅", "연결됨", "var(--mint)"],
    CONNECTING: ["⏳", `연결 시도 중… (${ha.attempts}번째)`, "var(--amber)"],
    NO_TOKEN: ["⚪", "설정 안 됨", "var(--muted)"],
    AUTH_FAILED: ["❌", "토큰 오류", "var(--danger)"],
    UNREACHABLE: ["❌", "서버에 닿지 않음 (자동 재시도 중)", "var(--danger)"],
    ERROR: ["❌", "연결 실패 (자동 재시도 중)", "var(--danger)"],
    NO_BRIDGE: ["⚪", "앱 밖에서 열림", "var(--muted)"],
  }[ha.status] || ["?", ha.status, "var(--muted)"];
  const box = $("ha-status");
  box.className = "status"; box.style.borderColor = color; box.innerHTML = "";
  const tl = el("div", "t", `${icon} ${title}`); tl.style.color = color; box.append(tl);
  if (ha.status === "CONNECTED") box.append(el("div", "", `기기 ${Object.keys(ha.states).length}개의 상태를 받았습니다 · ${hms(ha.lastConnected)} 연결`));
  if (ha.error && ha.status !== "CONNECTED") box.append(el("div", "", ha.error));
  box.append(el("div", "note", `폰 네트워크: ${S.info.network}${S.info.network !== "Wi-Fi" ? " — 집 서버는 집 Wi-Fi 에서만 연결됩니다" : ""}`));

  const gb = $("g-status");
  gb.innerHTML = "";
  gb.append(el("div", "", `권한: ${g.permission === "GRANTED" ? "✅ 허용됨" : g.permission ? "❌ " + g.permission : "확인 중…"}`));
  if (g.error) gb.append(el("div", "warn", g.error));
  if (g.readAt) {
    const want = C.tiles.filter((t) => t.google || t.kind === "VACUUM");
    const miss = want.filter((t) => !googleDevice(t)).map((t) => t.google ? `${t.googleRoom || t.room} '${t.google}'` : t.label);
    gb.append(el("div", "note", `${hms(g.readAt)}에 기기 ${g.devices.length}개를 읽었고, 타일 ${want.length - miss.length}/${want.length}개를 찾았습니다` + (miss.length ? `. 못 찾음: ${miss.join(", ")}` : "")));
  }
  let rl = []; try { rl = JSON.parse(localStorage.getItem("reloadLog") || "[]"); } catch (e) {}
  const today = rl.filter((t) => Date.now() - t < 86400000);
  setText($("versions"), `앱 ${S.info.app} · 연결 모듈 v${S.info.bridge} · 화면 ${WEB_VERSION}` + (window.__BUILD ? ` (${window.__BUILD})` : "") + ` · 화면 ${innerWidth}×${innerHeight}`
    + (today.length ? ` · 자동 새로 받기 24시간 ${today.length}회, 최근 ${hms(today[today.length - 1])}` : ""));
}

async function refreshGoogle() {
  if (!N) return;
  toast("구글 홈 기기를 다시 읽습니다…");
  const r = await native("googleRefresh");
  if (!r.ok) return toast("❌ 구글 홈 읽기 실패: " + r.error);
  setTimeout(() => {
    const want = C.tiles.filter((t) => t.google || t.kind === "VACUUM");
    const miss = want.filter((t) => !googleDevice(t)).map((t) => t.label);
    toast(`구글 홈: 기기 ${S.google.devices.length}개, 타일 ${want.length - miss.length}/${want.length}개 찾음` + (miss.length ? `. 못 찾음: ${miss.join(", ")}` : ""));
  }, 300);
}

// ---------- 알림 ----------
const queue = [];
let snackTimer = null;
function toast(text, undo = null) { queue.push({ text, undo }); if (!snackTimer) nextToast(); }
function nextToast() {
  const m = queue.shift();
  if (!m) { $("snack").classList.add("hidden"); snackTimer = null; return; }
  $("snack-text").textContent = m.text;
  const u = $("snack-undo");
  u.classList.toggle("hidden", !m.undo);
  u.onclick = () => { m.undo && m.undo(); clearTimeout(snackTimer); nextToast(); };
  $("snack").classList.remove("hidden");
  snackTimer = setTimeout(nextToast, m.undo ? 5000 : queue.length ? 2500 : 4000);
}

// ---------- 즐겨찾기 ----------
function toggleFav(id, quiet = false) {
  const t = byId[id], i = P.fav.indexOf(id);
  if (i >= 0) P.fav.splice(i, 1); else P.fav.push(id);
  savePrefs();
  if (!quiet) toast(i >= 0 ? `☆ ${nameOf(t)}: 즐겨찾기에서 뺐습니다` : `★ ${nameOf(t)}: 즐겨찾기에 넣었습니다`);
  detailKey = "";
  if (S.room === "fav") buildGrid();
  paintTiles();
}
function moveFav(i, d) {
  const j = i + d;
  if (j < 0 || j >= P.fav.length) return;
  [P.fav[i], P.fav[j]] = [P.fav[j], P.fav[i]];
  savePrefs();
  if (S.room === "fav") buildGrid();
}

// ---------- 외출 ----------
function openOut() {
  const on = C.tiles.filter((t) => tileState(t).on === true && t.kind !== "VACUUM");
  const vac = C.tiles.find((t) => t.kind === "VACUUM");
  const checks = {};
  openStatic((body) => {
    body.append(el("h2", "", "외출"));
    const adv = weatherAdvice();
    if (adv.length) body.append(el("div", "advice", adv.join("  ·  ")));
    if (!on.length) body.append(el("p", "", "✓ 켜진 조명·가전이 없습니다."));
    else {
      body.append(el("div", "label", `끌 기기 (${on.length}개 켜져 있음)`));
      for (const t of on) {
        const r = el("label", "switch");
        r.append(el("span", "", `${nameOf(t)} · ${tileState(t).detail || ""}`));
        const cb = el("input"); cb.type = "checkbox"; cb.checked = true; checks[t.id] = cb;
        r.append(cb); body.append(r);
      }
    }
    let vcb = null;
    if (vac) {
      body.append(el("div", "label", "함께 할 일"));
      const r = el("label", "switch");
      r.append(el("span", "", `로봇청소기 청소 시작 (${tileState(vac).detail || "?"})`));
      vcb = el("input"); vcb.type = "checkbox"; vcb.checked = P.outVacuum && tileState(vac).on !== true;
      r.append(vcb); body.append(r);
    }
    body.append(row(
      btn("외출 실행", "danger", () => {
        const ids = on.filter((t) => checks[t.id].checked).map((t) => t.id);
        closeDetail();
        if (ids.length) offBatch(ids, "외출");
        if (vcb && vcb.checked) setPower(vac.id, true);
        if (!ids.length && !(vcb && vcb.checked)) toast("외출: 할 일이 없습니다. 다녀오세요!");
      }),
      btn("취소", "ghost", closeDetail)));
  });
}

// ---------- 화면 방향 ----------
function setOrientation(m) {
  if (!N || S.info.bridge < 5) return toast(`❌ 화면 방향을 바꾸려면 앱 1.4 이상이 필요합니다 (지금 ${S.info.app})`);
  N.setOrientation(m);
  toast(`화면 방향: ${{ auto: "자동 회전", portrait: "세로 고정", landscape: "가로 고정" }[m]}`);
}
function toggleRotation() {
  const cur = N && S.info.bridge >= 5 ? N.orientation() : "auto";
  const landNow = cur === "landscape" || (cur === "auto" && window.innerWidth > window.innerHeight);
  setOrientation(landNow ? "portrait" : "landscape");
}

// ---------- 대기 화면 ----------
let lastTouch = Date.now();
document.addEventListener("pointerdown", (e) => {
  lastTouch = Date.now();
  if (!$("idle").classList.contains("hidden")) { e.stopPropagation(); e.preventDefault(); wake(); swallowUntil = Date.now() + 800; }
}, true);
// 대기 화면을 깨운 그 터치가 밑에 있던 버튼을 누르지 않게 한다
let swallowUntil = 0;
for (const ev of ["pointerup", "click", "pointermove"]) {
  document.addEventListener(ev, (e) => { if (Date.now() < swallowUntil) { e.stopPropagation(); e.preventDefault(); } }, true);
}
// 앱으로 다시 돌아오면(홈 버튼 → 다시 열기) 손댄 것으로 보고 대기 화면을 끈다
function backToApp() {
  lastTouch = Date.now();
  if (!$("idle").classList.contains("hidden")) wake();
}
// 대기 화면까지의 시간: 설정 화면·상세 창(외출·날씨 창 포함)에서는 최소 1분
function idleMs() { const ms = P.idleMin * 60000; return settingsOpen || dialogOpen() ? Math.max(ms, 60000) : ms; }
// 글자 입력도 손댄 것으로 본다
for (const ev of ["keydown", "input"]) document.addEventListener(ev, () => { lastTouch = Date.now(); }, true);
function checkIdle() {
  if (document.hidden) return; // 앱이 뒤에 있을 때는 대기 화면으로 바꾸지 않는다
  if (!P.idleMin || !$("idle").classList.contains("hidden")) return;
  if (Date.now() - lastTouch < idleMs()) return;
  $("idle").classList.remove("hidden");
  paintIdle();
  if (N && S.info.bridge >= 5) N.setBrightness(0.05);
}
function wake() {
  $("idle").classList.add("hidden");
  lastTouch = Date.now();
  if (N && S.info.bridge >= 5) N.setBrightness(-1);
}
function paintIdle() {
  const box = $("idle"), d = new Date();
  const on = C.tiles.filter((t) => tileState(t).on === true);
  const key = hhmm() + JSON.stringify(W.at) + on.length;
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.innerHTML = "";
  const inner = el("div", "idle-box");
  box.append(inner);
  const add = (n) => inner.append(n);
  add(el("div", "idle-time", hhmm()));
  add(el("div", "idle-date", d.toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "long" })));
  if (W.cur) add(el("div", "idle-wx", `${wmo(W.cur.weather_code)[1]} ${Math.round(W.cur.temperature_2m)}°  ${wmo(W.cur.weather_code)[0]}`));
  const adv = weatherAdvice();
  if (adv.length) add(el("div", "idle-adv", adv.join("  ·  ")));
  add(el("div", "idle-on", on.length ? `켜진 기기 ${on.length}개: ${on.slice(0, 4).map(nameOf).join(", ")}${on.length > 4 ? " …" : ""}` : "켜진 기기 없음"));
  add(el("div", "idle-hint", "화면을 누르면 돌아갑니다"));
  // 번인 방지: 분이 바뀔 때마다(다시 그릴 때마다) 글자 묶음을 화면 안의 다른 자리로 옮긴다
  const fx = Math.max(0, box.clientWidth - inner.offsetWidth), fy = Math.max(0, box.clientHeight - inner.offsetHeight);
  const p = [Math.random(), Math.random()];
  inner.style.transform = `translate(${Math.round(p[0] * fx)}px, ${Math.round(p[1] * fy)}px)`;
}

// ---------- 날씨 (Open-Meteo, 무료·키 없음) ----------
// 위치는 집 서버 설정(get_config)에서 한 번 받아 이 폰에만 저장한다(소수 둘째 자리, 약 1km).
let W = { cur: null, hourly: null, daily: null, aq: null, at: 0, err: null };
let wxBusy = false, locAsked = 0;
function loadWeatherCache() { try { const c = JSON.parse(localStorage.getItem("wx") || "null"); if (c) W = c; } catch (e) { /* 무시 */ } }
function wxLoc() { try { return JSON.parse(localStorage.getItem("wxloc") || "null"); } catch (e) { return null; } }
async function wxTick() {
  const loc = wxLoc();
  if (!loc) {
    if (S.ha.status === "CONNECTED" && S.info.bridge >= 5 && Date.now() - locAsked > 60000) {
      locAsked = Date.now();
      const r = await native("haWs", JSON.stringify({ type: "get_config" }));
      if (r.ok && r.data && r.data.latitude != null) {
        localStorage.setItem("wxloc", JSON.stringify({ lat: +r.data.latitude.toFixed(2), lon: +r.data.longitude.toFixed(2) }));
        fetchWeather();
      }
    }
    return;
  }
  if (Date.now() - (W.at || 0) > 15 * 60000 && !wxBusy) fetchWeather();
}
async function fetchWeather() {
  const loc = wxLoc();
  if (!loc || wxBusy) return;
  wxBusy = true;
  try {
    const q = `latitude=${loc.lat}&longitude=${loc.lon}&timezone=Asia%2FSeoul`;
    const [f, a] = await Promise.all([
      fetch(`https://api.open-meteo.com/v1/forecast?${q}&forecast_days=2` +
        "&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,precipitation" +
        "&hourly=temperature_2m,precipitation_probability,weather_code" +
        "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,uv_index_max,sunrise,sunset").then((r) => r.json()),
      fetch(`https://air-quality-api.open-meteo.com/v1/air-quality?${q}&current=pm10,pm2_5`).then((r) => r.json()).catch(() => null),
    ]);
    if (!f.current) throw new Error(f.reason || "응답 형식 오류");
    W = { cur: f.current, hourly: f.hourly, daily: f.daily, aq: a && a.current ? a.current : null, at: Date.now(), err: null };
    localStorage.setItem("wx", JSON.stringify(W));
  } catch (e) {
    W.err = String(e.message || e);
    W.at = Date.now() - 10 * 60000; // 5분 뒤 다시 시도
  } finally { wxBusy = false; paintWeatherCard(); }
}
const WMO = { 0: ["맑음", "☀️"], 1: ["대체로 맑음", "🌤️"], 2: ["구름 조금", "⛅"], 3: ["흐림", "☁️"], 45: ["안개", "🌫️"], 48: ["안개", "🌫️"],
  51: ["이슬비", "🌦️"], 53: ["이슬비", "🌦️"], 55: ["이슬비", "🌦️"], 56: ["어는 비", "🌧️"], 57: ["어는 비", "🌧️"],
  61: ["비", "🌧️"], 63: ["비", "🌧️"], 65: ["강한 비", "🌧️"], 66: ["어는 비", "🌧️"], 67: ["어는 비", "🌧️"],
  71: ["눈", "🌨️"], 73: ["눈", "🌨️"], 75: ["많은 눈", "❄️"], 77: ["싸락눈", "🌨️"], 80: ["소나기", "🌦️"], 81: ["소나기", "🌧️"], 82: ["강한 소나기", "⛈️"],
  85: ["눈", "🌨️"], 86: ["많은 눈", "❄️"], 95: ["뇌우", "⛈️"], 96: ["뇌우·우박", "⛈️"], 99: ["뇌우·우박", "⛈️"] };
function wmo(c) { return WMO[c] || ["", "🌡️"]; }
function pmGrade(v, kind) {
  if (v == null) return null;
  const lim = kind === "pm10" ? [30, 80, 150] : [15, 35, 75];
  return v <= lim[0] ? "좋음" : v <= lim[1] ? "보통" : v <= lim[2] ? "나쁨" : "매우나쁨";
}
// 지금부터 n시간 동안의 시간별 예보
function nextHours(n) {
  if (!W.hourly) return [];
  const now = Date.now(), out = [];
  W.hourly.time.forEach((t, i) => {
    const ms = new Date(t + ":00+09:00").getTime();
    if (ms > now - 3600000 && out.length < n) out.push({ ms, temp: W.hourly.temperature_2m[i], pop: W.hourly.precipitation_probability[i], code: W.hourly.weather_code[i] });
  });
  return out;
}
function weatherAdvice() {
  if (!W.cur) return [];
  const out = [];
  const h = nextHours(12), maxPop = Math.max(0, ...h.map((x) => x.pop ?? 0));
  const wet = h.find((x) => (x.pop ?? 0) >= 50 || x.code >= 51);
  if (W.cur.precipitation > 0 || [51, 53, 55, 61, 63, 65, 80, 81, 82, 95].includes(W.cur.weather_code)) out.push("☔ 지금 비/눈 — 우산 챙기세요");
  else if (wet) out.push(`☔ ${new Date(wet.ms).getHours()}시쯤 비/눈 ${wet.pop ?? ""}% — 우산 챙기세요`);
  else if (maxPop >= 30) out.push(`🌂 강수확률 최대 ${maxPop}%`);
  const g10 = W.aq && pmGrade(W.aq.pm10, "pm10"), g25 = W.aq && pmGrade(W.aq.pm2_5, "pm25");
  if ([g10, g25].some((g) => g === "나쁨" || g === "매우나쁨")) out.push(`😷 미세먼지 ${[g10, g25].includes("매우나쁨") ? "매우나쁨" : "나쁨"} — 마스크`);
  if (W.daily) {
    const hi = W.daily.temperature_2m_max[0], lo = W.daily.temperature_2m_min[0];
    if (hi - lo >= 10) out.push(`🧥 일교차 ${Math.round(hi - lo)}°`);
    if ((W.daily.uv_index_max[0] ?? 0) >= 6) out.push("🧴 자외선 높음");
  }
  if (W.cur.apparent_temperature <= -5) out.push(`🧣 체감 ${Math.round(W.cur.apparent_temperature)}°`);
  return out;
}
function paintWeatherCard() {
  const box = $("wx-card");
  const show = S.room === "fav";
  box.classList.toggle("hidden", !show);
  if (!show) return;
  box.innerHTML = "";
  box.onclick = openWeather;
  if (!W.cur) {
    requestAnimationFrame(() => applyFit());
    box.append(el("div", "note", !wxLoc() ? "날씨: 집 Wi-Fi에서 앱을 한 번 열면 집 위치를 받아 날씨를 보여 줍니다." + (S.info.bridge < 5 ? " (앱 1.4 이상 필요)" : "")
      : W.err ? `날씨를 받지 못했습니다: ${W.err}` : "날씨를 받는 중…"));
    return;
  }
  const c = W.cur, d = W.daily;
  const main = el("div", "wx-main");
  main.append(el("span", "wx-icon", wmo(c.weather_code)[1]), el("span", "wx-temp", `${Math.round(c.temperature_2m)}°`));
  const info = el("div", "wx-info");
  info.append(el("div", "", `${wmo(c.weather_code)[0]} · 체감 ${Math.round(c.apparent_temperature)}°`));
  if (d) info.append(el("div", "note", `최저 ${Math.round(d.temperature_2m_min[0])}° / 최고 ${Math.round(d.temperature_2m_max[0])}° · 강수 ${d.precipitation_probability_max[0] ?? "-"}%`));
  if (W.aq) info.append(el("div", "note", `미세 ${pmGrade(W.aq.pm10, "pm10")} · 초미세 ${pmGrade(W.aq.pm2_5, "pm25")}`));
  main.append(info);
  box.append(main);
  const adv = weatherAdvice();
  if (adv.length) box.append(el("div", "advice", adv.join("  ·  ")));
  applyFit(); // 카드 높이가 바뀌면 버튼 크기도 다시 계산
}
let wxOpenAt = 0;
function openWeather() {
  openStatic((body) => {
    body.append(el("h2", "", "날씨"));
    if (!W.cur) { body.append(el("p", "note", wxLoc() ? "날씨를 아직 받지 못했습니다." : "집 Wi-Fi에서 앱을 한 번 열면 집 위치를 받아 옵니다.")); body.append(row(btn("닫기", "ghost", closeDetail))); return; }
    const c = W.cur;
    body.append(el("div", "", `${wmo(c.weather_code)[1]} ${Math.round(c.temperature_2m)}° ${wmo(c.weather_code)[0]} · 체감 ${Math.round(c.apparent_temperature)}° · 습도 ${c.relative_humidity_2m}% · 바람 ${Math.round(c.wind_speed_10m / 3.6)}m/s`));
    if (W.aq) body.append(el("div", "note", `미세먼지 ${Math.round(W.aq.pm10)}㎍/㎥ (${pmGrade(W.aq.pm10, "pm10")}) · 초미세먼지 ${Math.round(W.aq.pm2_5)}㎍/㎥ (${pmGrade(W.aq.pm2_5, "pm25")})`));
    const adv = weatherAdvice();
    if (adv.length) body.append(el("div", "advice", adv.join("  ·  ")));
    body.append(el("div", "label", "앞으로 12시간"));
    const hours = el("div", "hours");
    for (const h of nextHours(12)) {
      const cell = el("div", "hour");
      cell.append(el("div", "note", `${new Date(h.ms).getHours()}시`), el("div", "", wmo(h.code)[1]), el("div", "", `${Math.round(h.temp)}°`),
        el("div", "note" + ((h.pop ?? 0) >= 50 ? " rain" : ""), `${h.pop ?? "-"}%`));
      hours.append(cell);
    }
    body.append(hours);
    if (W.daily && W.daily.time.length > 1) {
      const d = W.daily;
      body.append(el("div", "label", "내일"));
      body.append(el("div", "", `${wmo(d.weather_code[1])[1]} ${wmo(d.weather_code[1])[0]} · 최저 ${Math.round(d.temperature_2m_min[1])}° / 최고 ${Math.round(d.temperature_2m_max[1])}° · 강수 ${d.precipitation_probability_max[1] ?? "-"}%`));
    }
    body.append(el("p", "note", `Open-Meteo · ${hms(W.at)} 기준`));
    body.append(row(btn("새로 고침", "outline", () => { W.at = 0; fetchWeather().then(() => { closeDetail(); openWeather(); }); }), btn("닫기", "ghost", closeDetail)));
  });
  wxOpenAt = Date.now();
}

// ---------- 공통 ----------
function update() {
  settleOverrides(); refreshOnView(); paintTiles(); paintRooms(); paintBanners(); paintDetail(); paintSettings(); paintTop(); checkIdle();
  if (S.room === "on" && $("view-tools").dataset.n !== String(C.tiles.filter((t) => tileState(t).on === true).length)) {
    buildViewTools(); $("view-tools").dataset.n = String(C.tiles.filter((t) => tileState(t).on === true).length);
  }
  wxTick();
}
function hhmm(d = new Date()) { return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; }
function paintTop() {
  setText($("time"), hhmm());
  const w = S.ha.status === "CONNECTED" && S.ha.states[C.weather];
  const txt = W.cur ? `${wmo(W.cur.weather_code)[1]} ${Math.round(W.cur.temperature_2m)}°`
    : w ? [weatherKo(w.state), w.attributes?.temperature != null ? fmt(w.attributes.temperature) + "°" : null].filter(Boolean).join(" ") : "";
  setText($("weather"), txt);
  // 가로 화면에서만 보이는(CSS) 시계 옆 날씨 한 줄
  const d = W.daily, c = W.cur;
  setText($("wx-extra"), c ? [wmo(c.weather_code)[0], `체감 ${Math.round(c.apparent_temperature)}°`,
    d ? `${Math.round(d.temperature_2m_min[0])}°/${Math.round(d.temperature_2m_max[0])}°` : null,
    d ? `강수 ${d.precipitation_probability_max[0] ?? "-"}%` : null,
    W.aq ? `미세 ${pmGrade(W.aq.pm10, "pm10")}·초미세 ${pmGrade(W.aq.pm2_5, "pm25")}` : null].filter(Boolean).join(" · ") : "");
  setText($("wx-adv"), c ? weatherAdvice().join(" · ") : "");
  // 날씨 창은 20초 동안 아무것도 누르지 않으면 닫는다
  if (wxOpenAt && dialogOpen() && !detailId && Date.now() - Math.max(wxOpenAt, lastTouch) > 20000) closeDetail();
  if (!dialogOpen()) wxOpenAt = 0;
  if (!$("idle").classList.contains("hidden")) paintIdle();
}
function el(tag, cls = "", text = null, id = null) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; if (id) e.id = id; return e; }
function btn(text, cls, fn) { const b = el("button", cls, text); b.onclick = fn; return b; }
function chip(text, on, fn) { return btn(text, "chip" + (on ? " on" : ""), fn); }
function row(...kids) { const r = el("div", "row"); kids.filter(Boolean).forEach((k) => r.append(k)); return r; }
function setText(e, t) { if (e && e.textContent !== t) e.textContent = t; }
function hms(ms) { return ms ? new Date(ms).toLocaleTimeString("ko-KR", { hour12: false }) : "-"; }
function fmt(n) { return Number.isInteger(n) ? String(n) : n.toFixed(1); }
function nameOf(t) { return ["조명", "에어컨", "제습기"].includes(t.label) ? `${roomName(t.room)} ${t.label}` : t.label; }
function modeKo(m) { return { cool: "냉방", heat: "난방", dry: "제습", fan_only: "송풍", auto: "자동", heat_cool: "자동", off: "꺼짐" }[m] || m || ""; }
function vacKo(s) { return { cleaning: "청소 중", docked: "충전대", returning: "복귀 중", paused: "일시정지", idle: "대기", error: "오류" }[s] || s || ""; }
function fanKo(f) { return { quiet: "조용", balanced: "보통", turbo: "강", max: "최대", max_plus: "최대+", off: "끔", smart_mode: "스마트", custom: "사용자" }[f] || f || ""; }
function weatherKo(s) {
  return { sunny: "맑음", "clear-night": "맑음", partlycloudy: "구름조금", cloudy: "흐림", rainy: "비", pouring: "비", snowy: "눈", "snowy-rainy": "눈",
    fog: "안개", windy: "바람", "windy-variant": "바람", lightning: "뇌우", "lightning-rainy": "뇌우" }[s] || "";
}
// HA 장기 액세스 토큰은 JWT(점 2개, eyJ 로 시작, 보통 180자 이상)
function tokenProblem(s) {
  if (/\s/.test(s)) return "토큰 안에 공백/줄바꿈이 있습니다. 다시 복사해 주세요";
  if (!s.startsWith("eyJ") || s.split(".").length !== 3) return "HA 장기 액세스 토큰 모양이 아닙니다 (eyJ… 로 시작하고 점이 2개)";
  if (s.length < 100) return `토큰이 너무 짧습니다 (${s.length}자). 일부만 복사된 것 같습니다`;
  return null;
}

// 뒤로 가기: 열린 창이 있으면 닫는다
window.__back = () => {
  if (!$("idle").classList.contains("hidden")) { wake(); return true; }
  if (dialogOpen()) { closeDetail(); return true; }
  if (settingsOpen) { closeSettings(); return true; }
  return false;
};

// ---------- 시작 ----------
$("alloff").onclick = allLightsOff;
$("go-out").onclick = openOut;
$("rot").onclick = toggleRotation;
$("weather").onclick = $("wx-extra").onclick = $("wx-adv").onclick = openWeather;
$("open-settings").onclick = openSettings;
loadWeatherCache();
if (N) {
  try { S.info = JSON.parse(N.info()); } catch (e) { /* 아주 오래된 앱 */ }
  N.haWatch(JSON.stringify([...new Set(C.tiles.flatMap((t) => [t.ha, t.haBattery, t.haRemote]).filter(Boolean).concat(C.weather))]));
  N.hello();
}
buildRooms();
buildGrid();
update();
setInterval(update, 1000);

// ---------- 새 화면 자동 적용 ----------
// 5분마다, 그리고 앱을 다시 앞으로 가져올 때 version.json 을 확인한다. 새로 배포됐으면
// 설정·상세 창이 닫혀 있고 20초 동안 손대지 않았을 때 다시 불러온다(대기 화면이었으면 대기 화면으로 돌아간다).
let newBuild = "";
async function checkUpdate() {
  if (!window.__BUILD) return;
  try {
    const j = await (await fetch("version.json?t=" + Date.now(), { cache: "no-store" })).json();
    if (j.build && j.build !== window.__BUILD) newBuild = j.build;
  } catch (e) { /* 인터넷 안 됨: 다음에 */ }
  applyUpdate();
}
function applyUpdate() {
  if (!newBuild || document.hidden || settingsOpen || dialogOpen() || Date.now() - lastTouch < 20000) return;
  // 같은 배포 때문에 이미 다시 불러왔는데도 예전 화면이면 또 부르지 않는다(무한 반복 방지)
  let tried = ""; try { tried = sessionStorage.getItem("reloadFor") || ""; } catch (e) {}
  if (tried === newBuild) { newBuild = ""; return; }
  const idle = !$("idle").classList.contains("hidden");
  try {
    sessionStorage.setItem("reloadFor", newBuild);
    sessionStorage.setItem("resumeIdle", idle ? "1" : "");
    localStorage.setItem("webBuild", newBuild);
    const log = JSON.parse(localStorage.getItem("reloadLog") || "[]");
    log.push(Date.now()); localStorage.setItem("reloadLog", JSON.stringify(log.slice(-20)));
  } catch (e) {}
  newBuild = "";
  if (N) N.reload(); else location.reload();
}
setInterval(checkUpdate, 5 * 60000);
setInterval(applyUpdate, 15000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) { backToApp(); checkUpdate(); } });
try {
  if (sessionStorage.getItem("resumeIdle") === "1" && P.idleMin) {
    sessionStorage.removeItem("resumeIdle");
    lastTouch = Date.now() - idleMs();
    setTimeout(checkIdle, 1500);
  }
} catch (e) {}
