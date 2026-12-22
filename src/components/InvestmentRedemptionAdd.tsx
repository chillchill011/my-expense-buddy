import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { ArrowDownToLine, Check, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { dashboardQueryOptions } from "@/lib/dashboard-query";
import { addInvestmentRedemption, undoInvestmentRedemption } from "@/lib/expense.functions";
import type { ExpenseDataset } from "@/lib/expense-types";
import { money, userLabel } from "@/lib/format";
import { peopleWithMe, useEntryName } from "@/lib/use-entry-name";

const USER_STORAGE_KEY = "expense-quick-add-user";
const fieldClass =
  "h-10 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40";

function todayIso(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

type SavedRedemption = {
  row: number;
  amount: number;
  date: string;
  category: string;
  user: string;
  description: string;
};

export function InvestmentRedemptionAdd({ data }: { data: ExpenseDataset }) {
  const queryClient = useQueryClient();
  const save = useServerFn(addInvestmentRedemption);
  const undo = useServerFn(undoInvestmentRedemption);
  const me = useEntryName();
  const people = peopleWithMe(data.users, me);
  const categories = useMemo(
    () => Array.from(new Set([
      ...data.investmentAccounts.map((account) => account.category),
      ...data.investments.map((investment) => investment.category),
      ...data.investmentRedemptions.map((redemption) => redemption.category),
    ].filter(Boolean))).sort((a, b) => a.localeCompare(b)),
    [data.investmentAccounts, data.investments, data.investmentRedemptions],
  );

  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIso);
  const [category, setCategory] = useState("");
  const [user, setUser] = useState(people[0] ?? "");
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<SavedRedemption | null>(null);

  useEffect(() => {
    const stored = window.localStorage.getItem(USER_STORAGE_KEY);
    if (stored && people.includes(stored)) setUser(stored);
    else if (!user || !people.includes(user)) setUser(me || people[0] || "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.users.join("|"), me]);

  const saveMutation = useMutation({
    mutationFn: (input: { amount: number; date: string; category: string; user: string; description: string }) =>
      save({ data: input }),
    onSuccess: async (result, input) => {
      if (result.status !== "added") {
        setError("message" in result ? result.message : "Couldn't save this cash-in.");
        return;
      }
      if (result.row !== null) {
        setSaved({ ...input, row: result.row });
      }
      setAmount("");
      setDate(todayIso());
      setDescription("");
      setOpen(false);
      await queryClient.invalidateQueries({ queryKey: dashboardQueryOptions.queryKey });
    },
    onError: (reason) => setError(reason instanceof Error ? reason.message : "Couldn't save this cash-in."),
  });

  const undoMutation = useMutation({
    mutationFn: (entry: SavedRedemption) => undo({ data: entry }),
    onSuccess: async (result) => {
      if (result.status === "skipped") setError(result.message ?? "Couldn't undo this cash-in.");
      else setSaved(null);
      await queryClient.invalidateQueries({ queryKey: dashboardQueryOptions.queryKey });
    },
  });

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const value = Number(amount);
    if (!Number.isFinite(value) || value <= 0) return setError("Enter an amount greater than zero.");
    if (!date || date > todayIso()) return setError("Pick today or an earlier date.");
    if (!category) return setError("Choose an investment category.");
    if (!user) return setError("Choose who received the cash-in.");
    setError("");
    await saveMutation.mutateAsync({ amount: value, date, category, user, description }).catch(() => undefined);
  }

  function chooseUser(next: string) {
    setUser(next);
    window.localStorage.setItem(USER_STORAGE_KEY, next);
  }

  return (
    <>
      <Button type="button" size="sm" variant="outline" onClick={() => { setError(""); setOpen(true); }}>
        <ArrowDownToLine /> Cash in
      </Button>
      {saved ? (
        <div className="flex max-w-full items-center gap-2 text-xs text-muted-foreground">
          <Check className="size-4 shrink-0 text-positive" />
          <span className="truncate">{money(saved.amount)} · {saved.category} · {userLabel(saved.user)}</span>
          <Button type="button" variant="ghost" size="sm" disabled={undoMutation.isPending} onClick={() => void undoMutation.mutateAsync(saved)}>
            {undoMutation.isPending ? <Loader2 className="size-4 animate-spin" /> : "Undo"}
          </Button>
        </div>
      ) : null}
      <Dialog open={open} onOpenChange={(next) => !saveMutation.isPending && setOpen(next)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Record investment cash-in</DialogTitle>
            <DialogDescription>Record money received from selling or withdrawing an investment. Your contribution records stay unchanged.</DialogDescription>
          </DialogHeader>
          <form onSubmit={(event) => void submit(event)} className="space-y-3">
            <label className="block space-y-1 text-xs font-medium text-muted-foreground">
              Amount received (₹)
              <input autoFocus inputMode="decimal" type="number" min="0" step="any" value={amount} onChange={(event) => setAmount(event.target.value)} className={fieldClass} />
            </label>
            <label className="block space-y-1 text-xs font-medium text-muted-foreground">
              Date received
              <input type="date" max={todayIso()} value={date} onChange={(event) => setDate(event.target.value)} className={fieldClass} />
            </label>
            <label className="block space-y-1 text-xs font-medium text-muted-foreground">
              Investment category
              <select value={category} onChange={(event) => setCategory(event.target.value)} className={fieldClass}>
                <option value="">Choose a category</option>
                {categories.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
            </label>
            <label className="block space-y-1 text-xs font-medium text-muted-foreground">
              Received by
              <select value={user} onChange={(event) => chooseUser(event.target.value)} className={fieldClass}>
                {people.map((person) => <option key={person} value={person}>{userLabel(person)}</option>)}
              </select>
            </label>
            <label className="block space-y-1 text-xs font-medium text-muted-foreground">
              Notes (optional)
              <input value={description} onChange={(event) => setDescription(event.target.value)} className={fieldClass} />
            </label>
            {error ? <p role="alert" className="text-xs font-medium text-destructive">{error}</p> : null}
            <DialogFooter>
              <Button type="submit" disabled={saveMutation.isPending || categories.length === 0}>
                {saveMutation.isPending ? <Loader2 className="animate-spin" /> : <ArrowDownToLine />} Save cash-in
              </Button>
            </DialogFooter>
            {categories.length === 0 ? <p className="text-xs text-muted-foreground">Add investment categories to the “Investment Master” tab first.</p> : null}
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}