// 화면: intro → connect → scanning → report(금액을 고르기 전이면 가린 리포트 위에 금액 고르기 시트). 도움말은 #help.
// 원하는 금액 결제: 새 리포트는 모두 금액 고르기 시트(#pay-sheet)를 거친다. 0원이 기본으로 골라져 있다.
// 주소: #connect, #r=<리포트 id>. 새로고침하면 테스트를 위해 intro로 돌아간다.
const $ = (sel) => document.querySelector(sel);
const won = (n) => `${n.toLocaleString("ko-KR")}원`;
let config = { amounts: [0], payment_mode: "mock", sample: false };
let providers = [];
let pollTimer = null;
// 방금 결제한 리포트: 열자마자 PDF를 내려받는다
let justPaid = null;

// 통계(static/analytics.js)가 광고 차단기에 막혀 실리지 않아도 화면은 그대로 돌아가야 한다
for (const name of ["initAnalytics", "initMetaPixel", "track", "trackScreen", "trackApiError", "trackApiOk"])
  if (typeof window[name] !== "function") window[name] = () => {};

// --- 로그인 없이 쓰기 ----------------------------------------------------------------
// 계정 대신 이 브라우저의 localStorage에 무작위 토큰을 두고, 서버는 그 토큰(의 해시)으로 리포트 주인을 가린다.
// 브라우저 데이터를 지우거나 다른 기기에서 열면 토큰이 없어서 리포트를 다시 열 수 없다 → 시작 전에 팝업으로 알린다
const GUEST_KEY = "idly.guest";
let guest = null; // { token, terms } (terms: 약관 동의 시각)
// 저장이 막힌 브라우저(시크릿 창·사이트 데이터 차단): 이 창이 열려 있는 동안만 쓴다
let guestVolatile = false;

function storageWorks() {
  try {
    localStorage.setItem("idly.check", "1");
    localStorage.removeItem("idly.check");
    return true;
  } catch {
    return false;
  }
}

function loadGuest() {
  try {
    const saved = JSON.parse(localStorage.getItem(GUEST_KEY) || "null");
    guest = saved && typeof saved.token === "string" && saved.token.length >= 32 ? saved : null;
  } catch {
    guest = null;
  }
  // 동의 전에 만든 예전 게스트라도 이 브라우저에서 이미 약관에 동의했으면 다시 묻지 않는다
  const agreed = rememberedTerms();
  if (guest && !guest.terms && agreed) {
    guest.terms = agreed;
    saveGuest();
  }
}

function saveGuest() {
  try {
    localStorage.setItem(GUEST_KEY, JSON.stringify(guest));
    guestVolatile = false;
  } catch {
    guestVolatile = true;
  }
}

// 약관 동의는 처음 한 번만: 이 브라우저에서 동의한 시각을 게스트 정보와 따로 둔다.
// 로그인하면서 게스트 정보를 지워도 남아서, 다음에 로그인 없이 시작하거나 처음 로그인할 때 다시 묻지 않는다
const TERMS_KEY = "idly.terms";

function rememberedTerms() {
  try {
    return localStorage.getItem(TERMS_KEY) || null;
  } catch {
    return null;
  }
}

function rememberTerms(at) {
  try {
    localStorage.setItem(TERMS_KEY, at);
  } catch {
    // 저장이 막힌 브라우저면 다음에 다시 묻는다
  }
}

function clearGuest() {
  guest = null;
  guestVolatile = false;
  try {
    localStorage.removeItem(GUEST_KEY);
  } catch {
    // 저장이 막혀 있었으면 지울 것도 없다
  }
}

function newGuestToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 로그인했거나 로그인 없이 쓰기로 한 상태
const signedIn = () => !!(me.user || guest);

async function api(path, options = {}) {
  const method = options.method || "GET";
  let res;
  try {
    res = await fetch(path, {
      headers: {
        "Content-Type": "application/json",
        ...(guest ? { "X-IDly-Guest": guest.token } : {}),
      },
      ...options,
    });
  } catch (e) {
    console.error(
      `[IDly] ${method} ${path} → 네트워크 오류 (서버가 꺼져 있거나 연결이 끊김)`,
      e,
    );
    trackApiError(method, path, 0);
    throw new Error("서버에 연결하지 못했어요. 잠시 후 다시 시도해주세요.");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    logApiError(method, path, res.status, body);
    trackApiError(method, path, res.status);
    const err = new Error(body.detail || "잠시 후 다시 시도해주세요.");
    err.status = res.status;
    throw err;
  }
  trackApiOk();
  return body;
}

// 실패 원인을 개발자 도구 콘솔에 남긴다 (서버가 IDLY_DEBUG=1이면 메일 서버 원문 오류·시도 내역·스택까지)
function logApiError(method, path, status, body) {
  console.group(
    `%c[IDly] ${method} ${path} → ${status}`,
    "color:#ee4e4e;font-weight:bold",
  );
  console.error("사용자에게 보인 메시지:", body.detail);
  const debug = body.debug;
  if (debug) {
    if (debug.attempts && debug.attempts.length) console.table(debug.attempts);
    if (debug.password)
      console.info("비밀번호 입력 점검 (값은 보내지 않음):", debug.password);
    if (debug.traceback) console.error(debug.traceback);
    console.dir(debug);
  }
  console.groupEnd();
}

window.addEventListener("unhandledrejection", (e) =>
  console.error("[IDly] 처리되지 않은 오류", e.reason),
);

// 휴대폰 이벤트 팝업: 폰 너비에서 랜딩을 열면 한 번 띄운다. '오늘 하루 보지 않기'면 그날은 안 띄운다
const EV_POP_KEY = "idly_ev_pop_hide";
let evPopSeen = false;
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
function maybeShowEventPop() {
  if (evPopSeen || pocClosed() || !matchMedia("(max-width: 40rem)").matches) return;
  if ($("#intro").hidden) return;
  try {
    if (localStorage.getItem(EV_POP_KEY) === todayKey()) return;
  } catch {}
  evPopSeen = true;
  track("event_pop_view");
  openLayer($("#ev-pop"), $("#ev-pop-close"));
}
function closeEventPop(hideToday) {
  if (hideToday) {
    try {
      localStorage.setItem(EV_POP_KEY, todayKey());
    } catch {}
  }
  closeLayer($("#ev-pop"));
}

function show(id) {
  document
    .querySelectorAll(".screen")
    .forEach((el) => (el.hidden = el.id !== id));
  // 시작 화면(랜딩)과 리포트는 앱 컬럼을 벗어나 넓게 쓴다 (landing.css, style.css)
  if (id !== "report" && !$("#pay-sheet").hidden) closeLayer($("#pay-sheet"));
  // 이벤트 안내(#event)는 랜딩과 같은 넓은 화면을 쓴다
  const landingLike = id === "intro" || id === "event";
  document.body.classList.toggle("is-landing", landingLike);
  document.body.classList.toggle("is-wide", landingLike || $(`#${id}`).classList.contains("bg-gradient"));
  // 랜딩에서 로그인했거나 로그인 없이 쓰는 중이면 '내 리포트'로 가는 길을 보여 준다
  if (id === "intro") document.querySelectorAll("[data-my]").forEach((a) => (a.hidden = !signedIn()));
  if (id === "intro") setTimeout(maybeShowEventPop, 500);
  else if (!$("#ev-pop").hidden) closeLayer($("#ev-pop"));
  // 계정으로 로그인하지 않았으면(로그인 없이 쓰는 중이어도) 랜딩 위에 '로그인'을 보여 준다
  if (id === "intro") document.querySelectorAll("[data-login-link]").forEach((a) => (a.hidden = !!me.user));
  window.scrollTo(0, 0);
  trackScreen(id);
}

// --- 팝업 (로그인 시트·알림) ---------------------------------------------------------
// 열 때 포커스를 안으로 옮기고, 닫으면 연 자리로 돌려준다. Tab은 팝업 안에서만 돌고 Esc로 닫는다

const layers = [];

function openLayer(layer, focusTarget) {
  if (!layer.hidden) return;
  layers.push({ layer, returnTo: document.activeElement });
  layer.hidden = false;
  (focusTarget || layer.querySelector("button, a, input")).focus();
}

function closeLayer(layer) {
  const i = layers.findIndex((l) => l.layer === layer);
  layer.hidden = true;
  if (i < 0) return;
  const [{ returnTo }] = layers.splice(i, 1);
  if (returnTo && returnTo.isConnected && returnTo.offsetParent) returnTo.focus();
}

document.addEventListener("keydown", (e) => {
  const top = layers[layers.length - 1];
  if (!top) return;
  if (e.key === "Escape") return closeLayer(top.layer);
  if (e.key !== "Tab") return;
  const items = [...top.layer.querySelectorAll("button, a[href], input")].filter(
    (x) => !x.disabled && x.offsetParent,
  );
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

// 주소를 바꾸고 화면을 그린다. 이미 그 주소면 hashchange가 안 일어나서(예: #home에서 약관·선택 정보를 보던 중) 직접 그린다
function go(hash) {
  if (location.hash.replace("#", "") === hash) route();
  else location.hash = hash;
}

function showError(id, message) {
  const el = $(id);
  el.textContent = message || "";
  el.hidden = !message;
}

// --- 메일 연결 ---------------------------------------------------------------------

// 학교·회사 메일은 서버가 메일 서버(MX)를 보고 알아낸다 (도메인별로 한 번만 묻는다)
const detected = {};
// 사용자가 직접 고른 메일 종류 (자동 판단이 틀렸을 때)
const chosen = {};
let detectTimer = null;
// 학교·회사 메일일 때 고를 수 있는 종류
const KIND_CHOICES = [
  ["google_workspace", "Gmail 기반"],
  ["microsoft_365", "Outlook 기반"],
  ["hiworks", "하이웍스"],
  ["custom", "직접 입력"],
];

function isConsumerDomain(domain) {
  return providers.some((p) => p.domains.includes(domain));
}

function domainOf(email) {
  return (email.split("@")[1] || "").toLowerCase();
}

function providerFor(email) {
  const domain = domainOf(email);
  if (chosen[domain]) return providers.find((p) => p.id === chosen[domain]);
  return (
    providers.find((p) => p.domains.includes(domain)) ||
    detected[domain] ||
    (domain.includes(".") ? providers.find((p) => p.id === "custom") : null)
  );
}

function detectLater() {
  clearTimeout(detectTimer);
  const email = $("#connect-form").email.value.trim();
  const domain = domainOf(email);
  if (
    !/\.[a-z]{2,}$/.test(domain) ||
    detected[domain] ||
    providers.some((p) => p.domains.includes(domain))
  )
    return;
  detectTimer = setTimeout(async () => {
    try {
      detected[domain] = await api(
        `/api/providers/detect?email=${encodeURIComponent(email)}`,
      );
      if (domainOf($("#connect-form").email.value.trim()) === domain)
        renderGuide();
    } catch {
      // 알아내지 못하면 직접 입력 칸을 그대로 둔다
    }
  }, 500);
}

function renderKindPicker(domain, provider) {
  const picker = $("#kind-picker");
  // 네이버·Gmail 같은 개인 메일은 고를 필요가 없다
  picker.hidden =
    !provider || !/\.[a-z]{2,}$/.test(domain) || isConsumerDomain(domain);
  if (picker.hidden) return;
  const guessed =
    !chosen[domain] && detected[domain] && detected[domain].guessed;
  $("#kind-note").textContent = guessed
    ? "메일 서버 정보로 추정했어요. 다르면 바꿔 주세요."
    : "학교·회사 메일이 어떤 서비스 위에서 돌아가는지 골라 주세요.";
  const row = $("#kind-options");
  row.innerHTML = "";
  KIND_CHOICES.forEach(([id, label]) => {
    const b = Object.assign(document.createElement("button"), {
      type: "button",
      textContent: label,
      className: "chip",
    });
    b.setAttribute("aria-pressed", String(provider.id === id));
    b.addEventListener("click", () => {
      chosen[domain] = id;
      renderGuide();
    });
    row.append(b);
  });
}

function renderGuide() {
  const form = $("#connect-form");
  const provider = providerFor(form.email.value.trim());
  renderKindPicker(domainOf(form.email.value.trim()), provider);
  const guide = $("#provider-guide");
  const blocked = provider && !provider.auth.includes("password");
  $("#host-field").hidden = !provider || provider.id !== "custom";
  $("#password-label").textContent = provider
    ? provider.password_label
    : "앱 비밀번호";
  $('[form="connect-form"]').disabled = !!blocked;
  guide.classList.toggle("blocked", !!blocked);
  if (!provider || (!blocked && provider.steps.length === 0)) {
    guide.hidden = true;
    return;
  }
  guide.hidden = false;
  if (blocked) {
    guide.textContent = `${provider.name}은 비밀번호로 메일을 읽는 방식을 막아 두어 연동할 수 없어요. 다른 메일 주소로 해주세요.`;
    return;
  }
  guide.innerHTML = "";
  const title = document.createElement("p");
  title.textContent = `${provider.name}은 먼저 이렇게 준비해 주세요`;
  const ol = document.createElement("ol");
  provider.steps.forEach((step) => {
    const li = document.createElement("li");
    if (step.url) {
      li.append(
        Object.assign(document.createElement("a"), {
          href: step.url,
          target: "_blank",
          rel: "noopener",
          textContent: step.text,
        }),
      );
    } else {
      li.textContent = step.text;
    }
    ol.append(li);
  });
  guide.append(title, ol);
}

async function onConnect(event) {
  event.preventDefault();
  const form = event.target;
  const email = form.email.value.trim();
  showError("#connect-error", "");
  if (!email || !form.password.value)
    return showError("#connect-error", "메일 주소와 비밀번호를 입력해주세요.");
  if (!form.consented.checked)
    return showError("#connect-error", "메일 분석 동의에 체크해주세요.");
  const provider = providerFor(email);
  const button = $('[form="connect-form"]');
  button.disabled = true;
  button.textContent = "메일 서버에 연결하는 중…";
  // 통계에는 메일 서비스 종류만 보낸다 (주소·도메인은 보내지 않는다)
  const kind = provider ? provider.id : "unknown";
  track("connect_submit", { provider: kind });
  try {
    const { id } = await api("/api/reports", {
      method: "POST",
      body: JSON.stringify({
        email,
        password: form.password.value,
        provider: provider ? provider.id : null,
        host: form.host.value.trim() || null,
        port: Number(form.port.value) || 993,
        consented: true,
        // 로그인 없이 쓸 때는 약관 동의를 계정 대신 요청에 담는다
        terms: !!(guest && guest.terms),
      }),
    });
    track("analysis_start", { provider: kind });
    const navigation = performance.getEntriesByType("navigation")[0];
    if (navigation && navigation.type === "reload") {
      history.replaceState(null, "", `${location.pathname}${location.search}`);
      renderIntro();
    } else {
      route();
    }
    form.password.type = "password";
    $("#reveal").textContent = "보기";
    // 뒤로 가기가 비밀번호 입력 화면으로 돌아가지 않게 이 기록을 바꿔 치운다
    form.password.value = "";
    location.replace(`#r=${id}`);
  } catch (err) {
    track("connect_error", { provider: kind, status: err.status || 0 });
    showError("#connect-error", err.message);
  } finally {
    button.disabled = false;
    button.textContent = "분석 시작하기";
  }
}

// #sample: 샘플 리포트(결제 완료 상태)를 만들어 보여준다 (로그인 없이도 볼 수 있다)
// 결제 화면에서 열었으면 뒤로 가기·"내 리포트 확인하러 가기"가 그 결제 화면으로 돌아간다
let sampleFromPay = false;
function goBack(event) {
  event.preventDefault();
  sampleFromPay = false;
  history.back();
}

// 뒤로 가기: 앱 안에서 옮겨 온 기록이 있으면 진짜 뒤로(브라우저 뒤로 가기와 같게), 없으면(주소로 바로 열었을 때) 버튼의 href로.
// 기록마다 순번(idx)을 history.state에 적어 두고, 0보다 크면 이전 화면이 이 앱 안에 있다는 뜻이다
let navMax = 0;
function stampHistory() {
  if (history.state && typeof history.state.idx === "number") return;
  navMax += 1;
  history.replaceState({ idx: navMax }, "");
}
function canGoBack() {
  return !!(history.state && history.state.idx > 0);
}
document.addEventListener("click", (event) => {
  const back = event.target.closest && event.target.closest("a.back");
  if (!back || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey) return;
  if (!canGoBack()) return; // 앱 안 기록이 없으면 href대로
  event.preventDefault();
  history.back();
});

async function openSample() {
  const { id } = await api("/api/reports/sample", { method: "POST" });
  location.replace(`#r=${id}`);
}

// --- 로그인·약관 -------------------------------------------------------------------

let me = { user: null, login: {} };
// 통계용: 마지막으로 누른 로그인 버튼 (kakao·apple)
let loginMethod = "";

async function refreshMe() {
  me = await api("/api/me");
  return me;
}

function renderIntro() {
  show("intro");
  // 카카오 팝업이 막혀 화면 이동으로 로그인했다가 실패하면 #login-error로 돌아온다
  if (location.hash === "#login-error")
    openLoginSheet("로그인하지 못했어요. 다시 시도해 주세요.");
}

// mode "login": 이미 계정이 있는 사람이 랜딩의 '로그인'으로 연 경우. 가입 문구 없이 로그인만 묻는다
// (가입한 적 있는 계정은 로그인하면 약관·선택 정보 없이 바로 내 리포트로 간다: route)
function openLoginSheet(error, mode) {
  const login = mode === "login";
  $("#login-mock").hidden = (me.login || {}).mode !== "mock";
  // 이미 로그인 없이 쓰는 중이거나 로그인하러 왔으면 '로그인 없이 사용하기'는 뺀다
  $("#open-guest").hidden = !!guest || login;
  $("#login-note").hidden = login;
  $("#login-kakao-label").textContent = login ? "카카오로 로그인" : "카카오로 시작하기";
  $("#login-apple-label").textContent = login ? "Apple로 로그인" : "Apple로 계속하기";
  $("#login-desc").textContent = login
    ? "가입할 때 쓴 계정으로 로그인하면 내 리포트로 바로 가요." +
      (guest ? "\n이 브라우저에서 만든 리포트도 계정으로 옮겨 드려요." : "")
    : guest
      ? "로그인하면 이 브라우저에 저장한 리포트를 계정으로 옮겨 언제든 다시 볼 수 있어요."
      : "만든 리포트를 계정에 모아 두고 언제든 다시 볼 수 있어요.";
  $("#login-title").textContent = login ? "로그인" : "로그인하고 시작하기";
  $("#login-skip").hidden = true;
  saveAfter = null;
  showError("#login-error", error || "");
  if ($("#login-sheet").hidden) track("login_open");
  openLayer($("#login-sheet"), $('[data-login="kakao"]'));
}

function closeLoginSheet() {
  closeLayer($("#login-sheet"));
}

// 로그인 없이 사용하기 → 저장 안내 팝업 (저장이 막힌 브라우저면 경고를 같이 보여 준다)
function openGuestNotice(fromHelp) {
  closeLoginSheet();
  $("#guest-blocked").hidden = storageWorks();
  // 도움말에서 다시 볼 때는 안내만: 버튼을 '확인'으로
  $("#guest-ok").textContent = fromHelp ? "확인" : "확인하고 로그인 없이 시작";
  $("#guest-cancel").hidden = !!fromHelp;
  openLayer($("#guest-modal"), $("#guest-ok"));
}

// 로그인 없이 체험 시작: 안내 팝업 없이 게스트 토큰만 만든다 (저장 안내는 저장하려 할 때 보여 준다)
function startTrial() {
  guest = { token: newGuestToken(), terms: rememberedTerms() };
  saveGuest();
  track("login", { method: "trial" });
}

// 리포트를 저장하려 할 때(저장 버튼·PDF): 로그인하면 계정에 남는다고 묻는다. 로그인 안 하면 PDF만 받는다
let saveAfter = null;
function askSave(reason, then) {
  openLoginSheet();
  saveAfter = then || null;
  $("#login-title").textContent = "이 리포트, 저장할까요?";
  $("#login-desc").textContent =
    "지금은 이 브라우저에만 임시로 있어요.\n로그인하면 계정에 저장해서 언제든 다시 볼 수 있어요.";
  $("#login-skip").hidden = !then;
  track("save_prompt", { reason });
}

function onGuestConfirmed() {
  closeLayer($("#guest-modal"));
  if (guest) return;
  guest = { token: newGuestToken(), terms: rememberedTerms() };
  saveGuest();
  track("login", { method: "guest" });
  go("home");
}

// 로그인이 끝나면 (카카오 팝업 창 → postMessage, Apple → 응답) 약관 또는 홈으로
async function afterLogin() {
  closeLoginSheet();
  await refreshMe();
  if (me.user) track("login", { method: loginMethod || "unknown" });
  const agreed = (guest && guest.terms) || rememberedTerms();
  if (me.user && !me.user.terms && agreed) {
    try {
      await api("/api/terms", {
        method: "POST",
        body: JSON.stringify({ terms: true, privacy: true, age14: true }),
      });
      await refreshMe();
    } catch (err) {
      console.error("[IDly] 이 브라우저의 약관 동의를 계정에 남기지 못했어요", err);
    }
  }
  // 로그인 없이 만든 리포트를 계정으로 옮기고, 이 브라우저의 게스트 토큰은 지운다
  if (guest && me.user) {
    try {
      await api("/api/guest/claim", { method: "POST" });
      clearGuest();
    } catch (err) {
      console.error("[IDly] 게스트 리포트를 계정으로 옮기지 못했어요", err);
    }
  }
  // 리포트를 저장하려다 로그인했으면 그 리포트로 돌아간다 (약관이 남았으면 route가 먼저 묻는다)
  const back = currentId();
  location.hash = me.user && me.user.terms ? (back ? `r=${back}` : "home") : "terms";
  route();
}

// 카카오: 팝업 창에서 카카오 로그인 → 서버 콜백이 이 창에 결과를 알리고 닫힌다 (mongle 웹과 같은 인가 코드 방식)
function onKakaoLogin() {
  if (!(me.login || {}).kakao)
    return showError("#login-error", "카카오 로그인이 아직 설정되지 않았어요.");
  const w = 480;
  const h = 720;
  const popup = window.open(
    "/auth/kakao",
    "idly-kakao",
    `width=${w},height=${h},left=${(screen.width - w) / 2},top=${(screen.height - h) / 2}`,
  );
  // 팝업이 막히면 화면 이동으로 로그인한다 (콜백이 홈·약관으로 보내 준다)
  if (!popup) location.href = "/auth/kakao";
}

window.addEventListener("message", (e) => {
  if (e.origin !== location.origin || !e.data || e.data.type !== "idly-login")
    return;
  if (e.data.ok) return afterLogin();
  track("login_error", { method: "kakao" });
  showError("#login-error", e.data.message || "로그인하지 못했어요.");
});

// Apple: Sign in with Apple JS 팝업으로 id_token을 받아 서버에서 검증한다 (mongle 웹과 같은 방식)
let appleSdk = null;
function loadAppleSdk() {
  if (!appleSdk) {
    appleSdk = new Promise((resolve, reject) => {
      if (window.AppleID) return resolve();
      const script = document.createElement("script");
      script.src =
        "https://appleid.cdn-apple.com/appleauth/static/jsapi/appleid/1/ko_KR/appleid.auth.js";
      script.onload = () => resolve();
      script.onerror = () => {
        appleSdk = null;
        reject(new Error("Apple 로그인 스크립트를 불러오지 못했어요."));
      };
      document.head.append(script);
    });
  }
  return appleSdk;
}

async function onAppleLogin() {
  if (!(me.login || {}).apple)
    return showError("#login-error", "Apple 로그인이 아직 설정되지 않았어요.");
  showError("#login-error", "");
  try {
    const [cfg] = await Promise.all([
      api("/auth/apple/config"),
      loadAppleSdk(),
    ]);
    window.AppleID.auth.init({
      clientId: cfg.client_id,
      scope: "name email",
      redirectURI: cfg.redirect_uri,
      state: cfg.state,
      nonce: cfg.nonce,
      usePopup: true,
    });
    const res = await window.AppleID.auth.signIn();
    const idToken = res && res.authorization && res.authorization.id_token;
    if (!idToken) throw new Error("Apple 로그인에 실패했어요.");
    await api("/auth/apple/token", {
      method: "POST",
      body: JSON.stringify({ id_token: idToken, user: res.user || null }),
    });
    await afterLogin();
  } catch (err) {
    // 사용자가 팝업을 닫은 경우는 오류로 보지 않는다
    if (
      err &&
      (err.error === "popup_closed_by_user" ||
        err.error === "user_cancelled_authorize")
    )
      return;
    console.error("[IDly] Apple 로그인 실패", err);
    track("login_error", { method: "apple" });
    showError(
      "#login-error",
      (err && err.message) || "Apple 로그인에 실패했어요.\n다시 시도해 주세요.",
    );
  }
}

// 목업 로그인 (AUTH_MODE=mock): 누른 서비스 이름의 테스트 계정으로 로그인
async function onMockLogin(provider) {
  showError("#login-error", "");
  try {
    await api("/auth/mock", {
      method: "POST",
      body: JSON.stringify({ provider }),
    });
    await afterLogin();
  } catch (err) {
    showError("#login-error", err.message);
  }
}

function onLogin(provider) {
  loginMethod = provider;
  track("login_start", { method: provider });
  if ((me.login || {}).mode === "mock") return onMockLogin(provider);
  if (provider === "kakao") return onKakaoLogin();
  if (provider === "apple") return onAppleLogin();
  showError("#login-error", "아직 준비 중인 로그인이에요.");
}

function termsBoxes() {
  return [
    ...document.querySelectorAll(
      "#terms-form .agree-list input[type=checkbox]",
    ),
  ];
}

async function onTerms(event) {
  event.preventDefault();
  const form = event.target;
  showError("#terms-error", "");
  if (!(form.terms.checked && form.privacy.checked && form.age14.checked)) {
    return showError("#terms-error", "필수 항목에 모두 동의해 주세요.");
  }
  // 로그인 없이: 동의 시각을 이 브라우저에 두고, 리포트를 만들 때마다 서버에 함께 보낸다
  const agreedAt = new Date().toISOString();
  rememberTerms(agreedAt);
  if (!me.user && guest) {
    guest.terms = agreedAt;
    saveGuest();
    track("sign_up", { method: "guest" });
    return go("connect");
  }
  try {
    await api("/api/terms", {
      method: "POST",
      body: JSON.stringify({ terms: true, privacy: true, age14: true }),
    });
    track("sign_up", { method: loginMethod || "unknown" });
    await refreshMe();
    go("home");
  } catch (err) {
    showError("#terms-error", err.message);
  }
}

// --- 선택 정보 (내부 통계) ---------------------------------------------------------

// 처음(약관 뒤)에는 건너뛸 수 있고, 도움말에서 들어오면 고치거나 비워서 지울 수 있다
const aboutPicked = {};

function renderAbout() {
  const first = !me.user.profile_asked;
  const saved = me.user.profile || {};
  $("#about-back").hidden = first;
  $("#about-save").textContent = first ? "저장하고 시작하기" : "저장하기";
  $("#about-skip").textContent = first ? "건너뛰기" : "답한 내용 모두 지우기";
  $("#about-skip").hidden = !first && !Object.values(saved).some(Boolean);
  showError("#about-error", "");
  document.querySelectorAll("#about-form [data-field]").forEach((row) => {
    const field = row.dataset.field;
    aboutPicked[field] = saved[field] || null;
    row.replaceChildren(
      ...(config.profile_options[field] || []).map((value) => {
        const chip = el("button", "chip", value);
        chip.type = "button";
        chip.setAttribute("aria-pressed", String(aboutPicked[field] === value));
        // 다시 누르면 선택을 푼다 (답하지 않기)
        chip.addEventListener("click", () => {
          aboutPicked[field] = aboutPicked[field] === value ? null : value;
          row.querySelectorAll(".chip").forEach((c) =>
            c.setAttribute("aria-pressed", String(aboutPicked[field] === c.textContent)),
          );
        });
        return chip;
      }),
    );
  });
  show("about");
}

async function saveAbout(values) {
  showError("#about-error", "");
  try {
    await api("/api/profile", { method: "POST", body: JSON.stringify(values) });
    const first = !me.user.profile_asked;
    // 답했는지만 보낸다 (고른 값은 보내지 않는다)
    track(Object.values(values).some(Boolean) ? "profile_save" : first ? "profile_skip" : "profile_clear");
    await refreshMe();
    go(first ? "home" : "help");
  } catch (err) {
    showError("#about-error", err.message);
  }
}

// --- 홈 ----------------------------------------------------------------------------

const STATUS_LABEL = {
  실패: "실패",
  중단됨: "멈춤",
  "받는 중": "분석 중",
  "분석 중": "분석 중",
  대기: "분석 중",
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function reportRow(r) {
  const row = el("a", "rp-row home-row");
  row.href = `#r=${r.id}`;
  const when = new Date(r.created);
  const done = r.status === "완료";
  const state = !done
    ? STATUS_LABEL[r.status] || r.status
    : r.paid
      ? "열람 가능"
      : "결제 전";
  const body = el("div", "rp-row-body");
  const head = el("div", "rp-row-head");
  head.append(
    el("p", "rp-title", r.mailbox),
    el(
      "span",
      `state ${r.paid ? "state-paid" : done ? "state-unpaid" : "state-busy"}`,
      state,
    ),
  );
  const date = `${when.getFullYear()}. ${when.getMonth() + 1}. ${when.getDate()}.`;
  const detail = r.summary
    ? `계정 ${r.summary.accounts}개 · ${r.summary.money[0]}`
    : "";
  body.append(head, el("p", "rp-text", detail ? `${date} · ${detail}` : date));
  row.append(body);
  return row;
}

async function renderHome() {
  show("home");
  const list = $("#home-reports");
  let reports = [];
  let total = null;
  try {
    ({ reports, total } = await api("/api/my/reports"));
  } catch (err) {
    list.replaceChildren(el("p", "rp-empty", err.message));
    return;
  }
  // 응답을 받은 뒤에 비운다 (홈이 연달아 두 번 그려져도 목록이 겹치지 않게)
  list.replaceChildren();
  // 위쪽 한 줄: 이름, 메일함이 여러 개면 합계라고 알려 준다
  const who = me.user && me.user.name ? `${me.user.name}님의 메일함` : "내 메일함";
  // 로그인 없이 쓰는 중이면 저장 위치를 늘 알려 준다
  $("#guest-note").hidden = !!me.user;
  if (!me.user) {
    $("#guest-note-title").textContent = guestVolatile
      ? "저장이 막혀 있어 이 창에서만 볼 수 있어요"
      : "이 브라우저에만 저장돼요";
    $("#guest-note-text").textContent = guestVolatile
      ? "창을 닫으면 리포트를 다시 열 수 없어요.\n로그인하면 계정에 남길 수 있어요."
      : "브라우저 데이터를 지우거나 다른 기기에서 열면 리포트를 다시 볼 수 없어요.";
  }
  $("#home-hello").textContent = total && total.mailboxes > 1 ? `${who} ${total.mailboxes}개 합계` : who;
  // 결과가 있으면 하나만 크게: 구독 금액 → 보안 알림 → 안 쓰는 계정 → 찾은 계정 수 (서버 _money_line과 같은 순서)
  $("#home-teaser").hidden = !!total;
  $("#home-headline").hidden = !total;
  if (total) {
    const [label, sub] = total.money;
    setAccent($("#home-label"), label);
    $("#home-sub").textContent = sub;
  }
  if (!reports.length) {
    const empty = el("div", "home-empty");
    const owl = Object.assign(document.createElement("img"), { src: "/static/assets/owl-stand.png", alt: "", width: 88, height: 78 });
    empty.append(owl, el("p", "", "아래 '새 리포트 만들기'로 첫 리포트를 만들어 보세요."));
    list.append(empty);
  }
  // 지우기는 리포트 안(PDF 옆)에서만 한다. 목록에는 두지 않는다
  reports.forEach((r) => list.append(reportRow(r)));
}

// 홈 요약 문구 (한 문장은 한 색: 숫자만 따로 칠하지 않는다)
function setAccent(node, text) {
  node.textContent = text;
}

function renderBusiness() {
  const b = config.business || {};
  $("#business").textContent = [
    b.name && `운영 ${b.name}`,
    b.email && `문의 ${b.email}`,
    b.seller && `결제·판매 ${b.seller}`,
  ]
    .filter(Boolean)
    .join(" · ");
  $("#landing-email").textContent = b.email || "";
  $("#landing-copy").textContent = b.name ? `© ${b.name}` : "";
}

async function onLogout() {
  await api("/api/logout", { method: "POST" });
  track("logout");
  await refreshMe();
  location.hash = "";
  route();
}

// 도움말: 로그인 전에도 볼 수 있다 (계정 메뉴만 숨긴다)
function renderHelp() {
  $("#help-account").hidden = !me.user;
  $("#help-guest").hidden = !!me.user || !guest;
  $("#help-back").href = signedIn() ? "#home" : "#";
  show("help");
}

function onWithdraw() {
  openLayer($("#withdraw-modal"), $("#withdraw-cancel"));
}

async function onWithdrawConfirmed() {
  closeLayer($("#withdraw-modal"));
  await api("/api/me", { method: "DELETE" });
  track("withdraw");
  await refreshMe();
  location.hash = "";
  route();
}

// 리포트 지우기: 확인 창을 거쳐 지운 뒤 홈(로그인·체험 중) 또는 처음 화면으로.
// 리포트 화면에서는 지금 연 리포트, 홈 목록에서는 그 줄의 리포트를 지운다
let deleteId = null;
function onDeleteReport(id) {
  deleteId = typeof id === "string" ? id : currentId();
  showError("#delete-error", "");
  openLayer($("#delete-modal"), $("#delete-cancel"));
}

async function onDeleteConfirmed() {
  const id = deleteId;
  const ok = $("#delete-ok");
  ok.disabled = true;
  try {
    await api(`/api/reports/${id}`, { method: "DELETE" });
    track("report_delete");
    closeLayer($("#delete-modal"));
    location.hash = signedIn() ? "#home" : "";
    route();
  } catch (err) {
    showError("#delete-error", err.message);
  } finally {
    ok.disabled = false;
  }
}

// --- 리포트 상태별 화면 -------------------------------------------------------------

function renderScanning(r) {
  show("scanning");
  const interrupted = r.status === "중단됨";
  const failed = r.status === "실패" || interrupted;
  const n = (v) => (v || 0).toLocaleString("ko-KR");
  const pct = r.total
    ? Math.min(100, Math.round((r.fetched / r.total) * 100))
    : 0;
  $("#scan-title").textContent = interrupted
    ? "분석이 멈췄어요"
    : failed
      ? "분석하지 못했어요"
      : r.status === "분석 중"
        ? "계정을 찾고 있어요"
        : "메일을 읽고 있어요";
  // 분석 중에는 단계 안 진행률(메일 본문 확인 34/120, AI 판별 2/6)로 막대를 채운다
  const stepPct = r.step_total
    ? Math.min(100, Math.round((r.step_done / r.step_total) * 100))
    : null;
  $("#scan-bar").style.transform =
    `scaleX(${r.status === "분석 중" ? (stepPct ?? 100) / 100 : pct / 100})`;
  // 실패하면 진행 막대와 '자동으로 넘어가요' 안내를 숨기고, 오류 이유와 다시 연결하기만 남긴다
  $("#scan-track").hidden = failed;
  $("#scan-wait").hidden = failed;
  $("#scan-detail").textContent = failed
    ? interrupted
      ? "다시 연결하면 처음부터 다시 분석해요"
      : "아래 내용을 확인하고 다시 연결해 주세요"
    : r.status === "분석 중"
      ? `${r.step || "분석"} 중` +
        (r.step_total
          ? ` · ${n(r.step_done)}/${n(r.step_total)}`
          : ` · 메일 ${n(r.total)}통을 다 읽었어요`)
      : r.total
        ? `${n(r.total)}통 중 ${n(r.fetched)}통 읽음 (${pct}%)`
        : "메일 서버에 연결했어요";
  showError("#scan-error", failed ? r.error : "");
  // 실패하면 경고 아이콘으로 바꾼다
  $(".scan-core img").src = `/static/assets/${failed ? "ic-danger" : "ic-shield"}.svg`;
  $(".scan-ring").classList.toggle("stopped", failed);
  $("#scan-retry").hidden = !failed;
  // 다시 연결할 때 메일 주소는 채워 두고 앱 비밀번호만 새로 받는다
  if (failed && r.email) {
    const form = $("#connect-form");
    form.email.value = r.email;
    form.password.value = "";
    renderGuide();
    detectLater();
  }
}

async function renderResult(r) {
  const view = await api(`/api/reports/${r.id}/view`);
  if (view.paid) {
    $("#report-body").innerHTML = view.html;
    // 샘플은 로그인 없이도 볼 수 있다. 돌아갈 곳과 아래 안내를 샘플에 맞춘다
    const backToPay = r.sample && sampleFromPay;
    // 찾은 계정이 없으면 저장할 것이 없다: PDF·저장 대신 다른 메일로 다시 해 보게 한다
    const empty = !r.sample && !(r.summary && r.summary.accounts);
    $("#empty-note").hidden = !empty;
    $("#empty-retry").hidden = !empty;
    $("#report-title").textContent = r.sample ? "샘플 리포트 (예시)" : "계정 리포트";
    $("#report-back").href = signedIn() ? "#home" : "#";
    $("#report-back").onclick = backToPay ? goBack : null;
    $("#new-report").textContent = r.sample
      ? "내 메일로 리포트 만들기"
      : "다른 메일로 새 리포트 만들기";
    // 샘플을 보던 방문자는 랜딩으로 돌려보내지 않고 바로 메일 연결로 잇는다 (약관은 route가 먼저 받는다)
    $("#new-report").href = "#connect";
    $("#new-report").onclick = signedIn() ? null : () => startTrial();
    // 결제 화면에서 온 샘플: 내 리포트로 돌아가는 길만 둔다 (PDF·새 리포트 만들기는 뺀다)
    $("#new-report").parentElement.hidden = backToPay || empty;
    $("#pdf").hidden = backToPay || empty;
    $("#sample-back").hidden = !backToPay;
    $("#pdf").href = `/api/reports/${r.id}/pdf`;
    $("#pay-open").hidden = true;
    closePaySheet();
    $("#delete-report").hidden = r.sample || $("#pdf").hidden;
    // 체험(로그인 없이)으로 만든 리포트: 저장 줄을 보여 주고, PDF를 받으려 하면 먼저 로그인을 묻는다 (onPdf)
    const trial = !me.user && !r.sample;
    $("#save-bar").hidden = !trial || empty;
    $("#pdf").dataset.trial = trial ? "1" : "";
    for (const b of $("#report-body").querySelectorAll("[data-share]")) b.onclick = () => shareOffice(b);
    show("report");
    initOfficePop(r.id);
    if (r.sample) track("sample_view", { from: backToPay ? "pay" : "direct" });
    if (justPaid === r.id) {
      justPaid = null;
      $("#pdf").click();
    }
    return;
  }
  // 금액을 고르기 전: 가린 리포트(요약·숫자만)를 보여 주고 그 위에 금액 고르기 시트를 띄운다
  $("#report-body").innerHTML = view.html;
  $("#report-title").textContent = "계정 리포트";
  $("#report-back").href = signedIn() ? "#home" : "#";
  $("#report-back").onclick = null;
  for (const sel of ["#save-bar", "#empty-note", "#empty-retry", "#sample-back", "#pdf"]) $(sel).hidden = true;
  $("#new-report").parentElement.hidden = true;
  $("#pay-open").hidden = false;
  $("#delete-report").hidden = false;
  // 이름을 가린 목록을 누르면 '누구인지' 궁금한 바로 그때 시트를 연다
  for (const card of $("#report-body").querySelectorAll("[data-unlock]")) {
    const unlock = () => {
      track("locked_click", { section: card.dataset.unlock });
      openPaySheet();
    };
    card.onclick = unlock;
    card.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        unlock();
      }
    };
  }
  renderAmounts();
  $("#dev-confirm").hidden = !(config.debug && config.payment_mode !== "mock");
  show("report");
  openPaySheet();
  track("view_item", reportItem(0));
}

function openPaySheet() {
  if ($("#pay-sheet").hidden) track("pay_sheet_open");
  openLayer($("#pay-sheet"), $("#pay-options input"));
}

function closePaySheet() {
  closeLayer($("#pay-sheet"));
}

// 구독 서비스 제휴 문의: 보내면 서버가 조직 메일로 전달한다. 이 화면은 로그인 없이 열린다
function renderOffice() {
  $("#office-form").hidden = false;
  $("#office-done").hidden = true;
  $("#office-send").hidden = false;
  $("#office-home").hidden = true;
  showError("#office-error", "");
  show("office");
}

// --- 7일 PoC 참여 (docs/poc-7day-plan.md 실험 A) -----------------------------------
// 로그인 없이 연다. 서비스 줄(이름·이유·대체·바뀌었으면)을 최소 개수만큼 그려 두고 더 늘릴 수 있다.
// 구독권은 자유 입력, 받을 곳은 이메일과 휴대폰 번호 중 고른다.
// 어디서 왔는지(UTM)는 처음 들어온 주소에서 읽어 이 탭에 기억해 두고 참여할 때 같이 보낸다

const JOIN_SOURCE_KEY = "idly_join_source";
function rememberSource() {
  const params = new URLSearchParams(location.search);
  const source = {};
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "ref"]) {
    if (params.get(key)) source[key] = params.get(key).slice(0, 100);
  }
  try {
    if (Object.keys(source).length) sessionStorage.setItem(JOIN_SOURCE_KEY, JSON.stringify(source));
  } catch {}
}

function joinSource() {
  try {
    return JSON.parse(sessionStorage.getItem(JOIN_SOURCE_KEY) || "{}");
  } catch {
    return {};
  }
}

// 써 봤다는 캡처 한 장: 고르면 브라우저에서 긴 변 1280px JPEG로 줄여 holder.proof에 data URL로 둔다 (단계 3)
const PROOF_SIDE = 1280;
let proofSeq = 0;

function proofField(row) {
  const wrap = el("div", "field join-proof");
  wrap.append(el("span", "field-label", "써 봤다는 캡처 한 장"));
  const input = el("input");
  input.type = "file";
  input.accept = "image/*";
  input.hidden = true;
  input.name = "proof";
  const pick = el("button", "join-proof-pick", "캡처 붙이기");
  pick.type = "button";
  pick.setAttribute("aria-describedby", `join-proof-hint-${proofSeq}`);
  const preview = el("img", "join-proof-thumb");
  preview.alt = "";
  preview.hidden = true;
  const hint = el("span", "field-hint", "결제 내역, 가입·구독 메일, 앱의 내 계정 화면 중 하나면 돼요. 이름·카드번호는 가려도 괜찮아요.");
  hint.id = `join-proof-hint-${proofSeq++}`;
  pick.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    pick.disabled = true;
    pick.textContent = "줄이는 중…";
    try {
      row.proof = await shrinkImage(file);
      preview.src = row.proof;
      preview.hidden = false;
      pick.textContent = "다른 캡처로 바꾸기";
      showError("#join-error", "");
    } catch {
      row.proof = "";
      preview.hidden = true;
      pick.textContent = "캡처 붙이기";
      showError("#join-error", "이미지를 읽지 못했어요. 다른 캡처로 붙여 주세요.");
    } finally {
      pick.disabled = false;
      input.value = "";
      renderJoinReady(); // 줄이기가 끝난 뒤에야 캡처가 생기므로 여기서 버튼 색을 다시 정한다
    }
  });
  const line = el("div", "join-proof-line");
  line.append(pick, preview);
  wrap.append(input, line, hint);
  return wrap;
}

async function shrinkImage(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, PROOF_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/jpeg", 0.75);
}

// --- 참여 단계 (피그마 'image 10·11': 한 화면에 질문 하나, 아래 꽉 찬 버튼) ---
const JOIN_STEPS = 5;
let joinStep = 1;
let joinContact = "email";
let joinProofBox = null; // 단계 3의 캡처 칸. proof는 여기에 붙는다
let joinKeep = null; // 참여를 마치면 구독권·연락처를 기억해 두고 '다른 서비스 후기도 남기기'에 채운다

function joinForm() {
  return $("#join-form");
}

function joinReasonLen() {
  return joinForm().reason.value.replace(/\s+/g, " ").trim().length;
}

function joinPhoneOk(value) {
  return /^01[016789]\d{7,8}$/.test(value.replace(/[\s\-.()]/g, "").replace(/^\+82/, "0").replace(/^00/, "0"));
}

// 지금 단계에서 막히는 이유. 없으면 "" (버튼을 진하게 칠하는 데도 쓴다)
function joinStepProblem(step) {
  const form = joinForm();
  const reasonMin = config.poc?.reason_min || 20;
  const name = form.name.value.trim();
  if (step === 1 && !name) return ["써 봤던 서비스 이름을 적어 주세요.", form.name];
  if (step === 2 && joinReasonLen() < reasonMin) return [`'${name}'에서 실망했던 점을 ${reasonMin}자 이상 적어 주세요.`, form.reason];
  if (step === 3 && !joinProofBox?.proof) return [`'${name}'를 써 봤다는 캡처를 붙여 주세요.`, joinProofBox?.querySelector(".join-proof-pick")];
  if (step === 4 && !form.reward_other.value.trim()) return ["받고 싶은 구독권 이름을 적어 주세요.", form.reward_other];
  if (step === 5) {
    const contact = form.email.value.trim();
    if (joinContact === "phone" ? !joinPhoneOk(contact) : !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(contact))
      return [joinContact === "phone" ? "구독권을 받을 휴대폰 번호를 확인해 주세요." : "구독권을 받을 이메일을 확인해 주세요.", form.email];
    if (!form.privacy.checked || !form.share.checked) return ["필수 동의 두 가지에 체크해 주세요.", null];
  }
  return null;
}

function joinFail(message, focus) {
  clearJoinFieldError();
  showError("#join-error", message);
  if (!focus) return;
  const field = focus.closest(".field") || focus.closest(".join-step") || focus.parentElement;
  const note = el("p", "error field-error", message);
  note.id = "join-field-error";
  note.setAttribute("role", "alert");
  field.append(note);
  focus.setAttribute("aria-invalid", "true");
  focus.setAttribute("aria-describedby", [focus.getAttribute("aria-describedby"), note.id].filter(Boolean).join(" "));
  focus.focus();
}

// 버튼은 누를 수 있게 두고(누르면 이유를 알려 준다), 아직 못 넘어가면 회색으로만 칠한다
function renderJoinReady() {
  const ready = !joinStepProblem(joinStep) && !pocClosed();
  $("#join-next").classList.toggle("is-wait", !ready);
  $("#join-send").classList.toggle("is-wait", !ready);
  const count = $("#join-reason-count");
  const min = config.poc?.reason_min || 20;
  const n = joinReasonLen();
  count.textContent = n >= min ? `${n}자` : `${n}/${min}자 이상`;
  count.classList.toggle("ok", n >= min);
}

function showJoinStep(step, focus = true) {
  joinStep = step;
  document.querySelectorAll("#join-form .join-step").forEach((sec) => (sec.hidden = Number(sec.dataset.step) !== step));
  $("#join-step-no").textContent = `${step}/${JOIN_STEPS}`;
  $("#join-bar").style.width = `${(step / JOIN_STEPS) * 100}%`;
  const name = joinForm().name.value.trim();
  document.querySelectorAll("[data-join-svc]").forEach((x) => (x.textContent = name || "그 서비스"));
  $("#join-next").hidden = step === JOIN_STEPS;
  $("#join-send").hidden = step !== JOIN_STEPS;
  clearJoinFieldError();
  showError("#join-error", "");
  renderJoinReady();
  renderJoinClosed();
  window.scrollTo(0, 0);
  if (!focus) return;
  const first = document.querySelector(`#join-form .join-step[data-step="${step}"]`).querySelector("input:not([type=radio]):not([type=checkbox]), textarea");
  if (first && step !== 5) first.focus({ preventScroll: true });
  else $(`#join-s${step}-h`).focus?.({ preventScroll: true });
}

function nextJoinStep() {
  const problem = joinStepProblem(joinStep);
  if (problem) return joinFail(...problem);
  track("join_step", { step: joinStep });
  showJoinStep(joinStep + 1);
}

// 구독권 받을 곳: 이메일 / 휴대폰 번호. 같은 칸(name=email)을 쓰고 키보드·자동완성·안내만 바꾼다
function setJoinContact(kind, keepValue = false) {
  const form = joinForm();
  if (joinContact !== kind && !keepValue) form.email.value = "";
  joinContact = kind;
  const phone = kind === "phone";
  form.querySelector(`[name=contact_type][value=${kind}]`).checked = true;
  form.email.type = phone ? "tel" : "email";
  form.email.inputMode = phone ? "tel" : "email";
  form.email.autocomplete = phone ? "tel" : "email";
  form.email.placeholder = phone ? "010-1234-5678" : "you@example.com";
  $("#join-contact-icon").src = phone ? "/static/assets/ic-phone.svg" : "/static/assets/ic-at.svg";
}

let joinPrefill = null;
let ranking = { participants: 0, services: [] };
const RANK_SHOW_TOTAL = 10; // 참여자가 이만큼은 돼야 '○명 참여'를 보여 준다 (너무 적으면 오히려 비어 보인다)

async function loadRanking() {
  try {
    ranking = await api("/api/poc/ranking");
  } catch {
    return;
  }
  renderRanking();
}

// 앱스토어 차트처럼: 가로 띠(.rank-track)는 위 10개를 두 번 이어 붙여 끊김 없이 흐르게 하고, 띠를 누르면 전체 순위 시트를 연다
const RANK_STRIP = 10;
const serviceKey = (name) => name.replace(/\s+/g, "").toLowerCase();

// 앱 아이콘 자리: 서버가 도메인을 준 서비스(많이 쓰는 서비스)는 그 사이트의 로고를, 못 불러오거나 도메인이 없으면 첫 글자 타일을 둔다.
// 글자 타일 색은 이름으로 정해서 늘 같다
const LOGO_URL = (domain) => `https://www.google.com/s2/favicons?sz=128&domain=${encodeURIComponent(domain)}`;

function serviceIcon(name, domain) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  const letter = [...name.trim()][0] || "?";
  const icon = el("span", `rank-icon tone-${h % 5}`, domain ? "" : letter);
  icon.setAttribute("aria-hidden", "true");
  if (domain) {
    icon.classList.add("logo");
    const img = el("img");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.src = LOGO_URL(domain);
    img.addEventListener("error", () => {
      icon.classList.remove("logo");
      icon.replaceChildren(letter);
    });
    icon.append(img);
  }
  return icon;
}

// 같은 후기 수는 같은 순위 (1, 1, 1, 4 ...). '지금 1위'는 혼자 앞설 때만 붙인다 (동점이면 아직 1위가 없다)
function rankOf(s) {
  return 1 + ranking.services.filter((o) => o.count > s.count).length;
}

function soleLeader(s) {
  const [first, second] = ranking.services;
  return s === first && s.count > 0 && (!second || second.count < s.count);
}

function rankChip(s, i) {
  // 아직 아무도 안 적었으면(0명) 1위 표시를 하지 않는다
  const top = soleLeader(s);
  const chip = el("span", top ? "rank-chip top" : "rank-chip");
  chip.append(el("b", "rank-no", String(rankOf(s))), serviceIcon(s.name, s.domain), el("span", "rank-name", s.name), el("span", "rank-count", `${s.count}명`));
  return chip;
}

function renderRanking() {
  const has = ranking.services.length > 0;
  $("#ld-rank").hidden = !has;
  $("#join-rank").hidden = !has;
  const strip = ranking.services.slice(0, RANK_STRIP);
  for (const track of ["#ld-rank-track", "#join-rank-track"]) {
    // 두 벌을 이어 붙이고 -50%까지 흘리면 처음 자리로 돌아온다. 몇 개 안 될 때도 띠가 비지 않게 최소 두 벌
    const copies = strip.length < 5 ? 4 : 2;
    $(track).replaceChildren(...Array.from({ length: copies }, () => strip.map(rankChip)).flat());
    $(track).style.setProperty("--rank-dur", `${Math.max(16, strip.length * 4 * (copies / 2))}s`);
  }
  $("#ld-rank-total").textContent =
    ranking.participants >= RANK_SHOW_TOTAL ? `${ranking.participants.toLocaleString()}명 참여 중` : "";
  renderRankChart();
}

function renderRankChart() {
  const filled = new Set([serviceKey($("#join-form").name.value)].filter(Boolean));
  $("#rank-chart").replaceChildren(
    ...ranking.services.map((s, i) => {
      const top = soleLeader(s);
      const li = el("li", top ? "rank-row top" : "rank-row");
      li.append(el("b", "rank-row-no", String(rankOf(s))), serviceIcon(s.name, s.domain));
      const body = el("div", "rank-row-body");
      const name = el("p", "rank-row-name", s.name);
      const meta = el("p", "rank-row-meta", top ? `후기 ${s.count}명, 지금 1위` : `후기 ${s.count}명`);
      body.append(name, meta);
      const added = filled.has(serviceKey(s.name));
      const button = el("button", "rank-get", added ? "적는 중" : "후기 쓰기");
      button.dataset.label = added ? "적는 중" : "쓰기";
      button.type = "button";
      button.setAttribute("aria-pressed", String(added));
      button.setAttribute("aria-label", `${s.name} ${added ? "적는 중" : "후기 쓰기"}`);
      button.addEventListener("click", () => {
        track("join_rank_click", { service: s.name, rank: i + 1, where: location.hash === "#join" ? "join" : "landing" });
        closeLayer($("#rank-sheet"));
        if (location.hash === "#join") return prefillService(s.name);
        joinPrefill = s.name;
        go("join");
      });
      li.append(body, button);
      return li;
    }),
  );
  $("#rank-foot").textContent =
    ranking.participants >= RANK_SHOW_TOTAL
      ? `${ranking.participants.toLocaleString()}명이 남긴 후기 기준이에요. 1분마다 새로 세요.`
      : "참여한 분들의 후기 기준이에요. 1분마다 새로 세요.";
}

function openRankSheet(label) {
  track("join_rank_open", { from: label || "" });
  renderRankChart();
  openLayer($("#rank-sheet"), $("#rank-close"));
  $("#rank-chart").scrollTop = 0;
}

// 순위에서 서비스를 고르면 이름 칸을 채우고 바로 실망한 점(단계 2)으로 간다
function prefillService(name) {
  joinForm().name.value = name;
  renderRankChart();
  showJoinStep(2);
}

// 참여 마감 카운트다운: 마감 시각은 서버(config.poc.deadline)가 준다. 1초마다 [data-countdown]을 모두 고친다.
// 화면 낭독기가 매초 읽지 않게 시간 칸은 aria-live 없이 두고, 마감 날짜는 문구로 따로 보여 준다
let countdownTimer = null;

const pocClosed = () => !!config.poc?.deadline && Date.now() >= Date.parse(config.poc.deadline);

function countdownText(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(sec / 86400);
  const pad = (n) => String(n).padStart(2, "0");
  const hms = `${pad(Math.floor((sec % 86400) / 3600))}:${pad(Math.floor((sec % 3600) / 60))}:${pad(sec % 60)}`;
  return d ? `${d}일 ${hms}` : hms;
}

function tickCountdown() {
  if (!config.poc?.deadline) return;
  const left = Date.parse(config.poc.deadline) - Date.now();
  const closed = left <= 0;
  document.body.classList.toggle("poc-closed", closed);
  document.querySelectorAll("[data-countdown]").forEach((box) => {
    box.querySelector(".poc-count-label").textContent = closed ? "참여가 마감됐어요" : "마감까지";
    const time = box.querySelector("[data-countdown-time]");
    time.hidden = closed;
    const text = countdownText(left);
    if (!time.classList.contains("poc-tiles")) time.textContent = text;
    else if (time.dataset.text !== text) {
      // hypevibe 카운터처럼 숫자마다 칸. 화면 낭독기에는 칸 대신 한 줄 문구를 준다
      time.dataset.text = text;
      time.setAttribute("aria-label", text);
      time.replaceChildren(
        ...[...text].map((ch) => (/\d/.test(ch) ? el("i", "poc-tile", ch) : el("span", "poc-sep", ch === " " ? "" : ch))),
      );
    }
    box.classList.toggle("soon", !closed && left < 86400000);
  });
  if (closed) {
    clearInterval(countdownTimer);
    renderJoinClosed();
  }
}

function startCountdown() {
  clearInterval(countdownTimer);
  tickCountdown();
  if (!pocClosed()) countdownTimer = setInterval(tickCountdown, 1000);
}

function renderJoinClosed() {
  if (!pocClosed() || !$("#join-done").hidden) return;
  for (const button of [$("#join-next"), $("#join-send")]) {
    button.disabled = true;
    button.textContent = "참여가 마감됐어요";
  }
}

function clearJoinFieldError() {
  $("#join-field-error")?.remove();
  document.querySelectorAll('#join [aria-invalid="true"]').forEach((x) => {
    x.removeAttribute("aria-invalid");
    const rest = (x.getAttribute("aria-describedby") || "").split(" ").filter((id) => id && id !== "join-field-error");
    if (rest.length) x.setAttribute("aria-describedby", rest.join(" "));
    else x.removeAttribute("aria-describedby");
  });
}

// 흐르는 순위 띠: 멈춤 버튼(두 곳이 같이 멈춘다), 화면 밖이거나 탭이 가려지면 쉬게 한다
let rankPaused = false;

function setRankPaused(paused) {
  rankPaused = paused;
  document.body.classList.toggle("rank-paused", paused);
  document.querySelectorAll("[data-rank-pause]").forEach((b) => {
    b.setAttribute("aria-pressed", String(paused));
    b.textContent = paused ? "재생" : "멈춤";
    b.setAttribute("aria-label", paused ? "순위 띠 다시 흐르게" : "순위 띠 멈추기");
  });
}

function watchRankStrips() {
  document.querySelectorAll("[data-rank-pause]").forEach((b) => b.addEventListener("click", () => setRankPaused(!rankPaused)));
  if (!("IntersectionObserver" in window)) return;
  const io = new IntersectionObserver((entries) =>
    entries.forEach((e) => e.target.classList.toggle("offscreen", !e.isIntersecting)),
  );
  document.querySelectorAll(".rank-marquee").forEach((m) => io.observe(m));
}

// 처음 열 때(또는 참여를 마친 뒤 다시 열 때) 칸을 비우고 1단계부터. 적던 중에 다른 화면을 봤다 돌아오면 그대로 둔다
function resetJoin() {
  const form = joinForm();
  form.reset();
  joinProofBox = el("div", "join-proof-box");
  joinProofBox.append(proofField(joinProofBox));
  $("#join-proof-slot").replaceChildren(joinProofBox);
  const cap = config.poc?.reward_cap || 10000;
  $("#join-cap").textContent = cap % 10000 ? cap.toLocaleString() : `${cap / 10000}만`;
  setJoinContact(joinKeep?.kind || "email");
  if (joinKeep) {
    form.reward_other.value = joinKeep.reward;
    form.email.value = joinKeep.contact;
    form.privacy.checked = form.share.checked = true;
  }
  joinStep = 1;
}

function renderJoin() {
  const form = joinForm();
  if (!joinProofBox || form.hidden) resetJoin();
  form.hidden = false;
  $("#join-done").hidden = true;
  $("#join-again").hidden = true;
  $("#join-report").hidden = true;
  $("#join-home").hidden = true;
  document.querySelector("#join .join-head").hidden = false;
  document.querySelector("#join .join-bar").hidden = false;
  show("join");
  showJoinStep(joinStep, false);
  renderRanking();
  if (joinPrefill) {
    prefillService(joinPrefill);
    joinPrefill = null;
  }
  loadRanking();
}

async function onJoin(event) {
  event.preventDefault();
  const form = event.target;
  if (joinStep !== JOIN_STEPS) return nextJoinStep(); // 입력 칸에서 엔터를 누르면 다음 단계로
  // 앞 단계도 다시 확인한다 (뒤로 갔다가 지웠을 수 있다)
  for (let step = 1; step <= JOIN_STEPS; step++) {
    const problem = joinStepProblem(step);
    if (problem) {
      if (step !== joinStep) showJoinStep(step, false);
      return joinFail(...problem);
    }
  }
  const contact = form.email.value.trim();
  const reward = form.reward_other.value.trim();
  const service = {
    name: form.name.value.trim(),
    reason: form.reason.value.trim(),
    instead: form.instead.value.trim(),
    comeback: form.comeback.value.trim(),
    proof: joinProofBox.proof,
  };
  const button = $("#join-send");
  button.disabled = true;
  button.textContent = "보내는 중…";
  try {
    await api("/api/poc", {
      method: "POST",
      body: JSON.stringify({
        services: [service],
        reward: "",
        reward_other: reward,
        contact_type: joinContact,
        email: contact,
        privacy: form.privacy.checked,
        share: form.share.checked,
        source: joinSource(),
        website: form.website.value,
      }),
    });
    track("join_complete", { services: 1, reward, contact: joinContact, again: !!joinKeep });
    joinKeep = { reward, contact, kind: joinContact };
    loadRanking();
    form.hidden = true;
    document.querySelector("#join .join-head").hidden = true;
    document.querySelector("#join .join-bar").hidden = true;
    $("#join-done").hidden = false;
    button.hidden = true;
    $("#join-again").hidden = false;
    $("#join-report").hidden = false;
    $("#join-home").hidden = false;
    window.scrollTo(0, 0);
  } catch (err) {
    showError("#join-error", err.message);
  } finally {
    button.disabled = false;
    button.textContent = "참여하기";
    renderJoinClosed();
  }
}

async function onOffice(event) {
  event.preventDefault();
  const form = event.target;
  showError("#office-error", "");
  if (!form.company.value.trim()) return showError("#office-error", "회사·서비스명을 입력해 주세요.");
  if (!form.name.value.trim()) return showError("#office-error", "담당자명을 입력해 주세요.");
  if (!form.contact.value.trim()) return showError("#office-error", "연락받을 전화번호나 이메일을 입력해 주세요.");
  if (!form.employees.value) return showError("#office-error", "서비스 규모를 골라 주세요.");
  const button = $("#office-send");
  button.disabled = true;
  button.textContent = "보내는 중…";
  try {
    await api("/api/office-inquiry", {
      method: "POST",
      body: JSON.stringify({
        company: form.company.value,
        name: form.name.value,
        contact: form.contact.value,
        employees: form.employees.value,
        message: form.message.value,
        website: form.website.value,
      }),
    });
    form.reset();
    form.hidden = true;
    $("#office-done").hidden = false;
    button.hidden = true;
    $("#office-home").hidden = false;
    window.scrollTo(0, 0);
  } catch (err) {
    showError("#office-error", err.message);
  } finally {
    button.disabled = false;
    button.textContent = "문의 보내기";
  }
}

// 제휴 알림: 위쪽 요약을 지나 내려가면 위에서 내려오고, 닫으면 그 리포트에서는 다시 뜨지 않는다
const officePopClosed = new Set();
let officePopId = null;
const officePop = () => $("#report-body .rp-pop");

function paintOfficePop() {
  const pop = officePop();
  if (!pop || pop.classList.contains("leaving")) return;
  const band = $("#report-body .rp-band");
  const passed = !$("#report").hidden && !!band && band.getBoundingClientRect().bottom < innerHeight * 0.6;
  const next = !passed || officePopClosed.has(officePopId);
  if (pop.hidden && !next) {
    track("office_pop_view");
    // 실제 알림처럼 몇 초 뒤 저절로 올라간다 (리포트 내용을 계속 가리지 않게). 다시 뜨지 않는다
    clearTimeout(officePopTimer);
    officePopTimer = setTimeout(() => closeOfficePop(true), 6000);
  }
  pop.hidden = next;
}
let officePopTimer = null;

function closeOfficePop(auto) {
  const pop = officePop();
  clearTimeout(officePopTimer);
  if (!pop || pop.hidden) return;
  officePopClosed.add(officePopId);
  track(auto === true ? "office_pop_auto_hide" : "office_pop_close");
  pop.classList.add("leaving");
  setTimeout(() => {
    pop.hidden = true;
    pop.classList.remove("leaving");
  }, 260);
}

function initOfficePop(id) {
  officePopId = id;
  const pop = officePop();
  if (!pop) return;
  const link = pop.querySelector("a");
  link.draggable = false;
  pop.querySelector(".rp-pop-close").onclick = closeOfficePop;
  // 위로 밀어 올리면 닫힌다. 밀었을 때는 문의 링크가 열리지 않게 한다
  let startY = null;
  let dragged = false;
  pop.onpointerdown = (e) => {
    startY = e.clientY;
    dragged = false;
  };
  pop.onpointermove = (e) => {
    if (startY === null) return;
    const dy = Math.min(0, e.clientY - startY);
    if (dy < -6) dragged = true;
    pop.style.setProperty("--drag", `${dy}px`);
  };
  const endDrag = (e) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    pop.style.removeProperty("--drag");
    if (dy < -40) closeOfficePop();
  };
  pop.onpointerup = endDrag;
  pop.onpointercancel = endDrag;
  link.onclick = (e) => {
    if (dragged) e.preventDefault();
  };
  paintOfficePop();
}

addEventListener("scroll", () => requestAnimationFrame(paintOfficePop), { passive: true });
addEventListener("resize", paintOfficePop, { passive: true });
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !layers.length) closeOfficePop();
});

// 리포트 끝 'IDly 링크 보내기': 리포트 주소가 아니라 소개 페이지(첫 화면)만 나눈다 (리포트 id는 열람 권한이라 남에게 주지 않는다)
async function shareOffice(button) {
  const url = `${location.origin}/`;
  const text = "메일만 연결하면 가입한 서비스와 구독을 찾아 주는 IDly예요.";
  track("office_share_click", { method: navigator.share ? "native" : "copy" });
  try {
    if (navigator.share) return await navigator.share({ title: "IDly", text, url });
    await navigator.clipboard.writeText(`${text}
${url}`);
    const before = button.textContent;
    button.textContent = "링크를 복사했어요";
    setTimeout(() => (button.textContent = before), 2000);
  } catch (err) {
    if (err && err.name !== "AbortError") console.error("[IDly] 공유하지 못했어요", err);
  }
}

// --- 금액 고르기 ---------------------------------------------------------------
// 고른 금액 (null이면 아직 안 고름). 열 때 0원을 기본으로 골라 둔다
let payAmount = null;

// 0원 줄은 금액을 먼저 쓰고, 옆에 '무료로 이용하기'를 다른 색 꼬리표로 붙인다
function amountLabel(amount) {
  const span = el("span", "", won(amount));
  if (amount === 0) span.append(el("em", "pay-free", "무료로 이용하기"));
  return span;
}

// 서버가 준 금액마다 라디오 하나. 고르면 아래 '선택한 금액'과 버튼 문구가 바뀐다
function renderAmounts() {
  payAmount = config.amounts.includes(0) ? 0 : null;
  const box = $("#pay-options");
  box.innerHTML = "";
  for (const amount of config.amounts) {
    const input = Object.assign(document.createElement("input"), {
      type: "radio",
      name: "pay-amount",
      value: String(amount),
      checked: amount === payAmount,
    });
    input.addEventListener("change", () => {
      payAmount = amount;
      track("select_amount", { value: amount });
      setPayLabel();
    });
    const label = el("label", "pay-option");
    label.append(input, amountLabel(amount));
    box.append(label);
  }
  showError("#pay-error", "");
  setPayLabel();
}

function setPayLabel() {
  const button = $("#pay");
  const picked = payAmount !== null;
  button.disabled = !picked || Boolean(payPoll);
  button.textContent = !picked
    ? "금액을 골라 주세요"
    : payAmount === 0
      ? "무료로 리포트 보기"
      : `${won(payAmount)} 결제하고 리포트 보기`;
  $("#pay-picked").textContent = picked ? won(payAmount) : "-";
  // 결제할 때만 결제 대행사와 환불 안내를 붙인다
  const note = $("#pay-note");
  note.innerHTML = "";
  if (!picked) return;
  // 0원은 결제창 없이 바로 열린다: 결제·환불 안내는 결제할 때만
  if (payAmount === 0) return;
  note.append(
    el(
      "span",
      "",
      (config.payment_mode === "mock"
        ? "개발 모드라 실제로 결제되지 않아요.\n"
        : "결제하면 바로 전체 리포트가 열려요.\n디지털 콘텐츠라 열람 후 단순 변심 환불은 제한돼요.\n") +
        "결제는 해외 결제 대행사 Paddle에서 진행돼요. ",
    ),
    Object.assign(el("a", "", "환불 정책"), { href: "/legal/refund", target: "_blank", rel: "noopener" }),
  );
}

// 통계(GA 전자상거래)에 보내는 상품 정보: 상품은 전체 리포트 하나, 값은 고른 금액
function reportItem(price, currency = "KRW") {
  return {
    currency,
    value: price,
    items: [{ item_id: "full_report", item_name: "Full report", price, quantity: 1 }],
  };
}

async function load(id) {
  clearTimeout(pollTimer);
  let r;
  try {
    r = await api(`/api/reports/${id}`);
  } catch (err) {
    if (err.status === 404) return show("missing");
    // 서버가 잠깐 꺼졌거나 연결이 끊김: 분석 화면이면 알려 주고 계속 다시 묻는다
    if (!$("#scanning").hidden)
      $("#scan-detail").textContent =
        "서버와 연결이 끊겼어요 · 다시 연결하는 중";
    pollTimer = setTimeout(() => load(id), 3000);
    return;
  }
  if (r.status === "실패" || r.status === "중단됨") {
    console.group("%c[IDly] 메일 분석 실패", "color:#ee4e4e;font-weight:bold");
    console.error("오류:", r.error);
    if (r.debug) {
      console.error("실패 지점:", r.debug.failed_at);
      console.error(r.debug.traceback);
    }
    console.groupEnd();
  }
  // 분석 화면을 보고 있다가 끝난 경우만 센다 (홈에서 예전 리포트를 다시 열 때는 세지 않는다)
  const watching = !$("#scanning").hidden;
  if (r.status !== "완료") {
    if (watching && (r.status === "실패" || r.status === "중단됨"))
      track("analysis_fail", { reason: r.status === "실패" ? "failed" : "interrupted" });
    renderScanning(r);
    if (r.status !== "실패" && r.status !== "중단됨")
      pollTimer = setTimeout(() => load(id), 1500);
    return;
  }
  if (watching)
    track("analysis_complete", { result: r.summary && r.summary.accounts ? "found" : "empty" });
  await renderResult(r);
}

// --- 결제 (Paddle) ----------------------------------------------------------------

let payPoll = null;

// 결제사 웹훅이 들어와 결제가 확인될 때까지 기다린다 (최대 3분)
function waitForPayment(id) {
  clearInterval(payPoll);
  const button = $("#pay");
  button.disabled = true;
  button.textContent = "결제 확인 중…";
  const started = Date.now();
  payPoll = setInterval(async () => {
    try {
      const r = await api(`/api/reports/${id}`);
      if (r.paid) {
        clearInterval(payPoll);
        payPoll = null;
        trackPurchase(payAmount || 0);
        justPaid = id;
        await load(id);
      } else if (Date.now() - started > 180000) {
        clearInterval(payPoll);
        payPoll = null;
        setPayLabel();
        showError(
          "#pay-error",
          "결제 확인이 늦어지고 있어요.\n결제했다면 잠시 뒤 홈에서 다시 열어 보세요.\n계속 안 열리면 문의해 주세요.",
        );
      }
    } catch {
      // 잠깐의 연결 오류는 다음 확인에서 다시 본다
    }
  }, 2000);
}

// Paddle.js는 결제 버튼을 누를 때만 받는다 (모든 화면에 외부 스크립트를 싣지 않게)
let paddleReady = null;
let checkoutId = null; // 지금 결제창을 연 리포트 (Paddle 이벤트 콜백은 한 번만 등록된다)
let checkoutDone = null; // 결제 완료 이벤트의 data (통계에 실제 결제 금액·거래 번호를 보낸다)

// 할인 코드를 쓰면 정가와 다르므로 Paddle이 알려 준 금액을 먼저 쓴다
function trackPurchase(price) {
  const d = checkoutDone || {};
  checkoutDone = null;
  const total = Number(d.totals && d.totals.total);
  track("purchase", {
    ...reportItem(Number.isFinite(total) ? total : price, d.currency_code || "KRW"),
    ...(d.transaction_id ? { transaction_id: d.transaction_id } : {}),
  });
}

function loadPaddle(opts) {
  if (!paddleReady) {
    paddleReady = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdn.paddle.com/paddle/v2/paddle.js";
      s.onload = () => {
        if (opts.environment === "sandbox") window.Paddle.Environment.set("sandbox");
        window.Paddle.Initialize({
          token: opts.token,
          eventCallback: (e) => {
            if (e.name === "checkout.completed" && checkoutId) {
              checkoutDone = e.data;
              window.Paddle.Checkout.close();
              waitForPayment(checkoutId);
            }
          },
        });
        resolve(window.Paddle);
      };
      s.onerror = () => {
        paddleReady = null;
        reject(new Error("결제창을 불러오지 못했어요. 잠시 후 다시 시도해주세요."));
      };
      document.head.append(s);
    });
  }
  return paddleReady;
}

// 팀원·테스트용 링크(/?discount=코드)로 들어오면 그 할인 코드를 결제창에 자동 적용한다 (기간 한정 할인 대신).
// 로그인 리다이렉트를 거쳐도 남도록 이 탭의 sessionStorage에 둔다
const DISCOUNT_KEY = "idly.discount";

function rememberDiscount() {
  const params = new URLSearchParams(location.search);
  const code = params.get("discount");
  if (!code) return;
  try {
    sessionStorage.setItem(DISCOUNT_KEY, code.trim());
  } catch {}
  params.delete("discount");
  const rest = params.toString();
  history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
}

function savedDiscount() {
  try {
    return sessionStorage.getItem(DISCOUNT_KEY) || "";
  } catch {
    return "";
  }
}

async function openCheckout(opts, id) {
  const paddle = await loadPaddle(opts);
  checkoutId = id;
  // 고른 금액은 서버가 준 할인 코드로 맞춘다 (900원 discount0, 1,900원 discount1 …, 0원은 결제창을 열지 않는다). 지우거나 바꿀 수 없게 한다.
  // 할인이 없는 4,900원에만 팀원·테스트용 링크(/?discount=코드)의 코드를 붙인다
  const tierCode = opts.discountCode || "";
  const discountCode = tierCode || savedDiscount();
  paddle.Checkout.open({
    items: [{ priceId: opts.priceId, quantity: 1 }],
    customData: opts.customData,
    ...(opts.email ? { customer: { email: opts.email } } : {}),
    ...(discountCode ? { discountCode } : {}),
    settings: {
      displayMode: "overlay",
      locale: "ko",
      theme: "light",
      allowLogout: false,
      showAddDiscounts: !tierCode,
      allowDiscountRemoval: !tierCode,
    },
  });
}

async function onPay() {
  if (payAmount === null) return;
  const id = currentId();
  const amount = payAmount;
  const button = $("#pay");
  button.disabled = true;
  showError("#pay-error", "");
  try {
    const res = await api(`/api/reports/${id}/checkout`, {
      method: "POST",
      body: JSON.stringify({ amount }),
    });
    if (res.paid) {
      track(amount === 0 ? "choose_free" : "purchase", reportItem(amount));
      // 0원은 PDF를 바로 받게 하지 않는다 (결제 완료 때만 PDF를 연다)
      if (amount > 0) justPaid = id;
      return load(id);
    }
    track("begin_checkout", reportItem(amount));
    await openCheckout(res.paddle, id);
  } catch (err) {
    track("checkout_error", { status: err.status || 0, value: amount });
    showError("#pay-error", err.message);
  } finally {
    if (!payPoll) setPayLabel();
  }
}

async function onDevConfirm() {
  const id = currentId();
  await api(`/api/reports/${id}/dev-confirm`, { method: "POST" });
  justPaid = id;
  await load(id);
}

async function onPdf(event) {
  // 첫 PDF는 만드는 데 몇 초 걸린다. 그동안 버튼으로 알려준다
  event.preventDefault();
  const link = event.currentTarget;
  if (link.dataset.busy) return;
  if (link.dataset.trial && !me.user) {
    // 로그인 없이 PDF만 받기를 고르면 그때 내려받는다
    return askSave("pdf", () => {
      link.dataset.trial = "";
      link.click();
      link.dataset.trial = "1";
    });
  }
  link.dataset.busy = "1";
  link.textContent = "PDF 만드는 중…";
  try {
    const res = await fetch(link.href);
    if (!res.ok) throw new Error();
    const blob = await res.blob();
    const name =
      (res.headers.get("Content-Disposition") || "").match(
        /filename="(.+)"/,
      )?.[1] || "IDly-report.pdf";
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement("a"), {
      href: url,
      download: name,
    });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    link.textContent = "PDF 다운로드";
    track("pdf_download");
  } catch {
    track("pdf_error");
    link.textContent = "다시 시도";
  } finally {
    delete link.dataset.busy;
  }
}

// --- 시작 --------------------------------------------------------------------------

function currentId() {
  return new URLSearchParams(location.hash.slice(1)).get("r");
}

function route() {
  clearTimeout(pollTimer);
  clearInterval(payPoll);
  payPoll = null;
  const id = currentId();
  const hash = location.hash.replace("#", "");
  if (hash === "sample" && config.sample) return openSample();
  if (hash === "help") return renderHelp();
  if (hash === "office") return renderOffice();
  if (hash === "join") return renderJoin();
  if (hash === "event") {
    show("event");
    return loadRanking();
  }
  // 루트(/)와 #intro는 언제나 랜딩. 로그인했거나 체험 중이면 랜딩 위쪽 '내 리포트'로 홈(#home)에 간다
  if (hash === "" || hash === "intro") return renderIntro();
  // 샘플이 아닌 리포트·연결·홈은 로그인(또는 로그인 없이 사용하기)이 필요하다 (샘플 리포트 주소는 그냥 열린다)
  if (!me.user && !guest) return id ? load(id) : renderIntro();
  // 로그인 없이: 약관 동의만 받고, 선택 정보(내부 통계)는 계정이 없어 묻지 않는다
  if (!me.user) {
    if (!guest.terms) return show("terms");
    if (id) return load(id);
    if (hash === "connect") return show("connect");
    return renderHome();
  }
  if (!me.user.terms) return show("terms");
  // 약관 뒤 한 번: 선택 정보 (건너뛰면 다시 묻지 않는다)
  if (!me.user.profile_asked || hash === "about") return renderAbout();
  if (id) return load(id);
  if (hash === "connect") return show("connect");
  return renderHome();
}

async function init() {
  rememberDiscount();
  rememberSource();
  loadRanking();
  loadGuest();
  [config, providers] = await Promise.all([
    api("/api/config"),
    api("/api/providers"),
    refreshMe(),
  ]);
  initAnalytics(config.ga_id);
  startCountdown();
  initMetaPixel(config.meta_pixel_id);
  $("#contact-link").href =
    `mailto:${config.contact_email}?subject=${encodeURIComponent("[IDly 문의]")}`;
  $("#contact-mail").textContent = config.contact_email;
  document.querySelectorAll("[data-contact-mail]").forEach((a) => (a.href = $("#contact-link").href));
  renderBusiness();
  const form = $("#connect-form");
  form.email.addEventListener("input", () => {
    renderGuide();
    detectLater();
  });
  form.addEventListener("submit", onConnect);
  $("#terms-form").addEventListener("submit", onTerms);
  $("#office-form").addEventListener("submit", onOffice);
  $("#join-form").addEventListener("submit", onJoin);
  $("#join-form").addEventListener("input", (e) => {
    if (e.target.getAttribute("aria-invalid") === "true") clearJoinFieldError();
    showError("#join-error", "");
    renderJoinReady();
  });
  $("#join-form").addEventListener("change", (e) => {
    if (e.target.name === "contact_type") {
      setJoinContact(e.target.value);
      joinForm().email.focus();
    }
    renderJoinReady();
  });
  $("#join-next").addEventListener("click", nextJoinStep);
  $("#ev-pop-close").addEventListener("click", () => closeEventPop(false));
  $("#ev-pop-today").addEventListener("click", () => closeEventPop(true));
  $("#ev-pop .ev-pop-body").addEventListener("click", () => closeEventPop(false));
  $("#ev-pop").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeEventPop(false);
  });
  $("#join-again").addEventListener("click", () => {
    track("join_again");
    resetJoin();
    renderJoin();
    showJoinStep(1);
  });
  // 위 뒤로 가기: 2단계부터는 앞 단계로, 1단계에서는 원래대로 앞 화면으로
  $("#join-back").addEventListener("click", (e) => {
    if (joinForm().hidden || joinStep <= 1) return;
    e.preventDefault();
    showJoinStep(joinStep - 1);
  }, true);
  watchRankStrips();
  document.querySelectorAll("[data-rank-open]").forEach((b) =>
    b.addEventListener("click", () => openRankSheet(b.dataset.gaLabel)),
  );
  $("#rank-close").addEventListener("click", () => closeLayer($("#rank-sheet")));
  document.querySelectorAll("[data-fold]").forEach((button) =>
    button.addEventListener("click", () => {
      const body = document.getElementById(button.dataset.fold);
      const open = body.hidden;
      body.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
      button.textContent = open ? "접기" : "자세히";
    }),
  );
  $("#about-form").addEventListener("submit", (e) => {
    e.preventDefault();
    saveAbout(aboutPicked);
  });
  // 처음엔 건너뛰기, 나중엔 모두 지우기: 둘 다 빈 값으로 저장한다
  $("#about-skip").addEventListener("click", () => saveAbout({ age: null, gender: null, job: null }));
  // 전체 동의 ↔ 항목
  $("#terms-all").addEventListener("change", (e) =>
    termsBoxes().forEach((b) => (b.checked = e.target.checked)),
  );
  termsBoxes().forEach((b) =>
    b.addEventListener(
      "change",
      () => ($("#terms-all").checked = termsBoxes().every((x) => x.checked)),
    ),
  );
  // 랜딩의 시작 버튼들 (위 메뉴·첫 화면·맨 아래)
  document.querySelectorAll("[data-start]").forEach((b) =>
    b.addEventListener("click", () => {
      track("landing_start_click", { label: b.dataset.gaLabel || "" });
      // 체험처럼 바로 시작: 로그인은 묻지 않고 이 브라우저용 임시 사용자로 메일 연결까지 간다.
      // 저장(로그인)은 리포트를 다 본 뒤 저장하려 할 때 묻는다 (askSave). 약관 동의는 route가 먼저 받는다
      if (!signedIn()) startTrial();
      go("connect");
    }),
  );
  // 랜딩 안 이동(#ld-…)은 주소의 #을 바꾸지 않고 스크롤만 한다 (#은 화면 전환에 쓴다)
  document.querySelectorAll('.landing a[href^="#ld-"]').forEach((a) =>
    a.addEventListener("click", (e) => {
      e.preventDefault();
      const target = document.getElementById(a.getAttribute("href").slice(1));
      if (target) target.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }),
  );
  document.querySelectorAll("[data-sample-link]").forEach((a) => (a.hidden = !config.sample));
  $("#open-guest").addEventListener("click", () => openGuestNotice(false));
  $("#save-login").addEventListener("click", () => askSave("save_bar"));
  $("#login-skip").addEventListener("click", () => {
    const then = saveAfter;
    closeLoginSheet();
    track("save_skip");
    if (then) then();
  });
  $("#guest-ok").addEventListener("click", onGuestConfirmed);
  $("#guest-cancel").addEventListener("click", () => {
    closeLayer($("#guest-modal"));
    openLoginSheet();
  });
  $("#guest-info").addEventListener("click", () => openGuestNotice(true));
  // 홈 안내 카드·도움말의 '로그인하고 계정에 보관하기'
  document
    .querySelectorAll("[data-open-login]")
    .forEach((b) => b.addEventListener("click", () => openLoginSheet("", b.dataset.openLogin)));
  document
    .querySelectorAll("[data-login]")
    .forEach((b) =>
      b.addEventListener("click", () => onLogin(b.dataset.login)),
    );
  // 바깥을 누르면 팝업을 닫는다 (Esc는 openLayer 쪽에서 처리)
  document.querySelectorAll(".sheet-backdrop, .modal-backdrop").forEach((layer) =>
    layer.addEventListener("click", (e) => {
      if (e.target === layer) closeLayer(layer);
    }),
  );
  $("#logout").addEventListener("click", onLogout);
  $("#withdraw").addEventListener("click", onWithdraw);
  document.querySelectorAll("[data-delete-report]").forEach((b) => b.addEventListener("click", () => onDeleteReport()));
  $("#delete-ok").addEventListener("click", onDeleteConfirmed);
  $("#delete-cancel").addEventListener("click", () => closeLayer($("#delete-modal")));
  $("#withdraw-ok").addEventListener("click", onWithdrawConfirmed);
  $("#withdraw-cancel").addEventListener("click", () => closeLayer($("#withdraw-modal")));
  $("#pay").addEventListener("click", onPay);
  $("#pay-open").addEventListener("click", openPaySheet);
  $("#pay-sheet").addEventListener("click", (e) => {
    if (e.target === $("#pay-sheet")) closePaySheet();
  });
  $("#dev-confirm").addEventListener("click", onDevConfirm);
  // 메일 분석 동의: 눌러야 OpenAI 전송 내용이 펼쳐진다
  $("#consent-toggle").addEventListener("click", () => {
    const open = $("#consent-detail").hidden;
    $("#consent-detail").hidden = !open;
    $("#consent-toggle").setAttribute("aria-expanded", String(open));
    $("#consent-toggle").textContent = open ? "접기" : "자세히";
  });
  // 비밀번호 보기·숨기기 (앱 비밀번호를 옮겨 적을 때 틀리기 쉽다)
  $("#reveal").addEventListener("click", () => {
    const input = form.password;
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    $("#reveal").textContent = showing ? "보기" : "숨기기";
    $("#reveal").setAttribute("aria-pressed", String(!showing));
    $("#reveal").setAttribute(
      "aria-label",
      showing ? "비밀번호 보기" : "비밀번호 숨기기",
    );
  });
  $("#pdf").addEventListener("click", onPdf);
  $("#sample-back").addEventListener("click", goBack);
  if (!history.state || typeof history.state.idx !== "number") history.replaceState({ idx: 0 }, "");
  else navMax = history.state.idx;
  window.addEventListener("hashchange", () => {
    stampHistory();
    route();
  });
  route();
}

init();
