import { createServerFn } from "@tanstack/react-start";

import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

import { EMPTY_DATASET, type ExpenseDataset } from "./expense-types";
import { DEFAULT_EARNING_CATEGORIES } from "./earnings";

export type DashboardResult =
  | { status: "ok"; data: ExpenseDataset; syncedAt: number; source: "cache" | "sheets" }
  | { status: "setup"; code: "missing_spreadsheet_id" | "missing_credentials"; message: string }
  | { status: "error"; message: string; reason?: "rate_limited" | "no_access" };

type Ctx = { supabase: { from: (table: any) => any }; userId: string };

/** The spreadsheet linked to the signed-in account, or null when none is set. */
async function spreadsheetFor(context: Ctx): Promise<string | null> {
  const { data } = await context.supabase
    .from("user_settings")
    .select("spreadsheet_id")
    .eq("user_id", context.userId)
    .maybeSingle();
  return (data?.spreadsheet_id as string | null) ?? null;
}

/** Turns any Sheets failure into a result the screens can render. */
async function toResult(error: unknown): Promise<DashboardResult> {
  const { SheetsAccessError, SheetsConfigError, SheetsRateLimitError } = await import(
    "./sheets.server"
  );
  if (error instanceof SheetsConfigError) {
    return { status: "setup", code: error.code, message: error.message };
  }
  if (error instanceof SheetsRateLimitError) {
    return { status: "error", reason: "rate_limited", message: error.message };
  }
  if (error instanceof SheetsAccessError) {
    return { status: "error", reason: "no_access", message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  console.error("Expense data failure:", message);
  return { status: "error", message };
}

/**
 * Single entry point for all dashboard data. Reads the stored local copy first
 * so screens open instantly; only falls back to Google Sheets when no copy
 * exists yet (first run after linking a sheet).
 */
export const getExpenseDashboard = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<DashboardResult> => {
    const { readSnapshot, writeSnapshot } = await import("./snapshot.server");

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return {
          status: "setup",
          code: "missing_spreadsheet_id",
          message: "Link your Google Sheet to see your dashboard.",
        };
      }

      const stored = await readSnapshot(context.supabase, context.userId, spreadsheetId);
      if (stored) {
        return {
          status: "ok",
          data: { ...stored.data, fetchedAt: stored.syncedAt },
          syncedAt: stored.syncedAt,
          source: "cache",
        };
      }

      const { loadExpenseDataset } = await import("./expense-data.server");
      const data = await loadExpenseDataset(spreadsheetId, true);
      const syncedAt = await writeSnapshot(
        context.supabase,
        context.userId,
        spreadsheetId,
        data,
      );
      return { status: "ok", data, syncedAt, source: "sheets" };
    } catch (error) {
      return toResult(error);
    }
  });

/**
 * "Sync from Sheets" — one way only. Re-reads every tab from Google Sheets and
 * refreshes the stored local copy. The spreadsheet itself is never modified.
 */
export const syncFromSheets = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }): Promise<DashboardResult> => {
    const { writeSnapshot } = await import("./snapshot.server");
    const { loadExpenseDataset, invalidateExpenseCache } = await import("./expense-data.server");

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return {
          status: "setup",
          code: "missing_spreadsheet_id",
          message: "Link your Google Sheet to see your dashboard.",
        };
      }

      invalidateExpenseCache(spreadsheetId);
      const data = await loadExpenseDataset(spreadsheetId, true);
      const syncedAt = await writeSnapshot(context.supabase, context.userId, spreadsheetId, data);
      return { status: "ok", data, syncedAt, source: "sheets" };
    } catch (error) {
      return toResult(error);
    }
  });

export function datasetOf(result: DashboardResult): ExpenseDataset {
  return result.status === "ok" ? result.data : EMPTY_DATASET;
}

export type AddExpenseInput = {
  amount: number;
  description: string;
  details: string;
  category: string;
  user: string;
};

export type AddExpenseResult =
  | { status: "added"; tab: string; row: number | null; date: string; createdTab?: boolean }
  | { status: "no_tab"; tab: string; message: string }
  | { status: "error"; message: string };

/** Column headings used when a new monthly expense tab has to be created. */
const EXPENSE_HEADERS = ["Date", "Amount", "Description", "Category", "User", "Details"];
/** Column headings used when a new "<year> Overview" investment tab has to be created. */
const INVESTMENT_HEADERS = [
  "Date",
  "Amount",
  "Category",
  "User",
  "Description",
  "Returns",
  "Return Date",
];


function monthTab(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function dmy(now: Date): string {
  const d = String(now.getDate()).padStart(2, "0");
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${d}/${m}/${now.getFullYear()}`;
}

function iso(now: Date): string {
  const d = String(now.getDate()).padStart(2, "0");
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

/**
 * Appends one expense to the current month's tab, exactly the way the Telegram
 * bot does: Date | Amount | Description | Category | User | Details.
 */
export const addExpense = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: AddExpenseInput) => {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid amount");
    const description = String(input.description ?? "").trim();
    if (!description) throw new Error("Missing description");
    return {
      amount,
      description: description.slice(0, 300),
      details: String(input.details ?? "").trim().slice(0, 300),
      category: String(input.category ?? "").trim().slice(0, 120) || "Uncategorized",
      user: String(input.user ?? "").trim().slice(0, 60) || "unknown",
    } satisfies AddExpenseInput;
  })
  .handler(async ({ data, context }): Promise<AddExpenseResult> => {
    const { appendRow, ensureTab } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");

    const now = new Date();
    const tab = monthTab(now);

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return { status: "error", message: "Link your Google Sheet before adding entries." };
      }

      // The month's tab is created on demand, so nothing external has to
      // prepare next month's sheet in advance.
      const createdTab = await ensureTab(spreadsheetId, tab, EXPENSE_HEADERS);

      const row = await appendRow(spreadsheetId, tab, [
        dmy(now),
        data.amount,
        data.description,
        data.category,
        data.user,
        data.details,
      ]);

      invalidateExpenseCache(spreadsheetId);

      // Keep the fast local copy in step with the sheet straight away.
      const { appendToSnapshot } = await import("./snapshot.server");
      await appendToSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "expense",
        row: {
          date: iso(now),
          amount: data.amount,
          description: data.description,
          category: data.category,
          user: data.user,
          details: data.details,
          sheet: tab,
        },
      });

      return { status: "added", tab, row, date: dmy(now), createdTab };

    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to add expense:", message);
      return { status: "error", message };
    }
  });

export type AddExpensesResult =
  | { status: "added"; tab: string; firstRow: number | null; count: number; createdTab?: boolean }
  | { status: "error"; message: string };

/** Appends several expenses to the current month's tab in one Sheets write. */
export const addExpenses = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { entries: AddExpenseInput[] }) => {
    const list = Array.isArray(input?.entries) ? input.entries : [];
    if (list.length === 0) throw new Error("No entries to add");
    if (list.length > 50) throw new Error("Add at most 50 entries at a time");
    return {
      entries: list.map((e) => {
        const amount = Number(e.amount);
        if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid amount");
        const description = String(e.description ?? "").trim();
        if (!description) throw new Error("Missing description");
        return {
          amount,
          description: description.slice(0, 300),
          details: String(e.details ?? "").trim().slice(0, 300),
          category: String(e.category ?? "").trim().slice(0, 120) || "Uncategorized",
          user: String(e.user ?? "").trim().slice(0, 60) || "unknown",
        } satisfies AddExpenseInput;
      }),
    };
  })
  .handler(async ({ data, context }): Promise<AddExpensesResult> => {
    const { appendRows, ensureTab } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");
    const now = new Date();
    const tab = monthTab(now);
    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return { status: "error", message: "Link your Google Sheet before adding entries." };
      }
      const createdTab = await ensureTab(spreadsheetId, tab, EXPENSE_HEADERS);
      const firstRow = await appendRows(
        spreadsheetId,
        tab,
        data.entries.map((e) => [dmy(now), e.amount, e.description, e.category, e.user, e.details]),
      );
      invalidateExpenseCache(spreadsheetId);

      const { appendToSnapshot } = await import("./snapshot.server");
      for (const e of data.entries) {
        await appendToSnapshot(context.supabase, context.userId, spreadsheetId, {
          kind: "expense",
          row: { date: iso(now), ...e, sheet: tab },
        });
      }
      return { status: "added", tab, firstRow, count: data.entries.length, createdTab };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to add expenses:", message);
      return { status: "error", message };
    }
  });

/**
 * Removes a row that was just appended. The row is re-read first and only
 * deleted when its amount and description still match, so a concurrent write
 * from the Telegram bot can never be removed by an undo.
 */
export const undoExpense = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { tab: string; row: number; amount: number; description: string }) => ({
    tab: String(input.tab),
    row: Number(input.row),
    amount: Number(input.amount),
    description: String(input.description ?? ""),
  }))
  .handler(
    async ({ data, context }): Promise<{ status: "removed" | "skipped"; message?: string }> => {
      const { a1, deleteRow, getRange } = await import("./sheets.server");
      const { invalidateExpenseCache } = await import("./expense-data.server");

      try {
        const spreadsheetId = await spreadsheetFor(context);
        if (!spreadsheetId) return { status: "skipped", message: "No sheet is linked." };

        const range = a1(data.tab, `A${data.row}:F${data.row}`);
        const rows = await getRange(spreadsheetId, range);
        const row = rows[0];
        const amount = Number(String(row?.[1] ?? "").replace(/[^0-9.-]/g, ""));
        const description = String(row?.[2] ?? "").trim();

        if (!row || amount !== data.amount || description !== data.description.trim()) {
          return { status: "skipped", message: "That entry has already changed in the sheet." };
        }

        await deleteRow(spreadsheetId, data.tab, data.row);
        invalidateExpenseCache(spreadsheetId);

        const { parseDate } = await import("./expense-normalize");
        const { removeFromSnapshot } = await import("./snapshot.server");
        const date = parseDate(row[0]);
        if (date) {
          await removeFromSnapshot(context.supabase, context.userId, spreadsheetId, {
            kind: "expense",
            date,
            amount: data.amount,
            description: data.description.trim(),
          });
        }
        return { status: "removed" };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Failed to undo expense:", message);
        return { status: "skipped", message };
      }
    },
  );

export type DeleteExpenseInput = {
  /** Source tab, e.g. "2024-05". */
  sheet: string;
  /** ISO yyyy-mm-dd as shown in the app. */
  date: string;
  amount: number;
  description: string;
  category: string;
  user: string;
  details: string;
};

export type DeleteExpenseResult =
  | { status: "deleted" }
  | { status: "not_found"; message: string }
  | { status: "error"; message: string };

/**
 * Deletes one saved expense, however old it is.
 *
 * The row is located by matching every field (date, amount, description,
 * category, person, details) inside its own monthly tab, so a row that has
 * been edited in the spreadsheet since the screen was loaded is never removed
 * by mistake. Google Sheets removes the whole row and pulls the rows below it
 * up, so no blank gap is left behind.
 */
export const deleteExpenseEntry = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: DeleteExpenseInput) => ({
    sheet: String(input.sheet ?? "").trim(),
    date: String(input.date ?? "").trim(),
    amount: Number(input.amount),
    description: String(input.description ?? "").trim(),
    category: String(input.category ?? "").trim(),
    user: String(input.user ?? "").trim(),
    details: String(input.details ?? "").trim(),
  }))
  .handler(async ({ data, context }): Promise<DeleteExpenseResult> => {
    const { a1, deleteRow, getRange } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");
    const { normalizeLabel, parseAmount, parseDate, text } = await import("./expense-normalize");
    const { removeFromSnapshot } = await import("./snapshot.server");

    try {
      if (!data.sheet || !data.date || !Number.isFinite(data.amount)) {
        return { status: "error", message: "That entry can't be identified." };
      }

      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return { status: "error", message: "Link your Google Sheet before deleting entries." };
      }

      const rows = await getRange(spreadsheetId, a1(data.sheet, "A2:F"));

      // Row 1 is the heading row, so sheet row number = index + 2.
      const index = rows.findIndex((row) => {
        if (parseDate(row[0]) !== data.date) return false;
        if (parseAmount(row[1]) !== data.amount) return false;
        if (text(row[2]) !== data.description) return false;
        if ((normalizeLabel(row[3]) || "Uncategorized") !== data.category) return false;
        if ((text(row[4]) || "unknown") !== data.user) return false;
        return text(row[5]) === data.details;
      });

      if (index === -1) {
        return {
          status: "not_found",
          message: "That entry is no longer in your sheet — tap Sync to refresh.",
        };
      }

      await deleteRow(spreadsheetId, data.sheet, index + 2);
      invalidateExpenseCache(spreadsheetId);

      await removeFromSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "expense",
        date: data.date,
        amount: data.amount,
        description: data.description,
        category: data.category,
        user: data.user,
        sheet: data.sheet,
      });

      return { status: "deleted" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to delete expense:", message);
      return { status: "error", message };
    }
  });

export type EditExpenseInput = DeleteExpenseInput & {
  next: { amount: number; description: string; category: string; user: string; details: string };
};

export type EditExpenseResult =
  | { status: "updated" }
  | { status: "not_found"; message: string }
  | { status: "error"; message: string };

/**
 * Edits one saved expense in place. The original row is found by matching
 * every field (same as delete); only Amount, Description, Category, Person and
 * Details are rewritten — the date and row position stay untouched.
 */
export const editExpenseEntry = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: EditExpenseInput) => {
    const amount = Number(input.next?.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a valid amount");
    const description = String(input.next?.description ?? "").trim();
    if (!description) throw new Error("Description is required");
    return {
      sheet: String(input.sheet ?? "").trim(),
      date: String(input.date ?? "").trim(),
      amount: Number(input.amount),
      description: String(input.description ?? "").trim(),
      category: String(input.category ?? "").trim(),
      user: String(input.user ?? "").trim(),
      details: String(input.details ?? "").trim(),
      next: {
        amount,
        description: description.slice(0, 300),
        category: String(input.next?.category ?? "").trim().slice(0, 120) || "Uncategorized",
        user: String(input.next?.user ?? "").trim().slice(0, 60) || "unknown",
        details: String(input.next?.details ?? "").trim().slice(0, 300),
      },
    };
  })
  .handler(async ({ data, context }): Promise<EditExpenseResult> => {
    const { a1, getRange, updateRange } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");
    const { normalizeLabel, parseAmount, parseDate, text } = await import("./expense-normalize");
    const { removeFromSnapshot, appendToSnapshot } = await import("./snapshot.server");

    try {
      if (!data.sheet || !data.date || !Number.isFinite(data.amount)) {
        return { status: "error", message: "That entry can't be identified." };
      }
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return { status: "error", message: "Link your Google Sheet before editing entries." };
      }

      const rows = await getRange(spreadsheetId, a1(data.sheet, "A2:F"));
      const index = rows.findIndex((row) => {
        if (parseDate(row[0]) !== data.date) return false;
        if (parseAmount(row[1]) !== data.amount) return false;
        if (text(row[2]) !== data.description) return false;
        if ((normalizeLabel(row[3]) || "Uncategorized") !== data.category) return false;
        if ((text(row[4]) || "unknown") !== data.user) return false;
        return text(row[5]) === data.details;
      });
      if (index === -1) {
        return {
          status: "not_found",
          message: "That entry is no longer in your sheet — tap Sync to refresh.",
        };
      }

      const rowNumber = index + 2;
      const n = data.next;
      await updateRange(spreadsheetId, a1(data.sheet, `B${rowNumber}:F${rowNumber}`), [
        [n.amount, n.description, n.category, n.user, n.details],
      ]);
      invalidateExpenseCache(spreadsheetId);

      await removeFromSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "expense",
        date: data.date,
        amount: data.amount,
        description: data.description,
        category: data.category,
        user: data.user,
        sheet: data.sheet,
      });
      await appendToSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "expense",
        row: { date: data.date, sheet: data.sheet, ...n },
      });

      return { status: "updated" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to edit expense:", message);
      return { status: "error", message };
    }
  });



export type AddInvestmentInput = {
  amount: number;
  /** ISO yyyy-mm-dd, never in the future. */
  date: string;
  category: string;
  user: string;
  description: string;
};

export type AddInvestmentResult =
  | { status: "added"; tab: string; row: number | null; date: string; createdTab?: boolean }
  | { status: "no_tab"; tab: string; message: string }
  | { status: "error"; message: string };

function overviewTab(year: number): string {
  return `${year} Overview`;
}

/**
 * Appends one investment to the "<year> Overview" tab that matches the chosen
 * date: Date | Amount | Category | User | Description (Returns columns stay blank).
 */
export const addInvestment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: AddInvestmentInput) => {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid amount");

    const date = String(input.date ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid date");
    const today = new Date();
    const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(
      today.getDate(),
    ).padStart(2, "0")}`;
    if (date > iso) throw new Error("Date cannot be in the future");

    const category = String(input.category ?? "").trim();
    if (!category) throw new Error("Missing category");
    const user = String(input.user ?? "").trim();
    if (!user) throw new Error("Missing user");

    return {
      amount,
      date,
      category: category.slice(0, 120),
      user: user.slice(0, 60),
      description: String(input.description ?? "").trim().slice(0, 300),
    } satisfies AddInvestmentInput;
  })
  .handler(async ({ data, context }): Promise<AddInvestmentResult> => {
    const { appendRow, ensureTab } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");

    const [y, m, d] = data.date.split("-") as [string, string, string];
    const tab = overviewTab(Number(y));
    const displayDate = `${d}/${m}/${y}`;

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return { status: "error", message: "Link your Google Sheet before adding entries." };
      }

      // The year's Overview tab is created on demand with the right headings.
      const createdTab = await ensureTab(spreadsheetId, tab, INVESTMENT_HEADERS);

      const row = await appendRow(spreadsheetId, tab, [
        displayDate,
        data.amount,
        data.category,
        data.user,
        data.description,
      ]);

      invalidateExpenseCache(spreadsheetId);

      const { appendToSnapshot } = await import("./snapshot.server");
      await appendToSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "investment",
        row: {
          date: data.date,
          amount: data.amount,
          category: data.category,
          user: data.user,
          description: data.description,
          returns: null,
          returnDate: null,
          sheet: tab,
        },
      });

      return { status: "added", tab, row, date: displayDate, createdTab };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to add investment:", message);
      return { status: "error", message };
    }
  });

/** Removes a just-added investment row, only when it still matches what we wrote. */
export const undoInvestment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { tab: string; row: number; amount: number; category: string }) => ({
    tab: String(input.tab),
    row: Number(input.row),
    amount: Number(input.amount),
    category: String(input.category ?? ""),
  }))
  .handler(
    async ({ data, context }): Promise<{ status: "removed" | "skipped"; message?: string }> => {
      const { a1, deleteRow, getRange } = await import("./sheets.server");
      const { invalidateExpenseCache } = await import("./expense-data.server");

      try {
        const spreadsheetId = await spreadsheetFor(context);
        if (!spreadsheetId) return { status: "skipped", message: "No sheet is linked." };

        const range = a1(data.tab, `A${data.row}:G${data.row}`);
        const rows = await getRange(spreadsheetId, range);
        const row = rows[0];
        const amount = Number(String(row?.[1] ?? "").replace(/[^0-9.-]/g, ""));
        const category = String(row?.[2] ?? "").trim();

        if (!row || amount !== data.amount || category !== data.category.trim()) {
          return { status: "skipped", message: "That entry has already changed in the sheet." };
        }

        await deleteRow(spreadsheetId, data.tab, data.row);
        invalidateExpenseCache(spreadsheetId);

        const { parseDate } = await import("./expense-normalize");
        const { removeFromSnapshot } = await import("./snapshot.server");
        const date = parseDate(row[0]);
        if (date) {
          await removeFromSnapshot(context.supabase, context.userId, spreadsheetId, {
            kind: "investment",
            date,
            amount: data.amount,
            category: data.category.trim(),
          });
        }
        return { status: "removed" };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Failed to undo investment:", message);
        return { status: "skipped", message };
      }
    },
  );


/** Column headings used when the "Loan repayment" tab has to be created. */
const LOAN_REPAYMENT_HEADERS = ["Date", "Amount", "User", "Loan", "Description"];
/** Column headings used when the "Monthly Budgets" tab has to be created. */
const BUDGET_HEADERS = ["Month", "Budget Amount", "Notes", "Updated"];
const EARNING_MASTER_HEADERS = ["Category"];
const EARNINGS_HEADERS = ["Date", "Amount", "Category", "User", "Description"];
const INVESTMENT_REDEMPTIONS_TAB = "Investment Redemptions";
const INVESTMENT_REDEMPTION_HEADERS = ["Date", "Amount", "Category", "User", "Description"];

export type AddLoanRepaymentInput = {
  amount: number;
  /** ISO yyyy-mm-dd, never in the future. */
  date: string;
  loan: string;
  user: string;
  description: string;
};

export type AddLoanRepaymentResult =
  | { status: "added"; tab: string; row: number | null; date: string; createdTab?: boolean }
  | { status: "error"; message: string };

function todayIsoDate(): string {
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(
    t.getDate(),
  ).padStart(2, "0")}`;
}

/**
 * Appends one loan repayment to the "Loan repayment" tab:
 * Date | Amount | User | Loan | Description.
 */
export const addLoanRepayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: AddLoanRepaymentInput) => {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid amount");

    const date = String(input.date ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid date");
    if (date > todayIsoDate()) throw new Error("Date cannot be in the future");

    const loan = String(input.loan ?? "").trim();
    if (!loan) throw new Error("Missing loan");
    const user = String(input.user ?? "").trim();
    if (!user) throw new Error("Missing user");

    return {
      amount,
      date,
      loan: loan.slice(0, 120),
      user: user.slice(0, 60),
      description: String(input.description ?? "").trim().slice(0, 300),
    } satisfies AddLoanRepaymentInput;
  })
  .handler(async ({ data, context }): Promise<AddLoanRepaymentResult> => {
    const { appendRow, ensureTab, listTabTitles } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");

    const [y, m, d] = data.date.split("-") as [string, string, string];
    const displayDate = `${d}/${m}/${y}`;

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return { status: "error", message: "Link your Google Sheet before adding entries." };
      }

      // Keep using whichever spelling already exists in the sheet.
      const titles = await listTabTitles(spreadsheetId);
      const tab =
        titles.find((t) => t === "Loan repayment" || t === "Loan Repayment") ?? "Loan repayment";
      const createdTab = await ensureTab(spreadsheetId, tab, LOAN_REPAYMENT_HEADERS);

      const row = await appendRow(spreadsheetId, tab, [
        displayDate,
        data.amount,
        data.user,
        data.loan,
        data.description,
      ]);

      invalidateExpenseCache(spreadsheetId);

      const { appendToSnapshot } = await import("./snapshot.server");
      await appendToSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "loanRepayment",
        row: {
          date: data.date,
          amount: data.amount,
          user: data.user,
          loan: data.loan,
          description: data.description,
        },
      });

      return { status: "added", tab, row, date: displayDate, createdTab };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to add loan repayment:", message);
      return { status: "error", message };
    }
  });

/** Removes a just-added repayment row, only when it still matches what we wrote. */
export const undoLoanRepayment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { tab: string; row: number; amount: number; loan: string }) => ({
    tab: String(input.tab),
    row: Number(input.row),
    amount: Number(input.amount),
    loan: String(input.loan ?? ""),
  }))
  .handler(
    async ({ data, context }): Promise<{ status: "removed" | "skipped"; message?: string }> => {
      const { a1, deleteRow, getRange } = await import("./sheets.server");
      const { invalidateExpenseCache } = await import("./expense-data.server");

      try {
        const spreadsheetId = await spreadsheetFor(context);
        if (!spreadsheetId) return { status: "skipped", message: "No sheet is linked." };

        const rows = await getRange(spreadsheetId, a1(data.tab, `A${data.row}:E${data.row}`));
        const row = rows[0];
        const amount = Number(String(row?.[1] ?? "").replace(/[^0-9.-]/g, ""));
        const loan = String(row?.[3] ?? "").trim();

        if (!row || amount !== data.amount || loan !== data.loan.trim()) {
          return { status: "skipped", message: "That entry has already changed in the sheet." };
        }

        await deleteRow(spreadsheetId, data.tab, data.row);
        invalidateExpenseCache(spreadsheetId);

        const { parseDate } = await import("./expense-normalize");
        const { removeFromSnapshot } = await import("./snapshot.server");
        const date = parseDate(row[0]);
        if (date) {
          await removeFromSnapshot(context.supabase, context.userId, spreadsheetId, {
            kind: "loanRepayment",
            date,
            amount: data.amount,
            loan: data.loan.trim(),
          });
        }
        return { status: "removed" };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error("Failed to undo repayment:", message);
        return { status: "skipped", message };
      }
    },
  );

export type SetBudgetResult =
  | { status: "saved"; month: string; amount: number; createdTab?: boolean }
  | { status: "error"; message: string };

/**
 * Writes one month's budget into the "Monthly Budgets" tab, replacing the
 * existing row for that month or appending a new one. The tab is created with
 * headings when it does not exist yet.
 */
export const setMonthlyBudget = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { month: string; amount: number; notes?: string }) => {
    const month = String(input.month ?? "").trim();
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error("Invalid month");
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new Error("Invalid amount");
    return { month, amount, notes: String(input.notes ?? "").trim().slice(0, 200) };
  })
  .handler(async ({ data, context }): Promise<SetBudgetResult> => {
    const { a1, appendRow, ensureTab, getRange, updateRange } = await import("./sheets.server");
    const { BUDGET_TAB, invalidateExpenseCache } = await import("./expense-data.server");
    const { upsertBudgetInSnapshot } = await import("./snapshot.server");

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) {
        return { status: "error", message: "Link your Google Sheet before setting a budget." };
      }

      const createdTab = await ensureTab(spreadsheetId, BUDGET_TAB, BUDGET_HEADERS);
      const today = todayIsoDate();
      const [ty, tm, td] = today.split("-") as [string, string, string];
      const updated = `${td}/${tm}/${ty}`;
      const values = [data.month, data.amount, data.notes, updated];

      const rows = createdTab ? [] : await getRange(spreadsheetId, a1(BUDGET_TAB, "A2:D"));
      const index = rows.findIndex((row) => String(row?.[0] ?? "").trim() === data.month);

      if (index === -1) {
        await appendRow(spreadsheetId, BUDGET_TAB, values);
      } else {
        const rowNumber = index + 2;
        await updateRange(spreadsheetId, a1(BUDGET_TAB, `A${rowNumber}:D${rowNumber}`), [values]);
      }

      invalidateExpenseCache(spreadsheetId);
      await upsertBudgetInSnapshot(context.supabase, context.userId, spreadsheetId, {
        month: data.month,
        amount: data.amount,
        notes: data.notes,
        updatedAt: today,
      });

      return { status: "saved", month: data.month, amount: data.amount, createdTab };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to save budget:", message);
      return { status: "error", message };
    }
  });

export type AddEarningInput = {
  amount: number;
  date: string;
  category: string;
  user: string;
  description: string;
};

export type AddEarningResult =
  | { status: "added"; tab: string; row: number | null; date: string; createdTab?: boolean }
  | { status: "error"; message: string };

/** Writes earnings to their own Sheet tabs, then updates the fast local copy. */
export const addEarning = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: AddEarningInput) => {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter an amount greater than zero.");
    const date = String(input.date ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Choose a valid date.");
    const parsedDate = new Date(`${date}T00:00:00`);
    if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
      throw new Error("Choose a valid date.");
    }
    if (date > todayIsoDate()) throw new Error("Date cannot be in the future.");
    const category = String(input.category ?? "").trim();
    const user = String(input.user ?? "").trim();
    if (!category) throw new Error("Choose an earning category.");
    if (!user) throw new Error("Choose who received this earning.");
    return {
      amount,
      date,
      category: category.slice(0, 120),
      user: user.slice(0, 60),
      description: String(input.description ?? "").trim().slice(0, 300),
    } satisfies AddEarningInput;
  })
  .handler(async ({ data, context }): Promise<AddEarningResult> => {
    const { a1, appendRow, appendRows, ensureTab, getRange } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");
    const { appendToSnapshot } = await import("./snapshot.server");
    const [year, month, day] = data.date.split("-") as [string, string, string];
    const displayDate = `${day}/${month}/${year}`;
    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) return { status: "error", message: "Link your Google Sheet before adding earnings." };

      const createdMaster = await ensureTab(spreadsheetId, "Earning Master", EARNING_MASTER_HEADERS);
      const masterRows = createdMaster ? [] : await getRange(spreadsheetId, a1("Earning Master", "A2:A"));
      const hasCategories = masterRows.some((row) => String(row[0] ?? "").trim());
      if (!hasCategories) {
        await appendRows(spreadsheetId, "Earning Master", DEFAULT_EARNING_CATEGORIES.map((category) => [category]));
      }

      const createdTab = await ensureTab(spreadsheetId, "Earnings", EARNINGS_HEADERS);
      const row = await appendRow(spreadsheetId, "Earnings", [
        displayDate,
        data.amount,
        data.category,
        data.user,
        data.description,
      ]);
      invalidateExpenseCache(spreadsheetId);
      await appendToSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "earning",
        row: { date: data.date, amount: data.amount, category: data.category, user: data.user, description: data.description },
      });
      return { status: "added", tab: "Earnings", row, date: displayDate, createdTab };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to add earning:", message);
      return { status: "error", message };
    }
  });

/** Removes a just-added earning only if its Sheet row still matches. */
export const undoEarning = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: { row: number; amount: number; category: string; user: string; description: string }) => ({
    row: Number(input.row),
    amount: Number(input.amount),
    category: String(input.category ?? "").trim(),
    user: String(input.user ?? "").trim(),
    description: String(input.description ?? "").trim(),
  }))
  .handler(async ({ data, context }): Promise<{ status: "removed" | "skipped"; message?: string }> => {
    const { a1, deleteRow, getRange } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");
    const { removeFromSnapshot } = await import("./snapshot.server");
    const { parseAmount, parseDate, text } = await import("./expense-normalize");
    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) return { status: "skipped", message: "No sheet is linked." };
      const row = (await getRange(spreadsheetId, a1("Earnings", `A${data.row}:E${data.row}`)))[0];
      const date = parseDate(row?.[0]);
      if (!row || parseAmount(row[1]) !== data.amount || text(row[2]) !== data.category || text(row[3]) !== data.user || text(row[4]) !== data.description) {
        return { status: "skipped", message: "That earning has changed in the sheet." };
      }
      await deleteRow(spreadsheetId, "Earnings", data.row);
      invalidateExpenseCache(spreadsheetId);
      if (date) {
        await removeFromSnapshot(context.supabase, context.userId, spreadsheetId, {
          kind: "earning", date, amount: data.amount, category: data.category, user: data.user, description: data.description,
        });
      }
      return { status: "removed" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to undo earning:", message);
      return { status: "skipped", message };
    }
  });

export type AddInvestmentRedemptionInput = {
  amount: number;
  date: string;
  category: string;
  user: string;
  description: string;
};

export type AddInvestmentRedemptionResult =
  | { status: "added"; tab: string; row: number | null; date: string; createdTab: boolean }
  | { status: "error"; message: string };

/** Logs cash received from an investment without changing any contribution rows. */
export const addInvestmentRedemption = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: AddInvestmentRedemptionInput) => {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter a cash-in amount greater than zero.");
    const date = String(input.date ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Choose a valid date.");
    const parsedDate = new Date(`${date}T00:00:00`);
    if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
      throw new Error("Choose a valid date.");
    }
    if (date > todayIsoDate()) throw new Error("Date cannot be in the future.");
    const category = String(input.category ?? "").trim();
    const user = String(input.user ?? "").trim();
    if (!category) throw new Error("Choose an investment category.");
    if (!user) throw new Error("Choose who received the cash-in.");
    return {
      amount,
      date,
      category: category.slice(0, 120),
      user: user.slice(0, 60),
      description: String(input.description ?? "").trim().slice(0, 300),
    } satisfies AddInvestmentRedemptionInput;
  })
  .handler(async ({ data, context }): Promise<AddInvestmentRedemptionResult> => {
    const { appendRow, ensureTab } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");
    const { appendToSnapshot } = await import("./snapshot.server");
    const [year, month, day] = data.date.split("-") as [string, string, string];
    const displayDate = `${day}/${month}/${year}`;

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) return { status: "error", message: "Link your Google Sheet before recording a cash-in." };

      const createdTab = await ensureTab(
        spreadsheetId,
        INVESTMENT_REDEMPTIONS_TAB,
        INVESTMENT_REDEMPTION_HEADERS,
      );
      const row = await appendRow(spreadsheetId, INVESTMENT_REDEMPTIONS_TAB, [
        displayDate,
        data.amount,
        data.category,
        data.user,
        data.description,
      ]);
      invalidateExpenseCache(spreadsheetId);
      await appendToSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "investmentRedemption",
        row: { date: data.date, amount: data.amount, category: data.category, user: data.user, description: data.description },
      });
      return { status: "added", tab: INVESTMENT_REDEMPTIONS_TAB, row, date: displayDate, createdTab };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to add investment cash-in:", message);
      return { status: "error", message };
    }
  });

/** Removes a just-added cash-in only when its original Sheet row still matches. */
export const undoInvestmentRedemption = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: {
    row: number;
    date: string;
    amount: number;
    category: string;
    user: string;
    description: string;
  }) => {
    const row = Number(input.row);
    const date = String(input.date ?? "").trim();
    const amount = Number(input.amount);
    const category = String(input.category ?? "").trim();
    const user = String(input.user ?? "").trim();
    if (!Number.isInteger(row) || row < 2) throw new Error("Invalid cash-in row.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid cash-in date.");
    if (!Number.isFinite(amount) || amount <= 0 || !category || !user) throw new Error("Invalid cash-in details.");
    return { row, date, amount, category, user, description: String(input.description ?? "").trim() };
  })
  .handler(async ({ data, context }): Promise<{ status: "removed" | "skipped"; message?: string }> => {
    const { a1, deleteRow, getRange } = await import("./sheets.server");
    const { invalidateExpenseCache } = await import("./expense-data.server");
    const { removeFromSnapshot } = await import("./snapshot.server");
    const { parseAmount, parseDate, normalizeLabel, text } = await import("./expense-normalize");

    try {
      const spreadsheetId = await spreadsheetFor(context);
      if (!spreadsheetId) return { status: "skipped", message: "No sheet is linked." };
      const row = (await getRange(spreadsheetId, a1(INVESTMENT_REDEMPTIONS_TAB, `A${data.row}:E${data.row}`)))[0];
      const date = parseDate(row?.[0]);
      if (
        !row ||
        date !== data.date ||
        parseAmount(row[1]) !== data.amount ||
        normalizeLabel(row[2]) !== data.category ||
        text(row[3]) !== data.user ||
        text(row[4]) !== data.description
      ) {
        return { status: "skipped", message: "That cash-in has changed in the sheet." };
      }
      await deleteRow(spreadsheetId, INVESTMENT_REDEMPTIONS_TAB, data.row);
      invalidateExpenseCache(spreadsheetId);
      await removeFromSnapshot(context.supabase, context.userId, spreadsheetId, {
        kind: "investmentRedemption",
        date,
        amount: data.amount,
        category: data.category,
        user: data.user,
        description: data.description,
      });
      return { status: "removed" };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Failed to undo investment cash-in:", message);
      return { status: "skipped", message };
    }
  });
