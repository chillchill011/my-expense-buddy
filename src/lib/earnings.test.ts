import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_EARNING_CATEGORIES,
  normalizeEarningRows,
  totalEarningsForMonth,
  totalsByEarningYear,
  withEarningsDefaults,
} from "./earnings";

test("the starter earnings categories are the eight agreed categories", () => {
  assert.deepEqual([...DEFAULT_EARNING_CATEGORIES], [
    "Salary",
    "Freelance",
    "Business",
    "Interest & Dividends",
    "Rental",
    "Bonus",
    "Gifts",
    "Other",
  ]);
});

test("earnings rows are normalized and invalid or header rows are skipped", () => {
  const parsed = normalizeEarningRows([
    ["Date", "Amount", "Category", "User", "Description"],
    ["15/10/2026", "₹10,000", "salary", "Aniket", "October pay"],
    ["not a date", 500, "Bonus", "Aniket", "Bad date"],
    ["16/10/2026", "", "Bonus", "Aniket", "Bad amount"],
  ]);
  assert.deepEqual(parsed, [
    {
      date: "2026-10-15",
      amount: 10000,
      category: "Salary",
      user: "Aniket",
      description: "October pay",
    },
  ]);
});

test("old snapshots without earnings safely read as empty", () => {
  assert.deepEqual(withEarningsDefaults({ expenses: [] }), {
    expenses: [],
    earnings: [],
    earningCategories: [],
  });
});

test("monthly and yearly earnings totals only include the matching dates", () => {
  const entries = normalizeEarningRows([
    ["15/10/2026", 10000, "Salary", "Aniket", ""],
    ["28/10/2026", 2500, "Freelance", "Gauri", ""],
    ["01/11/2026", 3000, "Bonus", "Aniket", ""],
    ["31/12/2025", 8000, "Salary", "Aniket", ""],
  ]);
  assert.equal(totalEarningsForMonth(entries, "2026-10"), 12500);
  assert.equal(totalEarningsForMonth(entries, "2026-11"), 3000);
  assert.deepEqual([...totalsByEarningYear(entries).entries()], [
    [2026, 15500],
    [2025, 8000],
  ]);
});