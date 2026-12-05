// Bolsillos: plata apartada para un fin (viaje, imprevistos…).
import { allocate } from "./money";
import type { BudgetRow } from "./budget";
import type { TxKind, TxScope, TxStatus } from "./types";

export type PocketMovementKind = "aporte" | "sobrante" | "retiro";

export interface PocketMovement {
  kind: PocketMovementKind;
  amount: number;
}

/** Movimiento real marcado como "pagado desde este bolsillo". */
export interface PocketTx {
  amount: number;
  kind: TxKind;
  status: TxStatus;
}

export interface PocketSummary {
  balance: number;
  contributed: number; // aportes + sobrantes
  spent: number; // retiros + gastos pagados desde el bolsillo (neto de devoluciones)
  progress: number | null; // saldo / meta (0..1+), null sin meta
}

/** Saldo = inicial + aportes + sobrantes − retiros − gastos pagados desde el bolsillo. */
export function pocketSummary(
  pocket: { opening_balance: number; target_amount: number | null },
  movements: PocketMovement[],
  txs: PocketTx[],
): PocketSummary {
  let contributed = 0;
  let spent = 0;
  for (const m of movements) {
    if (m.kind === "retiro") spent += m.amount;
    else contributed += m.amount;
  }
  for (const t of txs) {
    if (t.status !== "identificado") continue;
    if (t.kind === "gasto") spent += t.amount;
    else if (t.kind === "ingreso") spent -= t.amount; // devolución vuelve al bolsillo
  }
  const balance = pocket.opening_balance + contributed - spent;
  return {
    balance,
    contributed,
    spent,
    progress: pocket.target_amount ? balance / pocket.target_amount : null,
  };
}

/**
 * Sobrante del mes: presupuesto para gastar (sin el grupo Ahorro) menos lo gastado.
 * Es lo que se puede pasar a un bolsillo al cerrar el mes. Nunca negativo.
 */
export function monthLeftover(rows: BudgetRow[]): number {
  const spendRows = rows.filter((r) => r.group !== "ahorro");
  const budgeted = spendRows.reduce((a, r) => a + r.budgeted, 0);
  const spent = spendRows.reduce((a, r) => a + r.spent, 0);
  return Math.max(0, budgeted - spent);
}

/**
 * Saldo con el que termina el mes cada grupo ligado a un bolsillo (Ahorro, Fondo de
 * imprevistos, Viaje…): presupuesto − lo gastado en ese grupo. Nunca negativo.
 */
export function groupLeftovers(
  rows: BudgetRow[],
  links: { categoryId: string; pocketId: string }[],
): { categoryId: string; pocketId: string; budgeted: number; spent: number; leftover: number }[] {
  return links.map((l) => {
    const r = rows.find((x) => x.categoryId === l.categoryId);
    const budgeted = r?.budgeted ?? 0;
    const spent = r?.spent ?? 0;
    return { ...l, budgeted, spent, leftover: Math.max(0, budgeted - spent) };
  });
}

/**
 * Un gasto compartido solo se puede pagar desde un bolsillo compartido; uno personal,
 * solo desde un bolsillo personal de quien pagó.
 */
export function pocketFitsTx(
  pocketOwner: string | null,
  tx: { scope: TxScope | null; paid_by_member_id: string },
): boolean {
  if (tx.scope === "compartido") return pocketOwner === null;
  if (tx.scope === "personal") return pocketOwner === tx.paid_by_member_id;
  return false;
}

/** Plata de cada uno en un movimiento de un bolsillo compartido: { memberId: pesos }. */
export type MemberShares = Record<string, number>;

export interface PocketEvent {
  date: string; // YYYY-MM-DD, para el orden
  dir: "in" | "out"; // entra o sale plata del bolsillo
  amount: number;
  shares?: MemberShares | null; // quién puso cuánto (solo en lo que entra)
}

/**
 * Cuánto tiene cada uno en un bolsillo compartido. Lo que cada uno aporta es suyo; lo que
 * sale (retiros, gastos pagados desde el bolsillo) se descuenta en proporción a lo que cada
 * uno tiene en ese momento. Lo que entra sin saber de quién (saldo inicial, aportes viejos,
 * devoluciones) se reparte igual: en proporción a lo que tiene cada uno, o por partes iguales.
 */
export function pocketMemberBalances(memberIds: string[], opening: number, events: PocketEvent[]): MemberShares {
  const bal = new Map(memberIds.map((id) => [id, 0]));
  const spread = (amount: number, sign: 1 | -1) => {
    const ids = [...bal.keys()];
    const held = ids.map((id) => Math.max(0, bal.get(id)!));
    const weights = held.some((h) => h > 0) ? held : ids.map(() => 1);
    allocate(amount, weights).forEach((v, i) => bal.set(ids[i], bal.get(ids[i])! + sign * v));
  };
  if (opening) spread(Math.abs(opening), opening > 0 ? 1 : -1);
  for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
    if (e.dir === "out") spread(e.amount, -1);
    else if (e.shares && Object.keys(e.shares).some((id) => bal.has(id))) {
      for (const [id, v] of Object.entries(e.shares)) if (bal.has(id)) bal.set(id, bal.get(id)! + v);
    } else spread(e.amount, 1);
  }
  return Object.fromEntries(bal);
}
