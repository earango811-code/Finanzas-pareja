// Datos del cierre de mes: los usa la pantalla y las acciones (para recalcular en el servidor).
import { buildBudgetRows } from "@/domain/budget";
import { monthRange } from "@/domain/dates";
import { computeMonthClose } from "@/domain/month-close";
import { BANK_TAX_MERCHANT } from "@/domain/statement";
import { groupLeftovers } from "@/domain/pockets";
import { computeSettlement } from "@/domain/split";
import { netIncome } from "@/domain/types";
import type { PocketMovementRow, PocketRow, TransactionRow } from "@/lib/db-types";
import type { HouseholdContext } from "@/lib/household";
import { membersForMonth } from "@/lib/incomes";
import { loadMonth } from "@/lib/month-data";
import { sharedPocketBalances } from "@/lib/pocket-balances";

export interface ReconciliationInfo {
  at: string;
  lines: number;
  matched: number;
  added: number;
  removed: number;
}

export interface MonthCloseRow {
  id: string;
  month: string;
  reconciliations: Record<string, ReconciliationInfo>;
  closed_at: string | null;
  summary: unknown;
}

export async function loadCloseData(ctx: HouseholdContext, month: string) {
  const { supabase, me, categories, accounts } = ctx;
  const { start, end } = monthRange(month);
  const [monthData, pocketsRes, movementsRes, closeRes, accountTxRes, allMovementsRes, pocketTxRes] = await Promise.all([
    loadMonth(ctx, month),
    supabase.from("pockets").select("*").eq("household_id", me.household_id).returns<PocketRow[]>(),
    supabase
      .from("pocket_movements")
      .select("*")
      .eq("household_id", me.household_id)
      .eq("kind", "sobrante")
      .eq("month", month)
      .returns<PocketMovementRow[]>(),
    supabase.from("month_closes").select("id, month, reconciliations, closed_at, summary").eq("household_id", me.household_id).eq("month", month).maybeSingle<MonthCloseRow>(),
    // Movimientos con cuenta, por fecha real dentro del mes (el extracto va por fecha, no por mes del presupuesto)
    supabase
      .from("transactions")
      .select("id, occurred_on, amount, kind, merchant, account_id, status")
      .eq("household_id", me.household_id)
      .neq("status", "ignorado")
      .not("account_id", "is", null)
      .gte("occurred_on", start)
      .lt("occurred_on", end)
      .returns<Pick<TransactionRow, "id" | "occurred_on" | "amount" | "kind" | "merchant" | "account_id" | "status">[]>(),
    // Para saber cuánto tiene cada uno en los bolsillos compartidos
    supabase.from("pocket_movements").select("*").eq("household_id", me.household_id).returns<PocketMovementRow[]>(),
    supabase
      .from("transactions")
      .select("pocket_id, amount, reimbursed_amount, kind, status, occurred_on")
      .eq("household_id", me.household_id)
      .not("pocket_id", "is", null)
      .returns<Pick<TransactionRow, "pocket_id" | "amount" | "reimbursed_amount" | "kind" | "status" | "occurred_on">[]>(),
  ]);
  const pockets = pocketsRes.data ?? [];
  const movements = movementsRes.data ?? [];
  const sharedPocketIds = new Set(pockets.filter((p) => p.owner_member_id === null).map((p) => p.id));

  // Saldos de los grupos de ahorro que van a su bolsillo
  // Ingresos de ESE mes (pueden variar): de ahí sale el % de reparto del cierre
  const incomeMembers = await membersForMonth(ctx, month);
  const income = incomeMembers.reduce((a, m) => a + netIncome(m), 0);
  const sharedRows = buildBudgetRows({ lines: monthData.budgets, categories, txs: monthData.txs, incomeBase: income, memberId: null });
  const links = categories
    .filter((c) => !c.parent_id && c.pocket_id)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((c) => ({ categoryId: c.id, pocketId: c.pocket_id! }));
  const groupCloses = groupLeftovers(sharedRows, links).map((g) => {
    const alreadyMoved = movements.filter((m) => m.category_id === g.categoryId).reduce((a, m) => a + m.amount, 0);
    return {
      ...g,
      groupName: categories.find((c) => c.id === g.categoryId)?.name ?? "Grupo",
      pocketName: pockets.find((p) => p.id === g.pocketId)?.name ?? "Bolsillo",
      alreadyMoved,
      remaining: Math.max(0, g.leftover - alreadyMoved),
    };
  });

  const pocketTransfers = movements.filter((m) => sharedPocketIds.has(m.pocket_id)).reduce((a, m) => a + m.amount, 0);
  const summary = computeMonthClose(incomeMembers, monthData.txs, pocketTransfers);
  const settlement = computeSettlement(incomeMembers, monthData.txs);

  const accountTxs = accountTxRes.data ?? [];
  const reconcilable = accounts
    .filter((a) => a.is_active && a.type !== "efectivo")
    .map((a) => ({
      ...a,
      txs: accountTxs
        // Los pagos de tarjeta no se concilian: los gastos ya están en las compras de la tarjeta
        .filter((t) => t.account_id === a.id && t.kind !== "pago_tarjeta" && t.merchant !== BANK_TAX_MERCHANT)
        .map((t) => ({ id: t.id, date: t.occurred_on, amount: t.amount, kind: t.kind, description: t.merchant ?? "Movimiento" })),
    }));

  // Bolsillos compartidos (paso 3): lo ya pasado este mes y, si son de un grupo de ahorro, lo que le quedó
  const byMember = sharedPocketBalances(
    pockets,
    ctx.members.map((m) => m.id),
    allMovementsRes.data ?? [],
    pocketTxRes.data ?? [],
  );
  const sharedPockets = pockets
    .filter((p) => p.is_active && p.owner_member_id === null)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((p) => ({
      id: p.id,
      name: p.name,
      moved: movements.filter((m) => m.pocket_id === p.id).reduce((a, m) => a + m.amount, 0),
      suggested: groupCloses.find((g) => g.pocketId === p.id)?.remaining ?? 0,
      byMember: byMember.get(p.id) ?? {},
    }));

  return {
    pendingCount: monthData.pendingCount,
    sharedPockets,
    groupCloses,
    summary,
    settlement,
    close: closeRes.data ?? null,
    accounts: reconcilable,
  };
}
