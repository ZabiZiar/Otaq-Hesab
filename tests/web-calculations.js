"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const nodes = new Map();
const document = {
  querySelector(key) {
    if (!nodes.has(key)) nodes.set(key, { addEventListener() {} });
    return nodes.get(key);
  },
  addEventListener() {},
  querySelectorAll: () => [],
};

const engine = vm.createContext({ document, setInterval() {} });
for (const file of ["room.js", "details.js", "app.js"]) {
  const script = path.join(__dirname, "..", "web", file);
  vm.runInContext(fs.readFileSync(script, "utf8"), engine, { filename: file });
}

const run = (source) => vm.runInContext(source, engine);
const value = (source) => JSON.parse(run(`JSON.stringify(${source})`));
run(`
  state = {
    ...emptyState(),
    members: ["احمد", "علي", "زیار", "ویاړ"].map((name, i) => ({ id: i + 1, name })),
    absences: [{ member: 2, departed: "2026-12-05T16:30", returned: "2026-12-06T12:00" }],
    bills: [{ id: 1, vendor: "نانوایي", amount: 90000, stamp: "2026-12-05T19:00",
      shares: [1, 3, 4].map(member => ({ member, amount: 30000 })) }],
    vendorPayments: [{ id: 1, payer: 2, day: "2027-01-01", amount: 30000, allocations: [{ bill: 1, amount: 30000 }] }],
  };
  monthInput.value = "2026-12";
`);
assert.equal(value('awayAt(2, "2026-12-05T16:29")'), false);
assert.equal(value('awayAt(2, "2026-12-05T16:30")'), true);
assert.equal(value('awayAt(2, "2026-12-06T12:00")'), false);
assert.match(value('attendanceChips("2026-12-05T19:00", null)'), /value="2"\s*>/);
assert.match(value('attendanceChips("2026-12-05T19:00", new Set([2]))'), /value="2" checked/);
assert.deepEqual(value('balances(currentMonth()).map(({net}) => net)'), [-10000, 30000, -10000, -10000]);
assert.equal(value("vendorGroups(currentMonth())[0].total - vendorGroups(currentMonth())[0].paid"), 60000);
assert.equal(value("suggestedTransfers(balances(currentMonth())).reduce((sum, item) => sum + item.amount, 0)"), 30000);
run('state.vendorPayments.push({ id: 2, payer: 3, day: "2027-01-02", amount: 60000, allocations: [{ bill: 1, amount: 60000 }] });');
assert.deepEqual(value('balances(currentMonth()).map(({net}) => net)'), [-30000, 30000, 30000, -30000]);
assert.equal(value("vendorGroups(currentMonth())[0].total - vendorGroups(currentMonth())[0].paid"), 0);
assert.equal(value('amountInput("۱۲۵٫۵۰")'), 12550);
assert.equal(value('esc("<em>")'), "&lt;em&gt;");
console.log("Passed presence boundaries, manual exclusions, vendor debt, and internal settlement checks.");
