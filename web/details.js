"use strict";

const topic = {
  members: ["ملګري", "دغه شمېر د فعالو ملګرو دی. د هر ملګري پر نوم کلیک وکړه، ټاکلې میاشت کې یې لګښتونه، ورکړې او پاتې برخه وګوره."],
  expenses: ["ثبت شوي لګښتونه", "په ټاکلې میاشت کې د اتاق عادي لګښتونه او د دوکان ټول ثبت شوي بلونه. د هر ثبت جزئیات پرانیستلای شې."],
  settle: ["پاتې تصفیه", "خپلمنځي حساب ښيي چې څوک باید څومره واخلي یا ورکړي. دوکان ته لا ناداده پیسې دلته نه شمېرل کېږي."],
  vendors: ["دوکانونو ته پاتې", "د ثبت شوو بلونو له مجموعې څخه هغه پیسې کمېږي چې دوکان ته په رښتیا ورکړل شوې وي."],
};
const palette = ["violet", "mint", "peach", "blue", "pink", "gold", "teal"];
let categoryFilter = "";
let profileId = null;
let roomId = "";
let memberToken = "";
let accountPeople = [];

function readPreference(key) {
  try { return localStorage.getItem(key) || ""; } catch { return ""; }
}
function setPreference(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch { /* The active session can still be used. */ }
}

function appearance(mode) {
  const value = ["dark", "light", "system"].includes(mode) ? mode : "system";
  document.documentElement.dataset.theme = value;
  $("#theme").value = value;
  setPreference("otaq-theme", value);
}

function pinDigits(value) {
  return value.trim().replace(/[۰-۹٠-٩]/g, (letter) => String(letter.charCodeAt(0) & 15));
}
function pinField(label, name, value = "", secret = true) {
  return field(label, `<input name="${name}" dir="ltr" inputmode="numeric" type="${secret ? "password" : "text"}" minlength="6" maxlength="12" value="${esc(value)}" autocomplete="off" required>`);
}
function invitation() {
  const random = crypto.getRandomValues(new Uint32Array(1))[0];
  return String(10000000 + random % 90000000);
}
function choosePerson(preferred = null, error = "") {
  const members = accountPeople;
  const select = (members.length ? members : []).map(person =>
    `<option data-enrolled="${person.enrolled ? "1" : "0"}" value="${person.id}" ${person.id === preferred ? "selected" : ""}>${esc(person.name)}</option>`).join("");
  showDialog("خپل شخصي حساب پرانیزه", `<form id="person-signin">
    ${members.length ? field("خپل نوم وټاکه", `<select name="member" required><option value="">خپل نوم</option>${select}</select>`) : '<p class="muted">کوربه دې لومړی ستا نوم ثبت او د بلنې کوډ درکړي.</p>'}
    ${members.length ? `<div id="pin-fields">${pinField("شخصي کوډ", "pin")}</div>
    <small id="person-hint" class="form-hint">د لومړي ځل لپاره خپل نوم او د کوربه د بلنې کوډ وکاروه.</small>${formTail("ننوتل")}` : ""}
  </form>`, members.length ? async (data) => {
    const credentials = { member: Number(data.get("member")), pin: pinDigits(data.get("pin")) };
    if (data.has("newPin")) credentials.newPin = pinDigits(data.get("newPin"));
    const result = await request("/api/sign-in", credentials);
    memberToken = result.token;
    setPreference("otaq-member-" + result.room, memberToken);
    dialog.close();
    await login(code, nativeAuto);
  } : null);
  if (members.length) {
    const picker = $("#person-signin select");
    picker.addEventListener("change", suggestPinMode);
    suggestPinMode();
    if (error) $("#person-signin .form-error").textContent = error;
  }
}
function suggestPinMode() {
  const picker = $("#person-signin select");
  const first = picker.value && picker.selectedOptions[0].dataset.enrolled !== "1";
  $("#pin-fields").innerHTML = first
    ? pinField("د کوربه د بلنې کوډ", "pin") + pinField("خپل نوی شخصي کوډ", "newPin")
    : pinField("شخصي کوډ", "pin");
  $("#person-hint").textContent = first
    ? "د بلنې کوډ یو ځل کار کوي. نوی شخصي کوډ دې له بلنې بېل وي او یوازې له ځان سره یې وساته."
    : "خپل شخصي کوډ ولیکه. اپ به دې پر دې وسیله راتلونکي ځل وپېژني.";
}

async function selectAccount() {
  const result = await request("/api/people");
  accountPeople = result.people;
  roomId = result.room;
  choosePerson(state.me);
}
function requireMember() {
  if (state.me !== null && state.me !== undefined) return true;
  selectAccount().catch(error => notify(error.message));
  return false;
}

function avatar(person) {
  if (person.photo) return `<img class="avatar" src="${esc(person.photo)}" alt="">`;
  return `<span class="avatar" aria-hidden="true">${esc([...person.name][0] || "•")}</span>`;
}
function measureFields(item) {
  return `<div class="form-row">
    ${field("مقدار (اختیاري)", `<input name="quantity" inputmode="decimal" maxlength="11" dir="ltr" value="${esc(item?.quantity || "")}" placeholder="1.5">`)}
    ${field("د اندازې واحد", `<input name="unit" list="measure-units" maxlength="24" value="${esc(item?.unit || "")}" placeholder="کیلو">`)}
    <datalist id="measure-units"><option value="کیلو"><option value="ګرام"><option value="متر"><option value="لېټر"><option value="دانه"><option value="بسته"></datalist></div>`;
}
function measureData(data) {
  return { quantity: pinDigits(data.get("quantity") || "").replace("٫", "."), unit: data.get("unit") || "" };
}

function chart(title, rows, { hideEmpty = false } = {}) {
  const shown = hideEmpty ? rows.filter(row => row.amount) : rows;
  const max = Math.max(1, ...shown.map(row => row.amount));
  const content = shown.map((row, index) => {
    const color = palette[index % palette.length];
    const line = `<span class="chart-label"><span>${row.label}</span><strong>${money(row.amount)}</strong></span>
      <progress max="${max}" value="${row.amount}" aria-label="${esc(row.plain || "افغانۍ")}"></progress>`;
    return row.attrs ? `<button class="chart-row ${color}" ${row.attrs}>${line}</button>`
      : `<div class="chart-row ${color}">${line}</div>`;
  }).join("");
  return panel(title, content || empty("د دې میاشتې د ښودلو لپاره لا حساب نشته."));
}

function creditLabel(net) {
  return net > 0 ? "اخلي" : net < 0 ? "ورکوي" : "حساب برابر دی";
}

function expenseList(month) {
  const category = categories[categoryFilter];
  const all = !categoryFilter;
  const expense = all ? month.expenses : month.expenses.filter(item => item.category === categoryFilter);
  const bills = all || categoryFilter === "bakery" ? month.bills : [];
  const tabs = [["", "ټول"], ...Object.entries(categories).map(([key, [label]]) => [key, label])];
  const controls = tabs.map(([key, label]) => `<button class="ghost filter-chip" data-action="category" data-category="${key}"
     aria-pressed="${key === categoryFilter}">${label}</button>`).join("");
  const ordinary = expense.length ? expenseRows(expense, true) : empty("په دې ډول کې لګښت نشته.");
  const registeredBills = bills.map(item => detailRow(item, "bill", esc(item.vendor))).join("");
  return viewHeading(category ? category[0] : "د میاشتې لګښتونه",
    '<button class="ghost" data-action="export">CSV ښکته کول</button>', topic.expenses[1]) +
    `<div class="filters">${controls}</div>` + (categoryFilter === "bakery" ? "" : panel("عادي لګښتونه", ordinary)) +
    (all || categoryFilter === "bakery" ? panel("د دوکان بلونه", registeredBills || empty("بلونه نشته.")) : "");
}
function detailsFor(type, id) {
  const lists = { expense: state.expenses, bill: state.bills, payment: state.payments, "vendor-payment": state.vendorPayments, absence: state.absences };
  const item = lists[type]?.find(record => record.id === id);
  if (!item) return;
  const owner = ({ expense: item.payer, bill: item.owner, payment: item.sender, "vendor-payment": item.payer, absence: item.member })[type];
  const mine = owner === state.me && state.me != null || type === "bill" && owner == null && state.admin;
  const date = item.stamp || item.day || item.departed;
  const lines = [];
  if (owner != null) lines.push(["د ثبت مالک", shownName(owner)]);
  if (date) lines.push(["نېټه", timeLabel(date)]);
  if (item.amount) lines.push(["مبلغ", money(item.amount)]);
  if (item.category) lines.push(["ډول", categories[item.category][0]]);
  if (item.vendor) lines.push(["دوکان", esc(item.vendor)]);
  if (item.receiver) lines.push(["اخیستونکی", shownName(item.receiver)]);
  if (type === "absence") lines.push(["بېرته راتګ", item.returned ? timeLabel(item.returned) : "لا نه دی ثبت شوی"]);
  if (item.quantity) lines.push(["مقدار", `${esc(item.quantity)} ${esc(item.unit)}`]);
  if (item.shares) lines.push(["د برخه اخیستونکو وېش", item.shares.map(share => `<div>${shownName(share.member)} · ${money(share.amount)}</div>`).join("")]);
  if (item.allocations) lines.push(["د بلونو ورکړې", item.allocations.map(row => {
    const bill = state.bills.find(entry => entry.id === row.bill);
    return `<div>${esc(bill?.title || "بل")} · ${money(row.amount)}</div>`;
  }).join("")]);
  const labels = { expense: "عادي لګښت", bill: "د دوکان بل", payment: "خپلمنځي ورکړه", "vendor-payment": "دوکان ته ورکړه", absence: "تګ او راتګ" };
  const edits = { expense: "expense", bill: "bill", payment: "payment", "vendor-payment": "vendor-pay", absence: "absence" };
  const locked = type === "bill" && state.vendorPayments.some(record => record.allocations.some(row => row.bill === id));
  const values = lines.map(([key, value]) => `<dt>${key}</dt><dd>${value}</dd>`).join("");
  showDialog(item.title || labels[type], `<p class="form-hint">${labels[type]}${mine ? "" : " · یوازې د ثبت مالک یې بدلولای شي"}</p>
    <dl class="detail-list">${values}</dl>
    ${mine ? `<button type="button" class="primary" data-action="${edits[type]}" data-id="${id}" data-vendor="${esc(item.vendor || "")}">ثبت سمول</button>
    ${locked ? "" : `<button type="button" class="ghost" data-action="remove-${type}" data-id="${id}">ثبت ړنګول</button>`}` : ""}`);
}
function detailRow(item, type, subtitle = "") {
  const name = item.title ? esc(item.title) : type === "absence" ? "تګ او راتګ" : type === "payment" ? "خپلمنځي ورکړه" : "دوکان ته ورکړه";
  return `<button class="entry entry-link" data-action="record" data-kind="${type}" data-id="${item.id}">
    <span class="entry-label"><span class="entry-icon ${type === "bill" ? "food" : "payment"}" aria-hidden="true">${type === "absence" ? "◷" : "▤"}</span>
    <span><strong>${name}</strong><small class="muted">${subtitle}${subtitle ? " · " : ""}${timeLabel(item.stamp || item.day || item.departed)}</small></span></span>
    <span class="entry-end">${item.amount ? money(item.amount) : ""}<span aria-hidden="true">‹</span></span></button>`;
}
function memberProfile(month, totals) {
  const person = state.members.find(item => item.id === profileId);
  if (!person) return memberCards(totals);
  const total = totals.find(item => item.id === person.id);
  const spends = month.expenses.filter(item => item.payer === person.id || item.shares.some(share => share.member === person.id));
  const bills = month.bills.filter(item => item.owner === person.id || item.shares.some(share => share.member === person.id));
  const payments = month.payments.filter(item => item.sender === person.id || item.receiver === person.id);
  const shopPayments = vendorGroups(month).flatMap(group => group.payments).filter(item => item.payer === person.id);
  const absences = state.absences.filter(item => item.member === person.id);
  const actions = `<button class="ghost" data-view="members">‹ ملګري</button>
    ${person.id === state.me ? '<button class="primary" data-action="profile-edit">پروفایل سمول</button>' : ""}
    ${state.admin && person.active ? `<button class="ghost" data-action="invite" data-id="${person.id}">نوې بلنه</button>` : ""}
    ${state.admin ? `<button class="ghost" data-action="archive" data-id="${person.id}">${person.active ? "له فعال لېست څخه ایستل" : "بېرته فعالول"}</button>` : ""}`;
  return viewHeading(shownName(person.id), actions, "د ټاکلې میاشتې لګښتونه، ورکړې او د اتاق په حساب کې د دې ملګري برخه.") +
    `<div class="profile-banner">${avatar(person)}<div><h2>${shownName(person.id)}</h2>
    <p>${person.active ? "فعال ملګری" : "پخوانی ملګری"} · ${creditLabel(total.net)} ${total.net ? money(Math.abs(total.net)) : ""}</p></div></div>` +
    chart("د ملګري د میاشتې ګراف", [
      {label:"ورکړی لګښت", amount:total.paid}, {label:"خپله برخه", amount:total.share},
      {label:creditLabel(total.net), amount:Math.abs(total.net)},
    ]) + panel("لګښتونه او بلونه",
      (spends.map(item => detailRow(item, "expense", shownName(item.payer))).join("") + bills.map(item => detailRow(item, "bill", esc(item.vendor))).join("")) || empty("د دې میاشتې لګښتونه نشته.")) +
    panel("خپلمنځي او د دوکان ورکړې",
      (payments.map(item => detailRow(item, "payment", `${shownName(item.sender)} ← ${shownName(item.receiver)}`)).join("") +
      shopPayments.map(item => detailRow(item, "vendor-payment", esc(item.vendor))).join("")) || empty("د دې میاشتې ورکړې نشته.")) +
    panel("تګ او راتګ", absences.map(item => detailRow(item, "absence")).join("") || empty("د تګ او راتګ ثبت نشته."));
}

async function photoData(file) {
  if (!file || !file.size) return undefined;
  if (file.size > 15_000_000) throw new Error("تر ۱۵ MB کوچنی عکس وټاکئ.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 144;
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    const context = canvas.getContext("2d");
    context.fillStyle = "#e7eef4";
    context.fillRect(0, 0, 144, 144);
    context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, 144, 144);
    const encoded = canvas.toDataURL("image/jpeg", 0.76);
    return encoded.length > 32000 ? canvas.toDataURL("image/jpeg", 0.5) : encoded;
  } catch {
    throw new Error("د عکس لوستل ممکن نه شول. بل عکس وټاکئ.");
  } finally {
    URL.revokeObjectURL(url);
  }
}
function profileForm() {
  const person = state.members.find(item => item.id === state.me);
  if (!person) return;
  showDialog("خپل پروفایل سمول", `<form>${field("نوم", `<input name="name" value="${esc(person.name)}" maxlength="35" required>`)}
    ${field("د پروفایل عکس", '<input name="photo" type="file" accept="image/*">')}
    ${person.photo ? '<label><input name="removePhoto" type="checkbox"> اوسنی عکس لرې کول</label>' : ""}
    ${formTail("پروفایل خوندي کول")}</form>`, async (data) => {
    const photo = data.has("removePhoto") ? null : await photoData(data.get("photo"));
    const record = { name: data.get("name") };
    if (photo !== undefined) record.photo = photo;
    await save("/api/profile", record, "پروفایل خوندي شو.");
  });
}
function invitationForm(person = null) {
  showDialog(person ? "د ملګري نوې بلنه" : "ملګری زیاتول", `<form>
    ${person ? `<p>${shownName(person.id)}</p>` : field("د ملګري نوم", '<input name="name" maxlength="35" required>')}
    ${pinField("یوازې دې ملګري ته د بلنې کوډ ورکړه", "invite", invitation(), false)}
    <p class="form-hint">ملګری به د دې یو ځل کارېدونکي کوډ له لارې خپل شخصي کوډ جوړ کړي.${person ? " نوې بلنه پخوانی شخصي لاسرسی بندوي." : ""}</p>
    ${formTail("بلنه خوندي کول")}</form>`, async (data) => {
    const invite = pinDigits(data.get("invite"));
    const details = person ? { member: person.id, invite } : { name: data.get("name"), invite };
    await save(person ? "/api/invite" : "/api/members", details, "بلنه خوندي شوه.");
    showDialog("د ملګري د بلنې کوډ", `<p class="form-hint">دا کوډ هماغه ملګري ته ورکړه چې خپل حساب فعال کړي.</p>
      <input class="invite-code" dir="ltr" readonly value="${esc(invite)}" aria-label="د بلنې کوډ">`);
  });
}
function archiveForm(person) {
  const restoring = !person.active;
  showDialog(restoring ? "ملګری بېرته فعالول" : "ملګری له فعال لېست څخه ایستل",
    `<form><p>${shownName(person.id)}</p><p class="form-hint">پخواني لګښتونه، پورونه او ورکړې به په حساب کې پاتې وي.${restoring ? "" : " ملګری به په نویو لګښتونو کې په اتومات ډول نه ټاکل کېږي."}</p>
    ${formTail(restoring ? "فعالول" : "له لېست څخه ایستل")}</form>`,
    () => save("/api/archive", { member: person.id, active: restoring }, restoring ? "ملګری فعال شو." : "ملګری له فعال نوملړ څخه ووت."));
}


function accountMenu() {
  if (!state.me) {
    selectAccount().catch(error => notify(error.message));
    return;
  }
  showDialog("زما شخصي حساب", `<p>${shownName(state.me)}</p>
    <div class="account-actions">
      <button type="button" class="primary" data-action="open-my-profile">زما معلومات</button>
      <button type="button" class="ghost" data-action="profile-edit">پروفایل سمول</button>
      <button type="button" class="ghost" data-action="switch-account">بل شخصي حساب</button>
      <button type="button" class="ghost" data-action="sign-out-person">له شخصي حسابه وتل</button>
    </div>`);
}
function signOutPerson() {
  setPreference("otaq-member-" + roomId, "");
  memberToken = "";
  dialog.close();
  login(code, nativeAuto);
}
