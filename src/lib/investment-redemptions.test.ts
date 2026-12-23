import assert from "node:assert/strict";
import test from "node:test";

import {
  currentInvestmentHolding,
  normalizeInvestmentRedemptionRows,
  totalInvestmentRedemptions,
  withInvestmentRedemptionDefaults,
} from "./investment-redemptions";

test("redemption rows are normalized and invalid or header rows are skipped", () => {
  assert.deepEqual(normalizeInvestmentRedemptionRows([
    ["Date", "Amount", "Category", "User", "Description"],
    ["15/10/2026", "₹10,000", "mutual funds", "Aniket", "Partial withdrawal"],
    ["not a date", 500, "Gold", "Aniket", "Bad date"],
    ["16/10/2026", 0, "Gold", "Aniket", "Zero"],
  ]), [{
    date: "2026-10-15",
    amount: 10000,
    category: "Mutual Funds",
    user: "Aniket",
    description: "Partial withdrawal",
  }]);
});

test("old snapshots without redemption records safely read as empty", () => {
  assert.deepEqual(withInvestmentRedemptionDefaults({ investments: [] }), {
    investments: [],
    investmentRedemptions: [],
  });
});

test("cash-ledger holding is lifetime contributions minus all cash-ins", () => {
  const redemptions = normalizeInvestmentRedemptionRows([
    ["21/12/2026", 25000, "Mutual Funds", "Aniket", "Withdrawn"],
    ["01/03/2025", 5000, "Gold", "Gauri", "Sold"],
  ]);
  assert.equal(totalInvestmentRedemptions(redemptions), 30000);
  assert.equal(currentInvestmentHolding([{ amount: 50000 }, { amount: 25000 }], redemptions), 45000);
});

test("holding does not hide a negative difference when cash-ins exceed tracked contributions", () => {
  assert.equal(currentInvestmentHolding([{ amount: 1000 }], [{
    date: "2026-12-01",
    amount: 1500,
    category: "Gold",
    user: "Aniket",
    description: "",
  }]), -500);
});