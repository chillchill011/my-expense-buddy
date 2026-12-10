import { isHeaderRow, normalizeLabel, parseAmount, parseDate, text, yearOf, type Row } from "./expense-normalize";
import type { Earning } from "./expense-types";

export const DEFAULT_EARNING_CATEGORIES = [
  "Salary",
  "Freelance",
  "Business",
  "Interest & Dividends",
  "Rental",
  "Bonus",
  "Gifts",
  "Other",
] as const;

export function withEarningsDefaults<T extends object>(
  dataset: T,
): T & { earnings: Earning[]; earningCategories: string[] } {
  const source = dataset as T & { earnings?: unknown; earningCategories?: unknown };
  return {
    ...dataset,
    earnings: Array.isArray(source.earnings) ? (source.earnings as Earning[]) : [],
    earningCategories: Array.isArray(source.earningCategories)
      ? (source.earningCategories as string[])
      : [],
  };
}

export function totalsByEarningYear(records: Earning[]): Map<number, number> {
  const totals = new Map<number, number>();
  for (const earning of records) {
    const year = yearOf(earning.date);
    if (Number.isFinite(year) && year > 0) {
      totals.set(year, (totals.get(year) ?? 0) + earning.amount);
    }
  }
  return totals;
}

export function totalEarningsForMonth(records: Earning[], monthKey: string): number {
  return records.reduce(
    (total, earning) => total + (earning.date.slice(0, 7) === monthKey ? earning.amount : 0),
    0,
  );
}

export function normalizeEarningRows(rows: Row[]): Earning[] {
  return rows.flatMap((row) => {
    if (isHeaderRow(row)) return [];
    const date = parseDate(row[0]);
    const amount = parseAmount(row[1]);
    if (!date || amount === null || amount === 0) return [];
    return [
      {
        date,
        amount,
        category: normalizeLabel(row[2]) || "Other",
        user: text(row[3]) || "unknown",
        description: text(row[4]),
      },
    ];
  }).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}