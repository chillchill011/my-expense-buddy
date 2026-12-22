import { isHeaderRow, normalizeLabel, parseAmount, parseDate, text, type Row } from "./expense-normalize";
import type { InvestmentRedemption } from "./expense-types";

export function withInvestmentRedemptionDefaults<T extends object>(
  dataset: T,
): T & { investmentRedemptions: InvestmentRedemption[] } {
  const source = dataset as T & { investmentRedemptions?: unknown };
  return {
    ...dataset,
    investmentRedemptions: Array.isArray(source.investmentRedemptions)
      ? (source.investmentRedemptions as InvestmentRedemption[])
      : [],
  };
}

export function normalizeInvestmentRedemptionRows(rows: Row[]): InvestmentRedemption[] {
  return rows
    .flatMap((row) => {
      if (isHeaderRow(row)) return [];
      const date = parseDate(row[0]);
      const amount = parseAmount(row[1]);
      if (!date || amount === null || amount <= 0) return [];
      return [{
        date,
        amount,
        category: normalizeLabel(row[2]) || "Uncategorized",
        user: text(row[3]) || "unknown",
        description: text(row[4]),
      }];
    })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

export function totalInvestmentRedemptions(rows: InvestmentRedemption[]): number {
  return rows.reduce((total, row) => total + row.amount, 0);
}

/** Cash-ledger holding only; this deliberately excludes market gains and losses. */
export function currentInvestmentHolding(
  contributions: Array<{ amount: number }>,
  redemptions: InvestmentRedemption[],
): number {
  const invested = contributions.reduce((total, row) => total + row.amount, 0);
  return invested - totalInvestmentRedemptions(redemptions);
}