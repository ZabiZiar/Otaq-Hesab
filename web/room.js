"use strict";

const emptyState = () => ({ members: [], expenses: [], payments: [], absences: [], bills: [], vendorPayments: [] });

function localStamp() {
  const time = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now()}T${pad(time.getHours())}:${pad(time.getMinutes())}`;
}

function selectedStamp() {
  return `${selectedDay()}T${localStamp().slice(11)}`;
}

function timestampField(label, name, value, required = true) {
  return field(label, `<input name="${name}" type="datetime-local" dir="ltr" value="${esc(value)}" ${required ? "required" : ""}>`);
}

function timeLabel(value) {
  return `<time dir="ltr" datetime="${esc(value)}">${esc(value.replace("T", " · "))}</time>`;
}

function awayAt(member, stamp) {
  return state.absences.some((item) => item.member === member && item.departed <= stamp && (!item.returned || item.returned > stamp));
}

function attendanceChips(stamp, selected) {
  const people = state.members.filter(member => member.active !== 0 || selected?.has(member.id)).map((member) => {
    const away = awayAt(member.id, stamp);
    return `<label class="${away ? "away-chip" : ""}">
      <input type="checkbox" name="participants" value="${member.id}" ${(selected ? selected.has(member.id) : !away) ? "checked" : ""}>
      <bdi>${esc(member.name)}</bdi>${away ? '<small class="debt">غایب</small>' : ""}
    </label>`;
  }).join("");
  return `<fieldset><legend>لګښت پر چا ووېشل شي؟</legend>
    <div class="chips" data-participants>${people}</div>
    <button class="link presence-reset" type="button" data-action="present">د دې وخت حاضر کسان وټاکه</button>
    <p class="form-hint">له حاضر ملګري هم نښه لرې کولای شئ که په لګښت کې برخه ونه لري.</p>
  </fieldset>`;
}

function syncAttendance(form, manual = false) {
  const stamp = form.elements.stamp.value;
  if (!stamp) return;
  const wrapper = form.querySelector("[data-participants]");
  const checked = (!manual && form.dataset.manual)
    ? new Set(Array.from(wrapper.querySelectorAll("input:checked"), (item) => Number(item.value))) : null;
  const staged = document.createElement("div");
  staged.innerHTML = attendanceChips(stamp, checked);
  wrapper.replaceChildren(...staged.querySelector("[data-participants]").children);
  if (manual) delete form.dataset.manual;
}

function attendanceView() {
  const stamp = localStamp();
  const count = state.members.filter((member) => awayAt(member.id, stamp)).length;
  const rows = state.absences.map((item) => {
    const active = item.departed <= stamp && (!item.returned || item.returned > stamp);
    return `<div class="record-group">${detailRow(item, "absence", `${shownName(item.member)}${active ? " · له اتاقه بهر" : ""}`)}
      ${!item.returned && item.member === state.me ? `<button class="ghost" data-action="return" data-id="${item.id}">راتګ ثبتول</button>` : ""}
      ${item.returned ? `<small class="muted">راتګ ${timeLabel(item.returned)}</small>` : ""}
    </div>`;
  }).join("");
  return viewHeading("تګ او راتګ", '<button class="primary" data-action="absence">＋ تګ ثبتول</button>',
    `اوس ${count} ملګري له اتاقه بهر دي. د هر لګښت د وخت له مخې حاضر کسان وړاندیز کېږي.`) +
    panel("د تګ او راتګ ثبتونه", rows || empty("د تګ او راتګ ثبتونه به دلته ښکاره شي."));
}

function absenceForm(id, comingBack = false) {
  if (!requireMember()) return;
  const item = state.absences.find(record => record.id === id);
  if (item && item.member !== state.me) return;
  showDialog(comingBack ? "بېرته راتګ" : item ? "د تګ او راتګ وخت سمول" : "له اتاقه تګ", `<form>
    ${field("ملګری", `<input value="${esc(nameFor(state.me))}" readonly>`)}
    <div class="form-row">
      ${timestampField("د تګ نېټه او وخت", "departed", item?.departed || localStamp())}
      ${timestampField("د راتګ نېټه او وخت", "returned", item?.returned || (comingBack ? localStamp() : ""), comingBack)}
    </div>
    <p class="form-hint">که ملګری لا نه وي راغلی، د راتګ ځای تش پرېږدئ. وختونه د اتاق په محلي وخت ولیکئ.</p>
    ${formTail("خوندي کول")}${item ? `<button class="danger-button" type="button" data-action="remove-absence" data-id="${item.id}">ثبت ړنګول</button>` : ""}
    </form>`, (data) => {
    const record = { member: state.me, departed: data.get("departed"), returned: data.get("returned") };
    if (item) record.id = item.id;
    return save("/api/absences", record, "د تګ او راتګ ثبت خوندي شو.");
  });
}

function vendorGroups(month) {
  const groups = new Map();
  const billIndex = new Map();
  for (const bill of month.bills) {
    const key = bill.vendor.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    if (!groups.has(key)) groups.set(key, { name: bill.vendor, bills: [], payments: [], total: 0, paid: 0, people: new Map() });
    const group = groups.get(key);
    const item = { ...bill, paid: 0 };
    group.total += bill.amount;
    group.bills.push(item);
    billIndex.set(item.id, { group, item });
    for (const { member, amount } of bill.shares) {
      if (!group.people.has(member)) group.people.set(member, { id: member, share: 0, paid: 0 });
      group.people.get(member).share += amount;
    }
  }
  for (const payment of state.vendorPayments) {
    let group;
    let amount = 0;
    for (const allocation of payment.allocations) {
      const match = billIndex.get(allocation.bill);
      if (!match) continue;
      group = match.group;
      match.item.paid += allocation.amount;
      amount += allocation.amount;
    }
    if (!group) continue;
    group.paid += amount;
    group.payments.push({ ...payment, amount });
    if (!group.people.has(payment.payer)) group.people.set(payment.payer, { id: payment.payer, share: 0, paid: 0 });
    group.people.get(payment.payer).paid += amount;
  }
  return [...groups.values()];
}

function applyVendorBalances(month, totals) {
  for (const group of vendorGroups(month)) {
    for (const payment of group.payments) {
      const payer = totals.get(payment.payer);
      payer.paid += payment.amount;
      payer.net += payment.amount;
    }
    for (const bill of group.bills) {
      const base = Math.floor(bill.paid / bill.shares.length);
      const extras = bill.paid % bill.shares.length;
      bill.shares.forEach((share, index) => {
        const covered = base + Number(index < extras);
        const member = totals.get(share.member);
        member.share += covered;
        member.net -= covered;
      });
    }
  }
}

function vendorView(month) {
  const groups = vendorGroups(month).map((group) => {
    const remaining = group.total - group.paid;
    const people = [...group.people.values()].map(({ id, share, paid }) => {
      const difference = share - paid;
      return `<tr><th scope="row">${shownName(id)}</th><td>${money(share)}</td><td>${money(paid)}</td>
        <td class="${difference > 0 ? "debt" : difference < 0 ? "credit" : ""}">
        ${money(Math.abs(difference))}${difference < 0 ? " زیاتې" : ""}</td></tr>`;
    }).join("");
    const bills = group.bills.map(bill => `<div class="record-group">
      ${detailRow(bill, "bill", `پاتې ${money(bill.amount - bill.paid)}`)}
      ${bill.paid < bill.amount ? `<button class="ghost" data-action="vendor-pay" data-bill="${bill.id}" data-vendor="${esc(group.name)}">د بل ورکړه</button>` : ""}
    </div>`).join("");
    const payments = group.payments.map(payment => detailRow(payment, "vendor-payment", shownName(payment.payer))).join("");
    return panel(`<bdi>${esc(group.name)}</bdi>`, `<div class="vendor-totals">
      ${[["ټول بلونه", group.total, "ټول ثبت شوي بلونه چې په دې میاشت کې د دې دوکان په حساب کې دي."],
        ["دوکان ته ورکړل شوې", group.paid, "هغه پیسې چې ملګرو رښتیا دوکان ته ورکړې دي."],
        ["دوکان ته پاتې", remaining, topic.vendors[1]]].map(([title, amount, help]) => `<button class="ghost" data-action="vendor-info"
          data-title="${title}" data-help="${help}" data-amount="${amount}"><small>${title}</small><strong>${money(amount)}</strong></button>`).join("")}
      </div>
      <div class="table-wrap"><table class="vendor-table"><thead><tr><th>ملګری</th><th>خپله برخه</th><th>دوکان ته یې ورکړې</th><th>د خپلې برخې توپیر</th></tr></thead>
      <tbody>${people}</tbody></table></div>
      <h3 class="vendor-heading">بلونه</h3>${bills}
      <h3 class="vendor-heading">د ورکړو ثبتونه</h3>${payments || empty("دې دوکان ته لا کومه ورکړه نه ده ثبت شوې.")}`,
      remaining ? `<button class="ghost" data-action="vendor-pay" data-vendor="${esc(group.name)}">＋ دوکان ته ورکړه</button>` : "");
  }).join("");
  return viewHeading("د نانوایۍ او دوکان حساب", '<button class="primary" data-action="bill">＋ نوی بل</button>',
    topic.vendors[1]) +
    (groups || panel("د ټاکلې میاشتې بلونه", empty("د دې میاشتې د نانوایۍ یا دوکان بلونه به دلته ښکاره شي.")));
}

function billForm(id) {
  const item = state.bills.find(bill => bill.id === id);
  if (!(item && !item.owner && state.admin) && !requireMember()) return;
  if (item?.owner && item.owner !== state.me) return;
  const locked = item && state.vendorPayments.some(payment => payment.allocations.some(row => row.bill === id));
  const immutable = locked ? "readonly" : "";
  const stamp = item?.stamp || selectedStamp();
  const selected = item ? new Set(item.shares.map((share) => share.member)) : null;
  const vendors = [...new Set(state.bills.map((bill) => bill.vendor))];
  const vendorOptions = [...new Set(["نانوایي", ...vendors])].map((vendor) => `<option value="${esc(vendor)}"></option>`).join("");
  showDialog(item ? "بل سمول" : "د دوکان نوی بل", `<form ${item ? 'data-manual="true"' : ""}>
    ${field("نانوایي یا دوکان", `<input name="vendor" list="vendors" maxlength="50" value="${esc(item?.vendor || "نانوایي")}" ${immutable} required>`)}
    <datalist id="vendors">${vendorOptions}</datalist>
    ${field("د بل نوم", `<input name="title" maxlength="100" placeholder="لکه د اونۍ ډوډۍ" value="${esc(item?.title || "")}" autofocus required>`)}
    ${locked ? '<p class="form-hint">پر دې بل پیسې ورکړل شوې دي. نوم او مقدار یې بدلولای شې. د مبلغ او وېش د بدلولو لپاره لومړی ورکړې سمې کړه.</p>' :
      `<div class="form-row">${amountField(item ? item.amount / 100 : "")}${timestampField("د لګښت نېټه او وخت", "stamp", stamp)}</div>${attendanceChips(stamp, selected)}`}
    ${measureFields(item)}
    ${formTail("بل خوندي کول")}
    ${item ? `<button class="danger-button" type="button" data-action="remove-bill" data-id="${item.id}">بل ړنګول</button>` : ""}
    </form>`, (data) => {
    const participants = locked ? item.shares.map(share => share.member) : data.getAll("participants").map(Number);
    if (!participants.length) throw new Error("لږ تر لږه یو ملګری په وېش کې شامل کړئ.");
    const record = {
      vendor: data.get("vendor"), title: data.get("title"), amount: locked ? item.amount : amountInput(data.get("amount")),
      stamp: locked ? item.stamp : data.get("stamp"), participants, ...measureData(data),
    };
    if (item) record.id = item.id;
    return save("/api/vendor-bills", record, "د دوکان بل ثبت شو.");
  });
}

function vendorPaymentForm(details) {
  if (!requireMember()) return;
  const item = state.vendorPayments.find(payment => payment.id === Number(details.id));
  if (item && item.payer !== state.me) return;
  const month = item ? state.bills.find(bill => bill.id === item.allocations[0]?.bill)?.stamp.slice(0, 7) : monthInput.value;
  const groups = vendorGroups({ bills: state.bills.filter(bill => bill.stamp.startsWith(month || "-")) });
  const group = groups.find(candidate => candidate.name === details.vendor || candidate.payments.some(pay => pay.id === item?.id));
  if (!group) return;
  const specific = group.bills.find(bill => bill.id === Number(details.bill ?? (item?.allocations.length === 1 ? item.allocations[0].bill : 0)));
  const remaining = (specific ? specific.amount - specific.paid : group.total - group.paid) + (item?.amount || 0);
  if (remaining <= 0) { notify("دا پور بشپړ ورکړل شوی."); return; }
  showDialog(item ? "دوکان ته ورکړه سمول" : "دوکان ته خپله ورکړه ثبتول", `<form>
    <p class="form-hint"><bdi>${esc(group.name)}</bdi> · ${specific ? `<bdi>${esc(specific.title)}</bdi>` : "د میاشتې بلونه"} · تر ${money(remaining)} پورې</p>
    ${field("ورکوونکی", `<input value="${esc(nameFor(state.me))}" readonly>`)}
    <div class="form-row">${amountField((item?.amount || remaining) / 100)}${dateField(item?.day || now())}</div>
    ${formTail("ورکړه خوندي کول")}</form>`, (data) => {
    const record = { vendor: group.name, payer: state.me, amount: amountInput(data.get("amount")), day: data.get("day"), month };
    if (specific) record.bill = specific.id;
    if (item) record.id = item.id;
    return save("/api/vendor-payments", record, "دوکان ته ورکړه ثبت شوه.");
  });
}
