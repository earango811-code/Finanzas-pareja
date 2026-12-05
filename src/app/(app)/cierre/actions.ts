"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionResult } from "@/app/(app)/actions";
import { monthLabel, monthRange, todayBogota } from "@/domain/dates";
import { allocate, formatCOP } from "@/domain/money";
import { splitShares } from "@/domain/split";
import { BANK_TAX_GROUP, BANK_TAX_MERCHANT } from "@/domain/statement";
import { getHousehold } from "@/lib/household";
import { membersForMonth } from "@/lib/incomes";
import { loadCloseData, type ReconciliationInfo } from "@/lib/month-close-data";

const uuid = z.string().uuid();
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Mes inválido");

function fail(e: unknown): ActionResult {
  if (e instanceof z.ZodError) return { ok: false, error: e.issues.map((i) => i.message).join(", ") };
  return { ok: false, error: e instanceof Error ? e.message : "Error inesperado" };
}

function refresh() {
  revalidatePath("/", "layout");
}

/** Último día del mes, para registrar los movimientos del cierre dentro del mes que se cierra. */
function closingDate(month: string): string {
  const today = todayBogota();
  const { start, end } = monthRange(month);
  return today >= start && today < end ? today : new Date(Date.parse(`${end}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
}

async function assertOpen(supabase: Awaited<ReturnType<typeof getHousehold>>["supabase"], householdId: string, month: string) {
  const { data } = await supabase.from("month_closes").select("closed_at").eq("household_id", householdId).eq("month", month).maybeSingle<{ closed_at: string | null }>();
  if (data?.closed_at) throw new Error(`${monthLabel(month)} ya está cerrado: reábrelo para hacer cambios`);
}

// ---------------------------------------------------------------------------
// Paso 1: conciliación con el extracto
// ---------------------------------------------------------------------------

const lineSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  description: z.string().trim().max(200),
  amount: z.number().int().positive().max(100_000_000_000),
  direction: z.enum(["debito", "credito"]),
});

const addLinesSchema = z.object({ accountId: uuid, month: monthSchema, lines: z.array(lineSchema).min(1).max(500) });

/** Lo que está en el extracto y no en la app entra a Pendientes para clasificarlo. */
export async function addStatementTransactions(input: z.input<typeof addLinesSchema>): Promise<ActionResult> {
  try {
    const p = addLinesSchema.parse(input);
    const { supabase, me, accounts } = await getHousehold();
    await assertOpen(supabase, me.household_id, p.month);
    const account = accounts.find((a) => a.id === p.accountId);
    if (!account) throw new Error("Cuenta no encontrada");

    // Huella para no duplicar si se agrega dos veces el mismo extracto
    const seen = new Map<string, number>();
    const rows = p.lines.map((l) => {
      const base = `extracto:${account.id}:${l.date}:${l.direction}:${l.amount}:${l.description.toLowerCase()}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      return {
        household_id: me.household_id,
        occurred_on: l.date,
        amount: l.amount,
        merchant: l.description || "Movimiento del extracto",
        raw_description: `Extracto: ${l.description}`,
        account_id: account.id,
        account_last4: account.last4,
        paid_by_member_id: account.owner_member_id,
        source: "csv" as const,
        status: "pendiente" as const,
        kind: l.direction === "credito" ? ("ingreso" as const) : ("gasto" as const),
        dedupe_hash: `${base}:${n}`,
      };
    });
    const { data: existing } = await supabase
      .from("transactions")
      .select("dedupe_hash")
      .eq("household_id", me.household_id)
      .in("dedupe_hash", rows.map((r) => r.dedupe_hash));
    const have = new Set((existing ?? []).map((e) => e.dedupe_hash as string));
    const fresh = rows.filter((r) => !have.has(r.dedupe_hash));
    if (fresh.length) {
      const { error } = await supabase.from("transactions").insert(fresh);
      if (error) throw new Error(error.message);
    }
    refresh();
    return {
      ok: true,
      message: fresh.length
        ? `${fresh.length} movimiento${fresh.length === 1 ? "" : "s"} agregado${fresh.length === 1 ? "" : "s"} a Pendientes`
        : "Ya estaban agregados",
    };
  } catch (e) {
    return fail(e);
  }
}

const bankTaxSchema = z.object({ accountId: uuid, month: monthSchema, amount: z.number().int().min(0).max(100_000_000) });

/**
 * El 4x1000 del mes de una cuenta, automático: un solo gasto compartido en "Cosas varias" con
 * fecha del último día del mes. Si se vuelve a cargar el extracto, se actualiza el valor.
 */
export async function recordBankTax(input: z.input<typeof bankTaxSchema>): Promise<ActionResult> {
  try {
    const p = bankTaxSchema.parse(input);
    const { supabase, me, accounts, categories, user } = await getHousehold();
    await assertOpen(supabase, me.household_id, p.month);
    const account = accounts.find((a) => a.id === p.accountId);
    if (!account) throw new Error("Cuenta no encontrada");
    const group = categories.find((c) => !c.parent_id && !c.is_income && c.name === BANK_TAX_GROUP);
    if (!group) throw new Error(`No existe el grupo "${BANK_TAX_GROUP}"`);
    const hash = `4x1000:${account.id}:${p.month}`;
    const { data: prev } = await supabase
      .from("transactions")
      .select("id, amount")
      .eq("household_id", me.household_id)
      .eq("dedupe_hash", hash)
      .maybeSingle<{ id: string; amount: number }>();
    if (prev) {
      if (prev.amount === p.amount) return { ok: true, message: "El 4x1000 ya estaba registrado" };
      const { error } = p.amount > 0
        ? await supabase.from("transactions").update({ amount: p.amount }).eq("id", prev.id)
        : await supabase.from("transactions").delete().eq("id", prev.id);
      if (error) throw new Error(error.message);
    } else if (p.amount > 0) {
      const { error } = await supabase.from("transactions").insert({
        household_id: me.household_id,
        occurred_on: lastDayOf(p.month),
        amount: p.amount,
        merchant: BANK_TAX_MERCHANT,
        notes: `4x1000 de ${monthLabel(p.month)} (${account.name})`,
        account_id: account.id,
        account_last4: account.last4,
        paid_by_member_id: account.owner_member_id,
        source: "csv",
        status: "identificado",
        kind: "gasto",
        scope: "compartido",
        category_id: group.id,
        identified_by: user.id,
        identified_at: new Date().toISOString(),
        dedupe_hash: hash,
      });
      if (error) throw new Error(error.message);
    }
    refresh();
    return { ok: true, message: `4x1000 de ${formatCOP(p.amount)} registrado en ${BANK_TAX_GROUP}` };
  } catch (e) {
    return fail(e);
  }
}

/** "2026-11" → "2026-11-30". */
function lastDayOf(month: string): string {
  const { end } = monthRange(month);
  return new Date(Date.parse(`${end}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);
}

const reconciledSchema = z.object({
  month: monthSchema,
  accountId: uuid,
  lines: z.number().int().min(0),
  matched: z.number().int().min(0),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
});

export async function saveReconciliation(input: z.input<typeof reconciledSchema>): Promise<ActionResult> {
  try {
    const p = reconciledSchema.parse(input);
    const { supabase, me, accounts } = await getHousehold();
    if (!accounts.some((a) => a.id === p.accountId)) throw new Error("Cuenta no encontrada");
    await assertOpen(supabase, me.household_id, p.month);
    const { data: current } = await supabase
      .from("month_closes")
      .select("reconciliations")
      .eq("household_id", me.household_id)
      .eq("month", p.month)
      .maybeSingle<{ reconciliations: Record<string, ReconciliationInfo> }>();
    const reconciliations = {
      ...(current?.reconciliations ?? {}),
      [p.accountId]: { at: new Date().toISOString(), lines: p.lines, matched: p.matched, added: p.added, removed: p.removed },
    };
    const { error } = await supabase
      .from("month_closes")
      .upsert({ household_id: me.household_id, month: p.month, reconciliations }, { onConflict: "household_id,month" });
    if (error) throw new Error(error.message);
    refresh();
    return { ok: true, message: "Cuenta conciliada" };
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------------------
// Paso 3: pasar a los bolsillos compartidos lo que ustedes digiten
// ---------------------------------------------------------------------------

const toPocketsSchema = z.object({
  month: monthSchema,
  items: z
    .array(z.object({ pocketId: uuid, amount: z.number().int().positive().max(100_000_000_000) }))
    .min(1, "Escribe cuánto va a algún bolsillo")
    .max(20),
});

export async function transferToPockets(input: z.input<typeof toPocketsSchema>): Promise<ActionResult> {
  try {
    const p = toPocketsSchema.parse(input);
    const ctx = await getHousehold();
    const { supabase, me, categories } = ctx;
    await assertOpen(supabase, me.household_id, p.month);
    // Cada uno aporta con el % del reparto de ese mes (según sus ingresos del mes)
    const shares = splitShares(await membersForMonth(ctx, p.month));
    const { data: pockets } = await supabase
      .from("pockets")
      .select("id, name, owner_member_id")
      .eq("household_id", me.household_id)
      .in("id", p.items.map((x) => x.pocketId))
      .returns<{ id: string; name: string; owner_member_id: string | null }[]>();
    const byId = new Map((pockets ?? []).map((x) => [x.id, x]));
    for (const it of p.items) {
      const pk = byId.get(it.pocketId);
      if (!pk) throw new Error("Bolsillo no encontrado");
      if (pk.owner_member_id !== null) throw new Error(`"${pk.name}" es personal: aquí solo van los bolsillos compartidos`);
    }
    const date = closingDate(p.month);
    const { error } = await supabase.from("pocket_movements").insert(
      p.items.map((it) => ({
        household_id: me.household_id,
        pocket_id: it.pocketId,
        kind: "sobrante",
        amount: it.amount,
        occurred_on: date,
        month: p.month,
        // Si el bolsillo es el de un grupo de ahorro (Ahorro, Viaje…), queda ligado a ese grupo
        category_id: categories.find((c) => !c.parent_id && c.pocket_id === it.pocketId)?.id ?? null,
        note: `Cierre de ${monthLabel(p.month)}`,
        member_shares: Object.fromEntries(
          allocate(it.amount, shares.map((x) => x.ratio)).map((v, i) => [shares[i].memberId, v]),
        ),
      })),
    );
    if (error) throw new Error(error.message);
    refresh();
    const total = p.items.reduce((a, x) => a + x.amount, 0);
    return { ok: true, message: `${formatCOP(total)} pasados a ${p.items.map((x) => byId.get(x.pocketId)!.name).join(", ")}` };
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------------------
// Paso 4: cerrar (guarda el ingreso final de cada uno) y reabrir
// ---------------------------------------------------------------------------

/** Marca de los aportes automáticos al ahorro personal de un mes (para no duplicarlos al reabrir/cerrar). */
const personalSavingsNote = (month: string) => `Ahorro personal · cierre de ${month}`;

/**
 * Lo que sobra después de los bolsillos compartidos va al ahorro personal de cada uno: su parte
 * (con el % del reparto) menos sus gastos personales. Se guarda en su bolsillo "Ahorro <nombre>".
 */
async function savePersonalSavings(ctx: Awaited<ReturnType<typeof getHousehold>>, month: string, amounts: { memberId: string; amount: number }[]) {
  const { supabase, me, members } = ctx;
  const note = personalSavingsNote(month);
  await supabase.from("pocket_movements").delete().eq("household_id", me.household_id).eq("month", month).eq("note", note);
  const { data: pockets } = await supabase
    .from("pockets")
    .select("id, name, owner_member_id")
    .eq("household_id", me.household_id)
    .returns<{ id: string; name: string; owner_member_id: string | null }[]>();
  const rows = [];
  for (const a of amounts) {
    if (a.amount <= 0) continue;
    const member = members.find((x) => x.id === a.memberId)!;
    const name = `Ahorro ${member.display_name}`;
    let pocket = (pockets ?? []).find((p) => p.owner_member_id === member.id && p.name === name);
    if (!pocket) {
      const { data, error } = await supabase
        .from("pockets")
        .insert({ household_id: me.household_id, name, owner_member_id: member.id, sort_order: 50 })
        .select("id, name, owner_member_id")
        .single<{ id: string; name: string; owner_member_id: string | null }>();
      if (error || !data) throw new Error(error?.message ?? "No se pudo crear el bolsillo de ahorro personal");
      pocket = data;
    }
    rows.push({ household_id: me.household_id, pocket_id: pocket.id, kind: "sobrante", amount: a.amount, occurred_on: closingDate(month), month, note });
  }
  if (rows.length) {
    const { error } = await supabase.from("pocket_movements").insert(rows);
    if (error) throw new Error(error.message);
  }
}

export async function closeMonth(month: string): Promise<ActionResult> {
  try {
    const m = monthSchema.parse(month);
    const ctx = await getHousehold();
    const data = await loadCloseData(ctx, m);
    if (data.pendingCount > 0) throw new Error(`Quedan ${data.pendingCount} pendientes de ${monthLabel(m)}: clasifícalos antes de cerrar`);
    const summary = {
      ...data.summary,
      names: Object.fromEntries(ctx.members.map((x) => [x.id, x.display_name])),
      settlement: data.settlement.transfer,
    };
    const { error } = await ctx.supabase
      .from("month_closes")
      .upsert(
        { household_id: ctx.me.household_id, month: m, closed_at: new Date().toISOString(), closed_by: ctx.user.id, summary },
        { onConflict: "household_id,month" },
      );
    if (error) throw new Error(error.message);
    await savePersonalSavings(ctx, m, data.summary.members.map((x) => ({ memberId: x.memberId, amount: x.free })));
    refresh();
    return { ok: true, message: `${monthLabel(m)} cerrado: lo que sobró pasó al ahorro personal de cada uno` };
  } catch (e) {
    return fail(e);
  }
}

export async function reopenMonth(month: string): Promise<ActionResult> {
  try {
    const m = monthSchema.parse(month);
    const { supabase, me } = await getHousehold();
    const { error } = await supabase.from("month_closes").update({ closed_at: null, closed_by: null }).eq("household_id", me.household_id).eq("month", m);
    if (error) throw new Error(error.message);
    // Se deshace el aporte automático al ahorro personal; al volver a cerrar se recalcula
    await supabase.from("pocket_movements").delete().eq("household_id", me.household_id).eq("month", m).eq("note", personalSavingsNote(m));
    refresh();
    return { ok: true, message: "Mes reabierto" };
  } catch (e) {
    return fail(e);
  }
}
