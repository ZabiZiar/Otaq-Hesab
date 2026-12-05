"use strict";

const $ = (selector) => document.querySelector(selector);
const categories = {
  food: ["خواړه", "◔"], groceries: ["د کور سودا", "◆"], rent: ["کرایه", "⌂"],
  bakery: ["د دوکان بلونه", "⌂"], utilities: ["بلونه", "ϟ"], cleaning: ["پاکوالی", "✧"], other: ["نور", "···"],
};
const formatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const monthInput = $("#month");
const dialog = $("#dialog");
let state = emptyState();
let view = "dashboard";
let code = "";
let authenticatedCode = "";
let active = false;
let watchRequest;
let watchTimer;
let nativeAuto = false;
let saving = false;
let pendingWrite;
let loginInFlight;
let revision = 0;
let toastTimer;
let dialogAction;

function now() {
  const local = new Date();
  return [local.getFullYear(), String(local.getMonth() + 1).padStart(2, "0"), String(local.getDate()).padStart(2, "0")].join("-");
}

monthInput.value = now().slice(0, 7);

function selectedDay() {
  return now().startsWith(monthInput.value) ? now() : monthInput.value + "-01";
}

function session(value) {
  try {
    if (value === undefined) return sessionStorage.getItem("room-code") || "";
    if (value) sessionStorage.setItem("room-code", value);
    else sessionStorage.removeItem("room-code");
  } catch {
    // The room works for the current page if browser storage is blocked.
  }
  return "";
}

function esc(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

const numeric = (value) => formatter.format(value / 100);
const money = (value) => `<bdi class="money">${numeric(value)}</bdi> <small>؋</small>`;
const nameFor = (id) => state.members.find((member) => member.id === id)?.name || "—";
const shownName = (id) => `<bdi>${esc(nameFor(id))}</bdi>`;
const dateLabel = (day) => `<time dir="ltr" datetime="${esc(day)}">${esc(day)}</time>`;

function currentMonth() {
  const month = monthInput.value;
  return {
    expenses: state.expenses.filter((item) => item.day.startsWith(month)),
    payments: state.payments.filter((item) => item.month === month),
    bills: state.bills.filter((item) => item.stamp.startsWith(month)),
  };
}

function balances(month) {
  const totals = new Map(state.members.map((member) => [member.id, { id: member.id, paid: 0, share: 0, net: 0 }]));
  for (const expense of month.expenses) {
    const payer = totals.get(expense.payer);
    payer.paid += expense.amount;
    payer.net += expense.amount;
    for (const share of expense.shares) {
      const member = totals.get(share.member);
      member.share += share.amount;
      member.net -= share.amount;
    }
  }
  for (const payment of month.payments) {
    totals.get(payment.sender).net += payment.amount;
    totals.get(payment.receiver).net -= payment.amount;
  }
  applyVendorBalances(month, totals);
  return [...totals.values()];
}

function suggestedTransfers(totals) {
  const creditors = totals.filter((item) => item.net > 0).sort((a, b) => b.net - a.net).map((item) => ({ ...item }));
  const debtors = totals.filter((item) => item.net < 0).sort((a, b) => a.net - b.net).map((item) => ({ ...item }));
  const transfers = [];
  let from = 0;
  let to = 0;
  while (from < debtors.length && to < creditors.length) {
    const debtor = debtors[from];
    const creditor = creditors[to];
    const amount = Math.min(-debtor.net, creditor.net);
    transfers.push({ sender: debtor.id, receiver: creditor.id, amount });
    debtor.net += amount;
    creditor.net -= amount;
    if (!debtor.net) from++;
    if (!creditor.net) to++;
  }
  return transfers;
}

function reportStatus(connected) {
  const status = $("#status");
  status.classList.toggle("offline", !connected);
  status.lastElementChild.textContent = connected ? "له اتاق سره نښتی" : "اړیکه پرې شوې";
}

async function request(path, data, { signal, operation } = {}) {
  const headers = { Authorization: `Bearer ${code}` };
  if (memberToken) headers["X-Otaq-Member"] = memberToken;
  const deadline = new AbortController();
  const abort = () => deadline.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, path.startsWith("/api/state?since=") ? 25000 : 10000);
  const options = { headers, cache: "no-store", signal: deadline.signal };
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
    if (operation) headers["X-Otaq-Operation"] = operation;
    options.method = "POST";
    options.body = JSON.stringify(data);
  }
  try {
    const response = await fetch(path, options);
    if (!response.ok) {
      const details = await response.json().catch(() => ({}));
      throw Object.assign(new Error(details.error || "معلومات خوندي نه شول. بیا هڅه وکړئ."), { status: response.status });
    }
    const result = response.status === 204 ? null
      : await (path.startsWith("/api/export") ? response.blob() : response.json());
    if (!signal?.aborted) reportStatus(true);
    return result;
  } catch (error) {
    if (signal?.aborted || error.status) throw error;
    reportStatus(false);
    throw new Error("له کوربه سره اړیکه پرې شوه. Hotspot او سرور وګورئ.");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

function stopUpdates() {
  clearTimeout(watchTimer);
  watchRequest?.abort();
  watchRequest = null;
}

function showGate(message = "") {
  stopUpdates();
  active = false;
  revision++;
  code = "";
  authenticatedCode = "";
  pendingWrite = null;
  session("");
  state = emptyState();
  if (dialog.open) dialog.close();
  $("#content").replaceChildren();
  $("#shell").hidden = true;
  $("#gate").hidden = false;
  $("#login").hidden = false;
  $("#choose-account").hidden = true;
  $("#gate-hint").textContent = "";
  memberToken = "";
  $("#code").value = "";
  $("#login-error").textContent = message;
  $("#code").focus();
}

async function login(attempt, automatic = false) {
  stopUpdates();
  const attemptRevision = ++revision;
  const sessionToken = automatic ? attempt : attempt.trim().toUpperCase();
  loginInFlight = sessionToken;
  code = sessionToken;
  nativeAuto = automatic;
  try {
    const access = await request("/api/people");
    if (attemptRevision !== revision) return;
    roomId = access.room;
    accountPeople = access.people;
    memberToken = readPreference("otaq-member-" + roomId);
    const verified = memberToken ? await request("/api/people") : access;
    if (attemptRevision !== revision) return;
    if (memberToken && !verified.me) {
      memberToken = "";
      setPreference("otaq-member-" + roomId, "");
    }
    document.documentElement.classList.toggle("native-auto", automatic);
    authenticatedCode = sessionToken;
    session(automatic ? "" : code);
    if (!verified.admin && !verified.me) {
      active = false;
      state = emptyState();
      $("#shell").hidden = true;
      $("#gate").hidden = false;
      $("#login").hidden = true;
      $("#choose-account").hidden = false;
      $("#gate-hint").textContent = "له اتاق سره نښتی · خپل نوم او شخصي کوډ وکاروه.";
      choosePerson();
      return;
    }
    const result = await request("/api/state");
    if (attemptRevision !== revision) return;
    state = result;
    active = true;
    authenticatedCode = sessionToken;
    session(automatic ? "" : code);
    document.documentElement.classList.toggle("native-auto", automatic);
    $("#gate").hidden = true;
    $("#shell").hidden = false;
    render();
  } catch (error) {
    if (attemptRevision !== revision) return;
    if (!automatic) showGate(error.message);
    else if (!active) $("#login-error").textContent = error.message;
    else reportStatus(false);
  } finally {
    if (loginInFlight === sessionToken) loginInFlight = null;
    if (attemptRevision === revision) refresh();
  }
}

async function refresh() {
  if (!active || watchRequest || saving || document.hidden) return;
  const control = new AbortController();
  watchRequest = control;
  const previous = revision;
  let delay = 350;
  try {
    const query = state.version ? "?since=" + encodeURIComponent(state.version) : "";
    const result = await request("/api/state" + query, undefined, { signal: control.signal });
    if (result && active && previous === revision && state.version !== result.version) {
      state = result;
      render(true);
      delay = 0;
    }
  } catch (error) {
    delay = 1800;
    if (error.status === 403 && previous === revision) {
      setPreference("otaq-member-" + roomId, "");
      memberToken = "";
      await login(code, nativeAuto);
    }
    if (error.status === 401 && previous === revision) {
      if (!nativeAuto) showGate(error.message);
      else {
        authenticatedCode = "";
        reportStatus(false);
      }
    }
  } finally {
    if (watchRequest === control) {
      watchRequest = null;
      if (active && !document.hidden) watchTimer = setTimeout(refresh, delay);
    }
  }
}

if (typeof window !== "undefined") {
  window.otaqNativeJoin = (token, automatic) => {
    if (loginInFlight === token || (authenticatedCode === token && nativeAuto === automatic)) return;
    if (saving) {
      setTimeout(() => window.otaqNativeJoin(token, automatic), 400);
      return;
    }
    login(token, automatic);
  };
}

function notify(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 3000);
}

const empty = (message) => `<p class="empty">${message}</p>`;
const panel = (title, body, action = "") => `<section class="panel"><div class="panel-head"><h2>${title}</h2>${action}</div>${body}</section>`;
const viewHeading = (title, action, detail = "") => `<header class="view-head"><div><h1>${title}</h1>${detail ? `<p>${detail}</p>` : ""}</div>${action}</header>`;

function expenseRows(expenses, manage = false) {
  if (!expenses.length) return empty("په دې میاشت کې لا کوم لګښت نشته.");
  return expenses.map(item => {
    const measurement = item.quantity ? ` · ${esc(item.quantity)} ${esc(item.unit)}` : "";
    const shares = manage ? ` · ${item.shares.length} برخه اخیستونکي` : "";
    return detailRow(item, "expense", `${shownName(item.payer)} · ${categories[item.category][0]}${measurement}${shares}`);
  }).join("");
}

function categoryBars(expenses) {
  const grouped = new Map();
  for (const item of expenses) grouped.set(item.category, (grouped.get(item.category) || 0) + item.amount);
  return [...grouped.entries()].sort((a, b) => b[1] - a[1]).map(([key, amount]) => ({
    label: categories[key][0], amount, attrs: `data-action="category" data-category="${key}"`,
  }));
}

function dashboard(month, totals) {
  const billed = month.bills.map((item) => ({ ...item, category: "bakery" }));
  const total = [...month.expenses, ...billed].reduce((sum, item) => sum + item.amount, 0);
  const vendorDebt = vendorGroups(month).reduce((sum, group) => sum + group.total - group.paid, 0);
  const pending = totals.reduce((sum, item) => sum + Math.max(item.net, 0), 0);
  return `<section class="hero">
    <div class="hero-copy"><h1>د اتاق ګډ حساب</h1><p class="hero-caption">د ټاکلې میاشتې ټول لګښت</p>
    <div class="hero-total"><bdi><b>${numeric(total)}</b></bdi><span>افغانۍ</span></div></div>
    <div class="hero-art" aria-hidden="true"><span class="orbit"></span><span class="receipt"><b>AFN</b><i></i><i></i><i></i><i></i></span></div>
  </section>
  <div class="metrics">
    ${[["members", "◉", state.members.filter(member => member.active).length],
        ["expenses", "▤", month.expenses.length + month.bills.length],
        ["settle", "⇄", money(pending)], ["vendors", "⌂", money(vendorDebt)]].map(([key, icon, value]) =>
          `<button class="metric" data-view="${key}"><span class="glyph" aria-hidden="true">${icon}</span><span><small>${topic[key][0]}</small>
          <strong>${value}</strong></span><span class="metric-arrow" aria-hidden="true">‹</span></button>`).join("")}
  </div>
  ${!state.members.length && state.admin ? panel("نوی اتاق", '<p class="muted">لومړی د اتاق د ملګرو نومونه ثبت او بلنه ورکړه.</p>', '<button class="primary" data-action="member">＋ ملګری زیاتول</button>') : ""}
  <div class="dashboard-grid">
    ${panel("وروستي لګښتونه", expenseRows(month.expenses.slice(0, 5)), '<button class="link" data-action="expenses">ټول لګښتونه ←</button>')}
    ${chart("لګښتونه د ډول له مخې", categoryBars([...month.expenses, ...billed]))}
  </div>
  ${chart("د اتاق د میاشتې حساب", [
    {label: "ټول لګښت", amount: total, attrs: 'data-action="expenses"'},
    {label: "خپلمنځي پاتې تصفیه", amount: pending, attrs: 'data-view="settle"'},
    {label: "دوکانونو ته پاتې", amount: vendorDebt, attrs: 'data-view="vendors"'},
  ])}`;
}

function memberCards(totals) {
  const makeCards = (present) => totals.filter(row => Boolean(state.members.find(item => item.id === row.id).active) === present)
    .map(member => {
      const person = state.members.find(item => item.id === member.id);
      return `<button type="button" class="member-card member-link" data-action="member-profile" data-id="${member.id}">
        <span class="entry-label">${avatar(person)}<strong>${shownName(member.id)}</strong><span aria-hidden="true">‹</span></span>
        <span class="member-values"><span>لګښت یې ورکړی <b>${money(member.paid)}</b></span><span>خپله برخه <b>${money(member.share)}</b></span></span>
        <strong class="${member.net > 0 ? "credit" : member.net < 0 ? "debt" : "muted"}">${creditLabel(member.net)} ${member.net ? money(Math.abs(member.net)) : ""}</strong>
      </button>`;
    }).join("");
  const current = makeCards(true), former = makeCards(false);
  return viewHeading("د اتاق ملګري", state.admin ? '<button class="primary" data-action="member">＋ ملګری زیاتول</button>' : "", topic.members[1]) +
    (current ? `<div class="members-grid">${current}</div>` : empty("فعال ملګري لا نه دي ثبت شوي.")) +
    (former ? `<h2 class="subsection-title">پخواني ملګري</h2><div class="members-grid">${former}</div>` : "");
}

function settleView(month, totals) {
  const suggestions = suggestedTransfers(totals);
  const transfers = suggestions.map((item) => `<div class="transfer">
    <div class="transfer-info"><strong>${shownName(item.sender)} دې ${shownName(item.receiver)} ته ورکړي</strong><span class="amount">${money(item.amount)}</span></div>
    ${item.sender === state.me ? `<button class="ghost" data-action="payment" data-receiver="${item.receiver}" data-amount="${item.amount}">ورکړه ثبتول</button>` : ""}
  </div>`).join("");
  const payments = month.payments.map(item => detailRow(item, "payment", `${shownName(item.sender)}، ${shownName(item.receiver)} ته`)).join("");
  return viewHeading("د حساب تصفیه", '<button class="primary" data-action="payment">＋ خپله ورکړه ثبتول</button>', topic.settle[1]) +
    panel("وړاندیز شوې ورکړې", transfers ? `<div class="settlement-list">${transfers}</div>` : empty("د دې میاشتې پاتې حساب صفر دی.")) +
    panel("ثبت شوې ورکړې", payments || empty("د دې میاشتې لپاره لا کومه ورکړه نه ده ثبت شوې."));
}

function render(preserveFocus = false) {
  const root = $("#content");
  const focused = document.activeElement;
  const index = preserveFocus && root.contains(focused)
    ? [...root.querySelectorAll("button")].findIndex((button) => button === focused) : -1;
  const month = currentMonth();
  const totals = balances(month);
  const views = {
    dashboard: () => dashboard(month, totals),
    expenses: () => expenseList(month),
    members: () => memberCards(totals),
    profile: () => memberProfile(month, totals),
    settle: () => settleView(month, totals),
    vendors: () => vendorView(month),
    attendance: () => attendanceView(),
  };
  root.innerHTML = views[view]();
  $("#account").textContent = state.me ? nameFor(state.me) : "زما حساب";
  if (index >= 0) {
    const candidate = root.querySelectorAll("button")[index];
    if (candidate?.dataset.action === focused.dataset.action && candidate?.dataset.id === focused.dataset.id) {
      candidate.focus({ preventScroll: true });
    }
  }
  for (const button of document.querySelectorAll("[data-view]")) {
    if (button.dataset.view === view) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
}

function navigate(next) {
  if (next === "expenses") categoryFilter = "";
  view = next;
  render();
  window.scrollTo(0, 0);
}

function showDialog(title, body, action = null) {
  pendingWrite = null;
  if (dialog.open) dialog.close();
  $("#dialog-title").textContent = title;
  $("#dialog-content").innerHTML = body;
  dialogAction = action;
  dialog.showModal();
}

const formTail = (label) => `<small class="form-error" role="alert"></small><button class="primary" type="submit">${label}</button>`;
const field = (label, element) => `<label class="field"><span>${label}</span>${element}</label>`;
const options = (selected) => '<option value="">ملګری وټاکئ</option>' +
  state.members.map((member) => `<option value="${member.id}" ${member.id === selected ? "selected" : ""}>${esc(member.name)}</option>`).join("");
const dateField = (day) => field("نېټه", `<input name="day" type="date" dir="ltr" value="${esc(day)}" required>`);
const amountField = (value) => field("پیسې (افغانۍ)", `<input name="amount" dir="ltr" inputmode="decimal" maxlength="12" value="${esc(value)}" placeholder="0.00" required>`);

function amountInput(value) {
  const normalized = value.trim().replace(/[۰-۹٠-٩]/g, (char) => String(char.charCodeAt(0) & 15)).replace("٫", ".");
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(normalized)) throw new Error("اندازه په عدد ولیکئ، لکه ۱۲۵ یا ۱۲۵٫۵۰.");
  const [whole, fraction = ""] = normalized.split(".");
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (amount < 1 || amount > 100_000_000) throw new Error("اندازه باید د ۰٫۰۱ او ۱٬۰۰۰٬۰۰۰ افغانیو ترمنځ وي.");
  return amount;
}

async function save(path, data, message) {
  if (saving) throw new Error("مخکینی ثبت لا خوندي کېږي.");
  const signature = path + JSON.stringify(data);
  if (!pendingWrite || pendingWrite.signature !== signature) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const operation = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    pendingWrite = { signature, operation };
  }
  const requestRevision = ++revision;
  saving = true;
  stopUpdates();
  try {
    const result = await request(path, data, { operation: pendingWrite.operation });
    if (!active || requestRevision !== revision) return;
    pendingWrite = null;
    state = result;
    dialog.close();
    if (data.month) monthInput.value = data.month;
    else if (data.day || data.stamp) monthInput.value = (data.day || data.stamp).slice(0, 7);
    render();
    notify(message);
  } finally {
    saving = false;
    refresh();
  }
}

function memberForm() {
  if (state.admin) invitationForm();
}

function expenseForm(id) {
  if (!requireMember()) return;
  const item = state.expenses.find(expense => expense.id === id);
  if (item && item.payer !== state.me) return;
  const choices = Object.entries(categories).filter(([key]) => key !== "bakery").map(([key, [label]]) =>
    `<option value="${key}" ${key === item?.category ? "selected" : ""}>${label}</option>`).join("");
  const oldDayWithoutTime = item && !item.stamp;
  const stamp = item?.stamp || (item ? item.day + "T12:00" : selectedStamp());
  const selected = item ? new Set(item.shares.map((share) => share.member)) : null;
  showDialog(item ? "لګښت سمول" : "نوی لګښت", `<form ${item ? 'data-manual="true"' : ""}>
    ${field("د لګښت نوم", `<input name="title" maxlength="100" placeholder="لکه د ماښام ډوډۍ" value="${esc(item?.title || "")}" autofocus required>`)}
    <div class="form-row">${amountField(item ? item.amount / 100 : "")}${timestampField("نېټه او وخت", "stamp", stamp)}</div>
    <div class="form-row">${field("ورکوونکی", `<input value="${esc(nameFor(state.me))}" readonly>`)}${field("د لګښت ډول", `<select name="category">${choices}</select>`)}</div>
    ${measureFields(item)}
    ${attendanceChips(stamp, selected)}
    ${oldDayWithoutTime ? '<p class="form-hint">په پخواني ثبت کې یوازې نېټه شته. که دقیق وخت درمعلوم وي، د وخت ځای بدل کړئ.</p>' : ""}
    ${formTail("خوندي کول")}
    ${item ? `<button class="danger-button" type="button" data-action="remove-expense" data-id="${item.id}">لګښت ړنګول</button>` : ""}
    </form>`, (data) => {
      const participants = data.getAll("participants").map(Number);
      if (!participants.length) throw new Error("لږ تر لږه یو ملګری په وېش کې شامل کړئ.");
      const time = data.get("stamp");
      const record = {
        title: data.get("title"), amount: amountInput(data.get("amount")),
        day: time.slice(0, 10), stamp: oldDayWithoutTime && time === stamp ? null : time, payer: state.me, ...measureData(data),
        category: data.get("category"), participants,
      };
      if (item) record.id = item.id;
      return save("/api/expenses", record, "لګښت خوندي شو.");
    });
}

function paymentForm(details) {
  if (!requireMember()) return;
  const item = state.payments.find(record => record.id === Number(details.id));
  if (item && item.sender !== state.me) return;
  const month = item?.month || monthInput.value;
  showDialog(item ? "ورکړه سمول" : "خپله ورکړه ثبتول", `<form>
    <p class="form-hint">دا ورکړه د <bdi dir="ltr">${esc(month)}</bdi> د حساب لپاره ثبتېږي.</p>
    <div class="form-row">${field("ورکوونکی", `<input value="${esc(nameFor(state.me))}" readonly>`)}${field("اخیستونکی", `<select name="receiver" required>${options(item?.receiver ?? Number(details.receiver))}</select>`)}</div>
    <div class="form-row">${amountField((item?.amount || Number(details.amount) || 0) / 100 || "")}${dateField(item?.day || now())}</div>
    ${formTail("ورکړه خوندي کول")}</form>`, (data) => {
      const receiver = Number(data.get("receiver"));
      if (state.me === receiver) throw new Error("ورکوونکی او اخیستونکی باید دوه بېل کسان وي.");
      const record = { sender: state.me, receiver, amount: amountInput(data.get("amount")), day: data.get("day"), month };
      if (item) record.id = item.id;
      return save("/api/payments", record, "ورکړه ثبت شوه.");
    });
}

function removeForm(kind, id) {
  showDialog("له حسابه ړنګول", `<form><p class="form-hint">په ړنګولو سره به د میاشتې حساب بیا محاسبه شي.</p>
    <small class="form-error" role="alert"></small><button class="danger-button" type="submit">هو، ړنګ یې کړه</button></form>`,
    () => save("/api/remove", { kind, id }, "له حسابه ړنګ شو."));
}

function shareRoom() {
  if (nativeAuto) {
    showDialog("د اتاق اتصال", '<p class="form-hint">له همدې Hotspot سره وصل ملګري اتاق حساب پرانیزي. د دوی اپ به اتاق پخپله پیدا کړي.</p>');
    return;
  }
  const local = ["127.0.0.1", "localhost"].includes(location.hostname);
  showDialog("د اتاق لینک", `<div class="field">
    <p class="form-hint">${local ? "د ملګرو لپاره په لینک کې د کوربه د شبکې IP ولیکئ. هغه IP د سرور په کړکۍ کې وګورئ." : "ملګري دې له هماغه Hotspot سره وصل شي. لینک او کوډ ورسره شریک کړئ."}</p>
    ${field("لینک", `<input id="share-url" dir="ltr" readonly value="${esc(location.origin + "/")}">`)}
    ${field("د اتاق کوډ", `<input id="share-code" dir="ltr" readonly value="${esc(code)}">`)}
    <button id="copy-share" class="ghost" type="button">لینک او کوډ کاپي کول</button>
    <button id="dialog-logout" class="ghost" type="button">له حسابه وتل</button>
    </div>`);
  $("#copy-share").addEventListener("click", async () => {
    const combined = `${location.origin}/\n${code}`;
    const clipboard = navigator.clipboard;
    if (clipboard) {
      try {
        await clipboard.writeText(combined);
        notify("لینک او کوډ کاپي شول.");
        return;
      } catch {
        // On local HTTP connections, offer a selectable text field.
      }
    }
    const field = document.createElement("textarea");
    field.value = combined;
    field.readOnly = true;
    field.dir = "ltr";
    field.setAttribute("aria-label", "د شریکولو لینک او کوډ");
    $("#copy-share").replaceWith(field);
    field.focus();
    field.select();
  });
  $("#dialog-logout").addEventListener("click", () => showGate());
}

async function exportMonth() {
  try {
    const blob = await request("/api/export?month=" + encodeURIComponent(monthInput.value));
    if (window.OtaqAndroid?.saveCsv) {
      window.OtaqAndroid.saveCsv("\ufeff" + await blob.text(), `Otaq-Hesab-${monthInput.value}.csv`);
      return;
    }
    if (window.navigator.userAgent.includes("OtaqGuest")) {
      notify("د CSV لپاره دا اتاق په Chrome کې پرانیزئ.");
      return;
    }
    const link = document.createElement("a");
    const address = URL.createObjectURL(blob);
    link.href = address;
    link.download = `Otaq-Hesab-${monthInput.value}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(address), 1000);
  } catch (error) {
    notify(error.message);
  }
}

$("#login").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  button.disabled = true;
  $("#login-error").textContent = "";
  await login($("#code").value);
  button.disabled = false;
});

dialog.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('button[type="submit"]');
  const errorLabel = form.querySelector(".form-error");
  if (button.disabled || !dialogAction) return;
  button.disabled = true;
  errorLabel.textContent = "";
  try {
    await dialogAction(new FormData(form));
  } catch (error) {
    errorLabel.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  const data = button.dataset;
  if (data.view) navigate(data.view);
  if (data.action === "expenses") navigate("expenses");
  if (data.action === "category") {
    categoryFilter = data.category;
    view = "expenses";
    render();
    window.scrollTo(0, 0);
  }
  if (data.action === "record") detailsFor(data.kind, Number(data.id));
  if (data.action === "member-profile") { profileId = Number(data.id); navigate("profile"); }
  if (data.action === "profile-edit") profileForm();
  if (data.action === "open-my-profile") { dialog.close(); profileId = state.me; navigate("profile"); }
  if (data.action === "invite") {
    const person = state.members.find(item => item.id === Number(data.id));
    if (state.admin && person) invitationForm(person);
  }
  if (data.action === "archive") {
    const person = state.members.find(item => item.id === Number(data.id));
    if (state.admin && person) archiveForm(person);
  }
  if (data.action === "my-account") accountMenu();
  if (data.action === "switch-account") selectAccount().catch(error => notify(error.message));
  if (data.action === "sign-out-person") signOutPerson();
  if (data.action === "expense") expenseForm(Number(data.id));
  if (data.action === "member") memberForm();
  if (data.action === "payment") paymentForm(data);
  if (data.action === "remove-payment") removeForm("payment", Number(data.id));
  if (data.action === "remove-expense") removeForm("expense", Number(data.id));
  if (data.action === "export") exportMonth();
  if (data.action === "present") syncAttendance(button.form, true);
  if (data.action === "absence") absenceForm(Number(data.id));
  if (data.action === "return") absenceForm(Number(data.id), true);
  if (data.action === "bill") billForm(Number(data.id));
  if (data.action === "vendor-pay") vendorPaymentForm(data);
  if (data.action === "vendor-info") showDialog(data.title,
    `<p class="form-hint">${esc(data.help)}</p><p class="vendor-detail-total">${money(Number(data.amount))}</p>`);
  if (data.action === "remove-absence") removeForm("absence", Number(data.id));
  if (data.action === "remove-bill") removeForm("bill", Number(data.id));
  if (data.action === "remove-vendor-payment") removeForm("vendor-payment", Number(data.id));
});
dialog.addEventListener("change", (event) => {
  const input = event.target;
  if (input.name === "participants") input.form.dataset.manual = "true";
  if (input.name === "stamp" && input.form.querySelector("[data-participants]")) syncAttendance(input.form);
});
if (typeof window !== "undefined") {
  appearance(readPreference("otaq-theme"));
  $("#theme").addEventListener("change", event => appearance(event.target.value));
  $("#choose-account").addEventListener("click", () => selectAccount().catch(error => notify(error.message)));
}
$("#add-expense").addEventListener("click", () => expenseForm());
$("#share").addEventListener("click", shareRoom);
$("#mobile-share").addEventListener("click", shareRoom);
$("#logout").addEventListener("click", () => { setPreference("otaq-member-" + roomId, ""); showGate(); });
$("#close-dialog").addEventListener("click", () => dialog.close());
monthInput.addEventListener("change", () => {
  if (!monthInput.value) monthInput.value = now().slice(0, 7);
  render();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopUpdates();
  else refresh();
});
if (typeof window !== "undefined") window.addEventListener("online", refresh);

if (session()) login(session());
