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
  const people = state.members.map((member) => {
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
    return `<div class="entry">
      <div class="entry-label"><span class="entry-icon ${active ? "food" : "payment"}" aria-hidden="true">⌂</span>
      <div><strong>${shownName(item.member)}${active ? ' <small class="debt">له اتاقه بهر</small>' : ""}</strong>
      <small class="muted">تګ ${timeLabel(item.departed)}</small>
      <small class="muted">راتګ ${item.returned ? timeLabel(item.returned) : "لا نه دی ثبت شوی"}</small></div></div>
      <div class="entry-end">
        ${!item.returned ? `<button class="ghost" data-action="return" data-id="${item.id}">راتګ</button>` : ""}
        <button class="icon-button" data-action="absence" data-id="${item.id}" aria-label="د تګ او راتګ وخت سمول">✎</button>
      </div>
    </div>`;
  }).join("");
  return viewHeading("تګ او راتګ", '<button class="primary" data-action="absence">＋ تګ ثبتول</button>',
    `اوس ${count} ملګري له اتاقه بهر دي. د هر لګښت د وخت له مخې حاضر کسان وړاندیز کېږي.`) +
    panel("د تګ او راتګ ثبتونه", rows || empty("د تګ او راتګ ثبتونه به دلته ښکاره شي."));
}

function absenceForm(id, comingBack = false) {
  if (!state.members.length) {
    notify("لومړی د اتاق ملګری ثبت کړئ.");
    memberForm();
    return;
  }
  const item = state.absences.find((record) => record.id === id);
  showDialog(comingBack ? "بېرته راتګ" : item ? "د تګ او راتګ وخت سمول" : "له اتاقه تګ", `<form>
    ${field("ملګری", `<select name="member" required>${options(item?.member)}</select>`)}
    <div class="form-row">
      ${timestampField("د تګ نېټه او وخت", "departed", item?.departed || localStamp())}
      ${timestampField("د راتګ نېټه او وخت", "returned", item?.returned || (comingBack ? localStamp() : ""), comingBack)}
    </div>
    <p class="form-hint">که ملګری لا نه وي راغلی، د راتګ ځای تش پرېږدئ. وختونه د اتاق په محلي وخت ولیکئ.</p>
    ${formTail("خوندي کول")}${item ? `<button class="danger-button" type="button" data-action="remove-absence" data-id="${item.id}">ثبت ړنګول</button>` : ""}
    </form>`, (data) => {
    const record = { member: Number(data.get("member")), departed: data.get("departed"), returned: data.get("returned") };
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
    const bills = group.bills.map((bill) => `<div class="entry">
      <div class="entry-label"><span class="entry-icon food" aria-hidden="true">▤</span>
      <div><strong><bdi>${esc(bill.title)}</bdi></strong><small class="muted">${timeLabel(bill.stamp)} · ${bill.shares.map((share) => shownName(share.member)).join("، ")}</small></div></div>
      <div class="entry-end"><div><span class="amount">${money(bill.amount)}</span><small class="subtle vendor-date">پاتې ${money(bill.amount - bill.paid)}</small></div>
      ${bill.paid < bill.amount ? `<button class="ghost" data-action="vendor-pay" data-bill="${bill.id}" data-vendor="${esc(group.name)}" aria-label="د دې بل ورکړه ثبتول">＋</button>` : ""}
      ${bill.paid === 0 ? `<button class="icon-button" data-action="bill" data-id="${bill.id}" aria-label="بل سمول">✎</button>` : ""}</div></div>`).join("");
    const payments = group.payments.map((payment) => `<div class="entry">
      <div class="entry-label"><span class="entry-icon payment" aria-hidden="true">⇄</span>
      <div><strong>${shownName(payment.payer)} دوکان ته ورکړل</strong><small class="muted">${dateLabel(payment.day)}</small></div></div>
      <div class="entry-end"><span class="amount">${money(payment.amount)}</span>
      <button class="icon-button" data-action="remove-vendor-payment" data-id="${payment.id}" aria-label="ورکړه ړنګول">×</button></div></div>`).join("");
    return panel(`<bdi>${esc(group.name)}</bdi>`, `<div class="vendor-totals">
      <div><small>ټول بلونه</small><strong>${money(group.total)}</strong></div>
      <div><small>دوکان ته ورکړل شوې</small><strong class="credit">${money(group.paid)}</strong></div>
      <div><small>دوکان ته پاتې</small><strong class="debt">${money(remaining)}</strong></div>
      </div>
      <div class="table-wrap"><table class="vendor-table"><thead><tr><th>ملګری</th><th>خپله برخه</th><th>دوکان ته یې ورکړې</th><th>د خپلې برخې توپیر</th></tr></thead>
      <tbody>${people}</tbody></table></div>
      <h3 class="vendor-heading">بلونه</h3>${bills}
      <h3 class="vendor-heading">د ورکړو ثبتونه</h3>${payments || empty("دې دوکان ته لا کومه ورکړه نه ده ثبت شوې.")}`,
      remaining ? `<button class="ghost" data-action="vendor-pay" data-vendor="${esc(group.name)}">＋ دوکان ته ورکړه</button>` : "");
  }).join("");
  return viewHeading("د نانوایۍ او دوکان حساب", '<button class="primary" data-action="bill">＋ نوی بل</button>',
    "د نانوایۍ یا دوکان بل ثبت کړئ. دا پاڼه ښيي چې دوکاندار ته چا څومره ورکړي او څومره پور پاتې دی.") +
    (groups || panel("د ټاکلې میاشتې بلونه", empty("د دې میاشتې د نانوایۍ یا دوکان بلونه به دلته ښکاره شي.")));
}

function billForm(id) {
  if (!state.members.length) {
    notify("لومړی د اتاق ملګری ثبت کړئ.");
    memberForm();
    return;
  }
  const item = state.bills.find((bill) => bill.id === id);
  const stamp = item?.stamp || selectedStamp();
  const selected = item ? new Set(item.shares.map((share) => share.member)) : null;
  const vendors = [...new Set(state.bills.map((bill) => bill.vendor))];
  const vendorOptions = [...new Set(["نانوایي", ...vendors])].map((vendor) => `<option value="${esc(vendor)}"></option>`).join("");
  showDialog(item ? "بل سمول" : "د دوکان نوی بل", `<form ${item ? 'data-manual="true"' : ""}>
    ${field("نانوایي یا دوکان", `<input name="vendor" list="vendors" maxlength="50" value="${esc(item?.vendor || "نانوایي")}" required>`)}
    <datalist id="vendors">${vendorOptions}</datalist>
    ${field("د بل نوم", `<input name="title" maxlength="100" placeholder="لکه د اونۍ ډوډۍ" value="${esc(item?.title || "")}" autofocus required>`)}
    <div class="form-row">${amountField(item ? item.amount / 100 : "")}${timestampField("د لګښت نېټه او وخت", "stamp", stamp)}</div>
    ${attendanceChips(stamp, selected)}
    ${formTail("بل خوندي کول")}
    ${item ? `<button class="danger-button" type="button" data-action="remove-bill" data-id="${item.id}">بل ړنګول</button>` : ""}
    </form>`, (data) => {
    const participants = data.getAll("participants").map(Number);
    if (!participants.length) throw new Error("لږ تر لږه یو ملګری په وېش کې شامل کړئ.");
    const stamp = data.get("stamp");
    const record = {
      vendor: data.get("vendor"), title: data.get("title"), amount: amountInput(data.get("amount")),
      stamp, participants,
    };
    if (item) record.id = item.id;
    return save("/api/vendor-bills", record, "د دوکان بل ثبت شو.");
  });
}

function vendorPaymentForm(details) {
  const month = monthInput.value;
  const group = vendorGroups(currentMonth()).find((item) => item.name === details.vendor);
  if (!group) return;
  const specific = group.bills.find((bill) => bill.id === Number(details.bill));
  const remaining = specific ? specific.amount - specific.paid : group.total - group.paid;
  if (remaining <= 0) {
    notify("دا پور بشپړ ورکړل شوی.");
    return;
  }
  showDialog("دوکان ته ورکړه ثبتول", `<form>
    <p class="form-hint"><bdi>${esc(group.name)}</bdi> · ${specific ? `<bdi>${esc(specific.title)}</bdi>` : "د میاشتې بلونه"} · پاتې ${money(remaining)}</p>
    ${field("چا دوکان ته پیسې ورکړې؟", `<select name="payer" required>${options(null)}</select>`)}
    <div class="form-row">${amountField(remaining / 100)}${dateField(now())}</div>
    <p class="form-hint">${specific ? "ورکړه په همدې بل کې ثبتېږي." : "ورکړه د دې میاشتې له تر ټولو پخواني پاتې بل څخه حسابېږي."}</p>
    ${formTail("ورکړه خوندي کول")}</form>`, (data) => {
    const record = { vendor: group.name, payer: Number(data.get("payer")), amount: amountInput(data.get("amount")),
      day: data.get("day"), month };
    if (specific) record.bill = specific.id;
    return save("/api/vendor-payments", record, "دوکان ته ورکړه ثبت شوه.");
  });
}
