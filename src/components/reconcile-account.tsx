"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { ignoreTransactions } from "@/app/(app)/actions";
import { addStatementTransactions, recordBankTax, saveReconciliation } from "@/app/(app)/cierre/actions";
import { monthRange, shortDate } from "@/domain/dates";
import { formatCOP } from "@/domain/money";
import { reconcile, type AppTx } from "@/domain/reconcile";
import { BANK_TAX_GROUP, isBankTax, isCardPayment, parseStatement, type StatementLine } from "@/domain/statement";
import type { ReconciliationInfo } from "@/lib/month-close-data";
import { xlsxToText } from "@/lib/xlsx";

interface Props {
  month: string;
  account: { id: string; name: string; owner: string; last4: string | null; txs: AppTx[] };
  info: ReconciliationInfo | null;
  closed: boolean;
}

const lineKey = (l: StatementLine, i: number) => `${l.date}-${l.amount}-${l.direction}-${i}`;

export function ReconcileAccount({ month, account, info, closed }: Props) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [invert, setInvert] = useState(false);
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState(0);
  const [msg, setMsg] = useState<{ text: string; error?: boolean } | null>(null);
  const [busy, start] = useTransition();

  const { start: from, end: to } = monthRange(month);
  const parsed = useMemo(() => parseStatement(text, { invertSigns: invert }), [text, invert]);
  const monthLines = parsed.lines.filter((l) => l.date >= from && l.date < to);
  // Los pagos a tarjetas de crédito no se tienen en cuenta: van aparte y no se cruzan
  const cardPayments = monthLines.filter((l) => l.direction === "debito" && isCardPayment(l.description));
  // El 4x1000 no se cruza línea por línea: se suma y se registra solo como un gasto del mes
  const taxLines = monthLines.filter((l) => isBankTax(l.description));
  const taxTotal = taxLines.reduce((a, l) => a + (l.direction === "debito" ? l.amount : -l.amount), 0);
  const inMonth = monthLines.filter((l) => !(l.direction === "debito" && isCardPayment(l.description)) && !isBankTax(l.description));
  const outside = parsed.lines.length - monthLines.length;
  const result = useMemo(() => reconcile(inMonth, account.txs.filter((t) => !removed.has(t.id))), [inMonth, account.txs, removed]);
  // Solo las salidas de plata se agregan. Las entradas (lo que te devuelven, ingresos,
  // traslados) se muestran aparte: los ingresos no se registran en la app.
  const missing = result.onlyInBank.map((l, i) => ({ l, key: lineKey(l, i) })).filter((m) => m.l.direction === "debito");
  const incoming = result.onlyInBank.filter((l) => l.direction === "credito");
  const selected = picked ?? new Set(missing.map((m) => m.key));

  // Registro automático del 4x1000 (una vez por valor; si cambia el extracto, se actualiza)
  const [taxSaved, setTaxSaved] = useState<number | null>(null);
  useEffect(() => {
    if (closed || !text || taxLines.length === 0 || taxSaved === taxTotal) return;
    setTaxSaved(taxTotal);
    recordBankTax({ accountId: account.id, month, amount: Math.max(0, taxTotal) }).then((r) => {
      if (!r.ok) setMsg({ text: r.error, error: true });
    });
  }, [closed, text, taxLines.length, taxTotal, taxSaved, account.id, month]);

  const run = (fn: () => Promise<{ ok: boolean; message?: string; error?: string }>, after?: () => void) =>
    start(async () => {
      const r = await fn();
      setMsg(r.ok ? { text: r.message ?? "Listo" } : { text: r.error ?? "No se pudo", error: true });
      if (r.ok) after?.();
    });

  async function readFile(f: File) {
    setMsg(null);
    const buf = await f.arrayBuffer();
    const head = new Uint8Array(buf.slice(0, 2));
    try {
      if (head[0] === 0x50 && head[1] === 0x4b) {
        // Excel (.xlsx): los movimientos de la cuenta, o el extracto de la tarjeta (hoja PESOS)
        const t = await xlsxToText(buf);
        setText(t);
        // En el extracto de la tarjeta las compras vienen en positivo
        if (/n[uú]mero de autorizaci[oó]n|valor movimiento/i.test(t)) setInvert(true);
      } else {
        // Los CSV del banco a veces vienen en Latin-1: si UTF-8 trae caracteres inválidos, se reintenta
        let t = new TextDecoder("utf-8").decode(buf);
        if (t.includes("�")) t = new TextDecoder("windows-1252").decode(buf);
        setText(t);
      }
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : "No se pudo leer el archivo", error: true });
    }
    setPicked(null);
  }

  return (
    <li className="card overflow-hidden">
      <button className="flex w-full items-center gap-3 p-4 text-left" onClick={() => setOpen((v) => !v)}>
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[var(--bg)] text-base" aria-hidden>
          {info ? "✅" : "🏦"}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">
            {account.name}
            {account.last4 && <span className="muted"> *{account.last4}</span>}
          </span>
          <span className="muted block truncate text-xs">
            {account.owner} ·{" "}
            {info
              ? `Conciliada ${shortDate(info.at.slice(0, 10))}: ${info.matched} cuadran, ${info.added} agregados, ${info.removed} quitados`
              : `${account.txs.length} movimientos en la app · sin conciliar`}
          </span>
        </span>
        <span className="muted">{open ? "▴" : "▾"}</span>
      </button>

      {open && (
        <div className="flex flex-col gap-3 border-t border-[var(--line)] bg-[var(--bg)] p-4 text-sm">
          {closed ? (
            <p className="muted text-xs">El mes está cerrado. Reábrelo para conciliar de nuevo.</p>
          ) : (
            <>
              <p className="muted text-xs">
                Sube el Excel que descargas de Bancolombia: “Movimientos” de la cuenta de ahorros, o el extracto detallado de la
                tarjeta (se usa la hoja PESOS). También sirve un CSV o pegar las filas (fecha, descripción y valor). Los pagos en
                efectivo no van aquí: no pasan por el banco.
              </p>
              <input
                type="file"
                accept=".xlsx,.csv,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                className="text-xs"
                onChange={(e) => e.target.files?.[0] && readFile(e.target.files[0])}
              />
              <textarea
                className="input min-h-24 font-mono text-xs"
                placeholder={"Fecha;Descripción;Valor\n01/11/2026;COMPRA EN D1;-45.300"}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setPicked(null);
                }}
              />
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={invert} onChange={(e) => setInvert(e.target.checked)} />
                Las compras vienen en positivo (extracto de tarjeta de crédito)
              </label>
            </>
          )}

          {!closed && text && (
            <>
              <p className="text-xs">
                <b>{inMonth.length}</b> movimientos del extracto en el mes
                {outside > 0 && ` · ${outside} de otros meses (no se tienen en cuenta)`}
                {parsed.skipped > 0 && ` · ${parsed.skipped} filas sin leer`}
                {" · "}
                <span className="text-emerald-700">✓ {result.matched.length} cuadran</span>
              </p>

              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold">Gastos en el banco que no están en la app ({missing.length})</h3>

                {missing.length === 0 ? (
                  <p className="muted text-xs">Nada que agregar.</p>
                ) : (
                  <>
                    <ul className="card divide-y divide-[var(--line)]">
                      {missing.map(({ l, key }) => (
                        <li key={key}>
                          <label className="flex items-center gap-2 px-3 py-2">
                            <input
                              type="checkbox"
                              checked={selected.has(key)}
                              onChange={(e) => {
                                const s = new Set(selected);
                                if (e.target.checked) s.add(key);
                                else s.delete(key);
                                setPicked(s);
                              }}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate">{l.description}</span>
                              <span className="muted text-xs">{shortDate(l.date)}</span>
                            </span>
                            <span className="tabular font-semibold">−{formatCOP(l.amount)}</span>
                          </label>
                        </li>
                      ))}
                    </ul>
                    <button
                      className="btn btn-primary"
                      disabled={busy || selected.size === 0}
                      onClick={() => {
                        const lines = missing.filter((m) => selected.has(m.key)).map((m) => m.l);
                        run(() => addStatementTransactions({ accountId: account.id, month, lines }), () => setAdded((a) => a + lines.length));
                      }}
                    >
                      Agregar {selected.size} a Pendientes
                    </button>
                  </>
                )}
              </section>

              {taxLines.length > 0 && (
                <p className="text-xs text-emerald-700">
                  ✓ 4x1000 del mes: {formatCOP(Math.max(0, taxTotal))} ({taxLines.length} cobros) registrado como gasto compartido en{" "}
                  {BANK_TAX_GROUP}.
                </p>
              )}

              {cardPayments.length > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer font-semibold">
                    Pagos a tarjetas de crédito ({cardPayments.length}) · no se tienen en cuenta
                  </summary>
                  <p className="muted mt-1">Los gastos ya están en las compras de cada tarjeta; el pago solo mueve la plata.</p>
                  <ul className="card mt-2 divide-y divide-[var(--line)]">
                    {cardPayments.map((l, i) => (
                      <li key={lineKey(l, i)} className="flex items-center gap-2 px-3 py-2">
                        <span className="min-w-0 flex-1 truncate">{l.description}</span>
                        <span className="muted">{shortDate(l.date)}</span>
                        <span className="tabular font-semibold">−{formatCOP(l.amount)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {incoming.length > 0 && (
                <details className="text-xs">
                  <summary className="cursor-pointer font-semibold">
                    Entradas de plata ({incoming.length}) · no se registran
                  </summary>
                  <p className="muted mt-1">
                    Ingresos, traslados y lo que te devuelven cuando pagaste por otros. Lo que te devuelven ya está descontado
                    en el gasto (“Pagué por otros”), así que no hay que agregarlo.
                  </p>
                  <ul className="card mt-2 divide-y divide-[var(--line)]">
                    {incoming.map((l, i) => (
                      <li key={lineKey(l, i)} className="flex items-center gap-2 px-3 py-2">
                        <span className="min-w-0 flex-1 truncate">{l.description}</span>
                        <span className="muted">{shortDate(l.date)}</span>
                        <span className="tabular font-semibold text-emerald-600">+{formatCOP(l.amount)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              <section className="flex flex-col gap-2">
                <h3 className="text-xs font-semibold">En la app y no en el banco ({result.onlyInApp.length})</h3>
                {result.onlyInApp.length === 0 ? (
                  <p className="muted text-xs">Todo lo de la app aparece en el extracto.</p>
                ) : (
                  <ul className="card divide-y divide-[var(--line)]">
                    {result.onlyInApp.map((t) => (
                      <li key={t.id} className="flex items-center gap-2 px-3 py-2">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{t.description}</span>
                          <span className="muted text-xs">{shortDate(t.date)}</span>
                        </span>
                        <span className="tabular font-semibold">{formatCOP(t.amount)}</span>
                        <button
                          className="chip !py-1 text-xs text-red-600"
                          disabled={busy}
                          onClick={() => run(() => ignoreTransactions([t.id]), () => setRemoved((s) => new Set(s).add(t.id)))}
                        >
                          Quitar
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {result.onlyInApp.length > 0 && (
                  <p className="muted text-xs">“Quitar” lo marca como ignorado (no cuenta en nada). Déjalo si de verdad fue con esta cuenta.</p>
                )}
              </section>

              <button
                className="btn btn-ghost"
                disabled={busy}
                onClick={() =>
                  run(() =>
                    saveReconciliation({
                      month,
                      accountId: account.id,
                      lines: inMonth.length,
                      matched: result.matched.length,
                      added,
                      removed: removed.size,
                    }),
                  )
                }
              >
                ✓ Marcar la cuenta como conciliada
              </button>
            </>
          )}
          {msg && <p className={`text-xs ${msg.error ? "text-red-600" : "text-emerald-600"}`}>{msg.text}</p>}
        </div>
      )}
    </li>
  );
}
