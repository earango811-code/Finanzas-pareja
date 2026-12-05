// Cuánto tiene cada uno en los bolsillos compartidos.
import { ownAmount } from "@/domain/money";
import { pocketMemberBalances, type MemberShares, type PocketEvent } from "@/domain/pockets";
import type { PocketMovementRow, PocketRow, TransactionRow } from "@/lib/db-types";

type PocketTx = Pick<TransactionRow, "pocket_id" | "amount" | "reimbursed_amount" | "kind" | "status" | "occurred_on">;

/** Movimientos del bolsillo y gastos pagados desde él, como entradas y salidas de plata. */
export function pocketEvents(pocketId: string, movements: PocketMovementRow[], txs: PocketTx[]): PocketEvent[] {
  return [
    ...movements
      .filter((m) => m.pocket_id === pocketId)
      .map((m): PocketEvent => ({
        date: m.occurred_on,
        dir: m.kind === "retiro" ? "out" : "in",
        amount: m.amount,
        shares: m.kind === "retiro" ? null : m.member_shares,
      })),
    ...txs
      .filter((t) => t.pocket_id === pocketId && t.status === "identificado" && (t.kind === "gasto" || t.kind === "ingreso"))
      .map((t): PocketEvent => ({ date: t.occurred_on, dir: t.kind === "gasto" ? "out" : "in", amount: ownAmount(t) })),
  ];
}

/** Para cada bolsillo compartido: { memberId: pesos }. */
export function sharedPocketBalances(
  pockets: Pick<PocketRow, "id" | "owner_member_id" | "opening_balance">[],
  memberIds: string[],
  movements: PocketMovementRow[],
  txs: PocketTx[],
): Map<string, MemberShares> {
  return new Map(
    pockets
      .filter((p) => p.owner_member_id === null)
      .map((p) => [p.id, pocketMemberBalances(memberIds, p.opening_balance, pocketEvents(p.id, movements, txs))]),
  );
}
