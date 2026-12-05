import Link from "next/link";
import { CloseAction, PocketTransferForm } from "@/components/close-actions";
import { SettleButton } from "@/components/settle-button";
import { PageHeader } from "@/components/page-header";
import { ReconcileAccount } from "@/components/reconcile-account";
import { currentMonth, isValidMonth, monthLabel, monthRange, shiftMonth, shortDate, todayBogota } from "@/domain/dates";
import { formatCOP, formatPct } from "@/domain/money";
import { getHousehold, memberName } from "@/lib/household";
import { loadCloseData } from "@/lib/month-close-data";

export const metadata = { title: "Cierre de mes" };

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 font-semibold">
        <span
          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-sm ${done ? "bg-emerald-600 text-white" : "bg-[var(--line)]"}`}
          aria-hidden
        >
          {done ? "✓" : n}
        </span>
        {title}
      </h2>
      {children}
    </section>
  );
}

export default async function CierrePage({ searchParams }: { searchParams: Promise<{ mes?: string }> }) {
  const sp = await searchParams;
  const ctx = await getHousehold();
  const { members, household } = ctx;
  // Por defecto, el mes anterior (el que toca cerrar); nunca antes del mes en que empezaron
  const fallback = shiftMonth(currentMonth(), -1);
  const month = isValidMonth(sp.mes)
    ? sp.mes
    : household.start_month && fallback < household.start_month
      ? household.start_month
      : fallback;
  const data = await loadCloseData(ctx, month);
  const closed = !!data.close?.closed_at;
  const recon = data.close?.reconciliations ?? {};
  const reconciledCount = data.accounts.filter((a) => recon[a.id]).length;
  const name = (id: string) => memberName(ctx, id);
  const s = data.summary;
  // La liquidación queda con fecha dentro del mes que se cierra (último día, o hoy si es este mes)
  const today = todayBogota();
  const { start: monthStart, end: monthEnd } = monthRange(month);
  const settleDate =
    today >= monthStart && today < monthEnd ? today : new Date(Date.parse(`${monthEnd}T12:00:00Z`) - 864e5).toISOString().slice(0, 10);

  return (
    <>
      <PageHeader title="Cierre de mes" month={month} basePath="/cierre" backHref="/mas" />
      <div className="flex flex-col gap-6 px-4 pb-10">
        {closed ? (
          <div className="card flex flex-col gap-2 border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
            <p>
              ✓ <span className="capitalize">{monthLabel(month)}</span> está cerrado desde el {shortDate(data.close!.closed_at!.slice(0, 10))}.
            </p>
            <CloseAction kind="reopen" month={month} />
          </div>
        ) : (
          <p className="muted text-xs">
            En orden: cuadrar con el banco, quedar a paz y salvo entre los dos, pasar plata a los bolsillos compartidos y cerrar.
          </p>
        )}

        <Step
          n={1}
          title="Conciliación con el extracto del banco"
          done={data.accounts.length > 0 && reconciledCount === data.accounts.length && data.pendingCount === 0}
        >
          <p className="muted -mt-1 text-xs">
            Cruza el extracto de cada cuenta con lo registrado en la app: lo que falte en la app se agrega a Pendientes y lo que no
            aparezca en el banco se puede quitar. {reconciledCount} de {data.accounts.length} cuentas conciliadas.
          </p>
          <ul className="flex flex-col gap-3">
            {data.accounts.map((a) => (
              <ReconcileAccount
                key={a.id}
                month={month}
                closed={closed}
                info={recon[a.id] ?? null}
                account={{ id: a.id, name: a.name, owner: name(a.owner_member_id), last4: a.card_last4 ?? a.last4, txs: a.txs }}
              />
            ))}
          </ul>
          {data.accounts.length === 0 && (
            <Link href="/ajustes/cuentas" className="card block p-4 text-sm">
              Registren primero sus cuentas y tarjetas →
            </Link>
          )}
          {data.pendingCount > 0 ? (
            <Link href="/pendientes" className="card flex items-center gap-3 border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              <span className="flex-1">
                Quedan <b>{data.pendingCount}</b> movimientos de este mes por clasificar (lo agregado del extracto y lo que estaba en
                Pendientes). Sin eso no cuentan en el reparto ni en el cierre.
              </span>
              <span>›</span>
            </Link>
          ) : (
            <p className="muted text-xs">✓ No quedan pendientes de este mes.</p>
          )}
        </Step>

        <Step n={2} title="Quedar a paz y salvo" done={!data.settlement.transfer}>
          {data.settlement.transfer ? (
            <div className="card flex flex-col gap-3 p-4 text-sm">
              <p>
                <b>{name(data.settlement.transfer.from)}</b> le debe <b>{formatCOP(data.settlement.transfer.amount)}</b> a{" "}
                <b>{name(data.settlement.transfer.to)}</b> por los gastos compartidos del mes.
              </p>
              <p className="muted text-xs">
                Cuando le transfiera, márquenlo aquí: queda registrado como liquidación de este mes y el siguiente empieza en cero.
              </p>
              {!closed && (
                <SettleButton
                  from={data.settlement.transfer.from}
                  to={data.settlement.transfer.to}
                  amount={data.settlement.transfer.amount}
                  date={settleDate}
                />
              )}
            </div>
          ) : (
            <p className="muted text-sm">✓ A paz y salvo: nadie le debe a nadie este mes.</p>
          )}
        </Step>

        <Step n={3} title="Pasar plata a los bolsillos compartidos" done={data.sharedPockets.some((p) => p.moved > 0)}>
          <p className="muted -mt-1 text-xs">
            Escriban cuánto va a cada bolsillo. Como referencia, lo que quedó del mes es el ingreso de los dos menos el gasto
            compartido y lo que ya pasaron.
          </p>
          {data.sharedPockets.length === 0 ? (
            <Link href="/bolsillos" className="card block p-4 text-sm">
              Creen primero un bolsillo compartido →
            </Link>
          ) : closed ? (
            <ul className="card overflow-hidden">
              {data.sharedPockets.map((p) => (
                <li key={p.id} className="list-row">
                  <span className="flex-1">🐷 {p.name}</span>
                  <span className="tabular font-semibold">{formatCOP(p.moved)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <PocketTransferForm
              key={s.savedTotal}
              month={month}
              pockets={data.sharedPockets}
              available={s.savedTotal}
              members={s.members.map((m) => ({ id: m.memberId, name: name(m.memberId), ratio: m.ratio, personalSpent: m.personalSpent }))}
            />
          )}
        </Step>

        <Step n={4} title="Lo que sobra va al ahorro personal de cada uno" done={closed}>
          <p className="muted -mt-1 text-xs">
            Después de los bolsillos compartidos, lo que sobra se reparte con el % del ingreso disponible. A cada uno se le restan
            sus gastos personales y el resto va a su bolsillo “Ahorro &lt;nombre&gt;” al cerrar el mes.
          </p>
          <div className="card overflow-x-auto p-4">
            <table className="tabular w-full text-sm">
              <thead className="muted text-left text-xs">
                <tr>
                  <th className="pb-2 font-normal" />
                  {s.members.map((m) => (
                    <th key={m.memberId} className="pb-2 text-right font-normal">
                      {name(m.memberId)} <span className="block">{formatPct(m.ratio)}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-[var(--line)]">
                  <td className="py-2">Ingreso disponible</td>
                  {s.members.map((m) => <td key={m.memberId} className="text-right">{formatCOP(m.available)}</td>)}
                </tr>
                <tr>
                  <td className="py-2">− Gasto compartido</td>
                  {s.members.map((m) => <td key={m.memberId} className="text-right">{formatCOP(m.sharedSpent)}</td>)}
                </tr>
                <tr>
                  <td className="py-2">− A los bolsillos</td>
                  {s.members.map((m) => <td key={m.memberId} className="text-right">{formatCOP(m.toPockets)}</td>)}
                </tr>
                <tr className="border-t border-[var(--line)] font-bold">
                  <td className="py-2">= Su parte de lo que sobra</td>
                  {s.members.map((m) => (
                    <td key={m.memberId} className={`text-right ${m.finalIncome < 0 ? "text-red-600" : "text-[var(--color-brand)]"}`}>
                      {formatCOP(m.finalIncome)}
                    </td>
                  ))}
                </tr>
                <tr>
                  <td className="py-2">− Sus gastos personales</td>
                  {s.members.map((m) => <td key={m.memberId} className="text-right">{formatCOP(m.personalSpent)}</td>)}
                </tr>
                <tr className="border-t border-[var(--line)] font-bold">
                  <td className="py-2">🐷 A su ahorro personal</td>
                  {s.members.map((m) => (
                    <td key={m.memberId} className={`text-right ${m.free < 0 ? "text-red-600" : "text-emerald-700"}`}>
                      {formatCOP(Math.max(0, m.free))}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
            <p className="muted mt-3 text-xs">
              {s.members.some((m) => m.free < 0) && (
                <span className="mb-1 block text-red-600">
                  {s.members.filter((m) => m.free < 0).map((m) => `${name(m.memberId)} gastó ${formatCOP(-m.free)} más de lo que le tocaba`).join(" · ")}
                  : no le va nada al ahorro este mes.
                </span>
              )}
              Entre los dos: ingreso {formatCOP(s.income)} − gasto compartido {formatCOP(s.sharedSpent)} − bolsillos{" "}
              {formatCOP(s.toPockets)} = <b>{formatCOP(s.savedTotal)}</b>
            </p>
          </div>

          {!closed && (
            <>
              <CloseAction kind="close" month={month} disabled={data.pendingCount > 0} />
              {data.pendingCount > 0 && <p className="muted text-center text-xs">Para cerrar, primero clasifiquen los pendientes (paso 2).</p>}
            </>
          )}
          {members.length < 2 && <p className="muted text-xs">Falta que la pareja se una al hogar para repartir.</p>}
        </Step>
      </div>
    </>
  );
}
