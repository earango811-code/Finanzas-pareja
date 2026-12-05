"use client";

import { useState, useTransition } from "react";
import { closeMonth, reopenMonth, transferToPockets } from "@/app/(app)/cierre/actions";
import { MoneyInput } from "@/components/money-input";
import { allocate, formatCOP, formatPct } from "@/domain/money";

type Kind = "close" | "reopen";

const LABEL: Record<Kind, string> = {
  close: "Cerrar el mes",
  reopen: "Reabrir el mes",
};

/** Botón de una acción del cierre con su mensaje de resultado. */
export function CloseAction({ kind, month, disabled = false }: { kind: Kind; month: string; disabled?: boolean }) {
  const [busy, start] = useTransition();
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const fn = kind === "close" ? closeMonth : reopenMonth;

  return (
    <div className="flex flex-col gap-1">
      <button
        className={`btn ${kind === "reopen" ? "btn-ghost" : "btn-primary"}`}
        disabled={busy || disabled}
        onClick={() => {
          if (kind === "close" && !confirm("¿Cerrar el mes? Se guarda el ingreso final de cada uno.")) return;
          start(async () => {
            const r = await fn(month);
            setMsg(r.ok ? { text: r.message ?? "Listo" } : { text: r.error, error: true });
          });
        }}
      >
        {busy ? "Un momento…" : LABEL[kind]}
      </button>
      {msg && <p className={`text-center text-xs ${msg.error ? "text-red-600" : "text-emerald-600"}`}>{msg.text}</p>}
    </div>
  );
}

export interface SharedPocket {
  id: string;
  name: string;
  moved: number; // ya pasado este mes
  suggested: number; // lo que le quedó a su grupo de ahorro (0 si no tiene grupo)
  byMember: Record<string, number>; // cuánto tiene cada uno hoy en el bolsillo
}

interface MemberRatio {
  id: string;
  name: string;
  ratio: number;
  personalSpent: number; // sus gastos personales del mes
}

/** Reparte un valor con el % de cada uno (sin perder pesos). */
function splitBy(amount: number, members: MemberRatio[]): number[] {
  return allocate(amount, members.map((m) => m.ratio));
}

/** Paso 3: ustedes digitan cuánto va a cada bolsillo compartido. */
export function PocketTransferForm({
  month,
  pockets,
  available,
  members,
}: {
  month: string;
  pockets: SharedPocket[];
  available: number;
  members: MemberRatio[];
}) {
  const [values, setValues] = useState<Record<string, number | null>>(() =>
    Object.fromEntries(pockets.map((p) => [p.id, p.suggested > 0 ? p.suggested : null])),
  );
  const [busy, start] = useTransition();
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const total = Object.values(values).reduce<number>((a, v) => a + (v ?? 0), 0);
  const left = available - total;

  function submit() {
    const items = pockets.filter((p) => (values[p.id] ?? 0) > 0).map((p) => ({ pocketId: p.id, amount: values[p.id]! }));
    start(async () => {
      const r = await transferToPockets({ month, items });
      setMsg(r.ok ? { text: r.message ?? "Listo" } : { text: r.error, error: true });
      if (r.ok) setValues(Object.fromEntries(pockets.map((p) => [p.id, null])));
    });
  }

  return (
    <div className="card flex flex-col gap-3 p-4">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="muted">Dinero que quedó del mes</span>
        <span className="tabular font-semibold">{formatCOP(available)}</span>
      </div>
      <ul className="flex flex-col gap-3">
        {pockets.map((p) => (
          <li key={p.id} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between gap-2 text-sm">
              <span className="font-medium">🐷 {p.name}</span>
              <span className="muted text-xs">
                {p.moved > 0 ? `ya pasado ${formatCOP(p.moved)}` : p.suggested > 0 ? `sugerido ${formatCOP(p.suggested)}` : ""}
              </span>
            </div>
            <MoneyInput value={values[p.id] ?? null} onValueChange={(v) => setValues((s) => ({ ...s, [p.id]: v }))} placeholder="¿Cuánto pasan?" />
            <p className="muted text-xs">
              {(values[p.id] ?? 0) > 0 && (
                <>
                  Aporta{" "}
                  {splitBy(values[p.id] ?? 0, members)
                    .map((v, i) => `${members[i].name} ${formatCOP(v)}`)
                    .join(" · ")}
                  <br />
                </>
              )}
              Hoy tiene{" "}
              {members.map((m) => `${m.name} ${formatCOP(p.byMember[m.id] ?? 0)}`).join(" · ")}
            </p>
          </li>
        ))}
      </ul>
      {total > 0 && (
        <div className="rounded-xl bg-[var(--bg)] p-3 text-sm">
          <p className="mb-1 text-xs font-semibold">Lo que aporta cada uno ({members.map((m) => `${m.name} ${formatPct(m.ratio)}`).join(" · ")})</p>
          {members.map((m, i) => (
            <div key={m.id} className="flex justify-between">
              <span>{m.name}</span>
              <span className="tabular font-semibold">
                {formatCOP(pockets.reduce((a, p) => a + (splitBy(values[p.id] ?? 0, members)[i] ?? 0), 0))}
              </span>
            </div>
          ))}
        </div>
      )}
      {/* Lo que queda después de los bolsillos es el ahorro personal de cada uno */}
      <div className="rounded-xl border border-[var(--line)] p-3 text-sm">
        <p className="mb-2 text-xs font-semibold">Lo que le queda a cada uno para su ahorro</p>
        <table className="tabular w-full text-sm">
          <thead className="muted text-left text-xs">
            <tr>
              <th className="pb-1 font-normal" />
              {members.map((m) => (
                <th key={m.id} className="pb-1 text-right font-normal">{m.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className="py-1">Su parte de lo que queda</td>
              {splitBy(Math.max(0, left), members).map((v, i) => (
                <td key={members[i].id} className="text-right">{formatCOP(v)}</td>
              ))}
            </tr>
            <tr>
              <td className="py-1">− Sus gastos personales</td>
              {members.map((m) => (
                <td key={m.id} className="text-right">{formatCOP(m.personalSpent)}</td>
              ))}
            </tr>
            <tr className="border-t border-[var(--line)] font-bold">
              <td className="py-1">🐷 Para su ahorro</td>
              {splitBy(Math.max(0, left), members).map((v, i) => {
                const saving = v - members[i].personalSpent;
                return (
                  <td key={members[i].id} className={`text-right ${saving < 0 ? "text-red-600" : "text-emerald-700"}`}>
                    {formatCOP(saving)}
                  </td>
                );
              })}
            </tr>
          </tbody>
        </table>
      </div>

      <div className="flex items-baseline justify-between gap-2 border-t border-[var(--line)] pt-2 text-sm">
        <span className="muted">A bolsillos {formatCOP(total)}</span>
        <span className={`tabular font-semibold ${left < 0 ? "text-red-600" : ""}`}>
          {left < 0 ? `Se pasan por ${formatCOP(-left)}` : `Queda ${formatCOP(left)}`}
        </span>
      </div>
      <button className="btn btn-primary" disabled={busy || total <= 0} onClick={submit}>
        {busy ? "Pasando…" : `Pasar ${formatCOP(total)} a los bolsillos`}
      </button>
      {msg && <p className={`text-center text-xs ${msg.error ? "text-red-600" : "text-emerald-600"}`}>{msg.text}</p>}
    </div>
  );
}
