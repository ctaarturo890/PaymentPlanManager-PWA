import { useState } from 'react';
import { accountFree, cashView, live, remindersFor, scheduledIncomeLabel, scheduledIncomeRows, sumCents } from '@paymentplan/domain';
import type { FinanceView, HomeAction, Portfolio } from '@paymentplan/domain';
import type { DebtPaymentModal } from './debt-payments.tsx';
import { Dialog, Icon, money, shortDate } from './ui.tsx';

type RecordChoice = 'card' | 'account' | 'payment' | 'text' | 'import';

export function RegisterDialog({ p, choose, close }: { p: Portfolio; choose: (kind: RecordChoice) => void; close: () => void }) {
  const hasCard = live(p.cards).some(row => !row.value.archived), hasAccount = live(p.cashAccounts).some(row => !row.value.archived);
  const canPay = live(p.cashAccounts).some(row => accountFree(p, row.id)) && (hasCard || live(p.loans).some(row => !row.value.archived));
  const options = [
    ['payment', 'card', 'Pago de tarjeta o préstamo', 'Usa el importe sugerido y elige una cuenta de origen.', canPay],
    ['card', 'activity', 'Movimiento de tarjeta', 'Registra una compra, comisión, interés o abono.', hasCard],
    ['account', 'wallet', 'Movimiento de cuenta', 'Registra un gasto, ingreso o transferencia.', hasAccount],
    ['text', 'plus', 'Texto o voz', 'Describe el movimiento y revisa la propuesta.', true],
    ['import', 'archive', 'Importar CSV / Excel', 'Revisa los movimientos antes de agregarlos.', hasCard],
  ] as const;
  return <Dialog title="¿Qué quieres registrar?" close={close}><div className="register-options">
    {options.map(([id, icon, title, detail, enabled]) => <button className="register-option" key={id} disabled={!enabled} onClick={() => choose(id)}>
      <Icon name={icon} /><span><strong>{title}</strong><small>{detail}</small></span><span aria-hidden="true">›</span>
    </button>)}
  </div>{(!hasCard || !hasAccount) && <div className="inline-actions">
    {!hasCard && <a className="text-button" href="#/tarjetas" onClick={close}>Agregar tarjeta</a>}
    {!hasAccount && <a className="text-button" href="#/cuentas" onClick={close}>Agregar cuenta</a>}
  </div>}</Dialog>;
}

export function SetupLinks({ p }: { p: Portfolio }) {
  const income = live(p.incomes)[0]?.value;
  const links = [
    !live(p.cashAccounts).length ? ['#/cuentas', 'Registra tu saldo de partida'] : null,
    !live(p.cards).length && !live(p.loans).length ? ['#/tarjetas', 'Agrega una tarjeta'] : null,
    !live(p.cards).length && !live(p.loans).length ? ['#/prestamos', 'Registra un préstamo'] : null,
    !income?.income15Cents && !income?.incomeEndCents ? ['#/ingresos', 'Configura lo que recibes por quincena'] : null,
  ].filter(item => item !== null);
  if (!links.length) return null;
  return <section className="panel workspace-setup"><h2>Prepara tu cartera</h2><div className="inline-actions">
    {links.map(([href, text]) => <a className="secondary" key={href} href={href}>{text}</a>)}
  </div></section>;
}

export function PlanningOverview({ p, today, includeGoals }: { p: Portfolio; today: string; includeGoals: boolean }) {
  const income = scheduledIncomeRows(p, today).filter(row => row.status !== 'received' && row.status !== 'cancelled');
  const goals = includeGoals ? cashView(p, today).goals.filter(goal => !goal.value.archived && goal.paydays.length && goal.remainingCents > 0) : [];
  const nextSavingsDate = goals.flatMap(goal => goal.paydays).sort()[0];
  if (!income.length && !goals.length) return null;
  return <section className="panel">
    <div className="section-heading"><h2>También en tu plan</h2></div>
    {income.length > 0 && <div className="settings-row"><span><strong>Ingresos por recibir ({income.length})</strong>
      {income.slice(0, 3).map(row => <small key={row.id}>{scheduledIncomeLabel[row.value.kind]} · {money(row.amountCents)} · {shortDate(row.date)}{row.date < today ? ' · pendiente de recepción' : ''}</small>)}</span>
      <a className="secondary" href="#/ingresos?panel=programados">Ver ingresos programados</a></div>}
    {nextSavingsDate && <div className="settings-row"><span><strong>Ahorro sugerido · {shortDate(nextSavingsDate)}</strong>
      <small>{money(sumCents(goals.filter(goal => goal.paydays.includes(nextSavingsDate)).map(goal => goal.perPaydayCents)))} en la próxima quincena con metas</small></span>
      <a className="secondary" href="#/metas">Ver proyección de metas</a></div>}
  </section>;
}

const compact = (id: string) => id.replaceAll('-', '');

export function HomeReminders({ p, view, actions, busy, openPayment, dismiss }: {
  p: Portfolio; view: FinanceView; actions: readonly HomeAction[]; busy: boolean;
  openPayment: (modal: DebtPaymentModal) => void; dismiss: (key: string, defer: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const duplicates = new Set(actions.map(action => action.kind === 'cut' ? 'corte:' + compact(action.cardId) + ':' + compact(action.cutDate)
    : action.kind === 'loanInstallment' ? 'prestamo:' + compact(action.loanId) + ':' + compact(action.dueDate) : ''));
  const reminders = remindersFor(p, view).filter(reminder => !duplicates.has(reminder.key));
  const cash = live(p.cashAccounts).some(row => accountFree(p, row.id));
  const payments = new Map<string, DebtPaymentModal>();
  if (cash) {
    for (const card of view.cards) {
      for (const cut of card.cuts.filter(item => item.current)) {
        payments.set('pago:' + compact(cut.id), { type: 'debtPayment', kind: 'card', targetId: card.id });
      }
    }
    for (const row of live(p.movements).filter(row => row.value.kind === 'payment' && row.value.scheduled)) {
      payments.set('programado:' + compact(row.id), { type: 'debtPayment', kind: 'card', targetId: row.value.cardId, scheduledPaymentId: row.id });
    }
    const loansSeen = new Set<string>();
    for (const row of view.obligations) {
      if (loansSeen.has(row.loanId)) continue;
      loansSeen.add(row.loanId);
      payments.set('prestamo:' + compact(row.loanId) + ':' + compact(row.dueDate), { type: 'debtPayment', kind: 'loan', targetId: row.loanId, dueDate: row.dueDate });
    }
    for (const row of live(p.loanPayments).filter(row => row.value.scheduled)) {
      payments.set('abono:' + compact(row.id), { type: 'debtPayment', kind: 'loan', targetId: row.value.loanId, scheduledPaymentId: row.id });
    }
  }
  const scheduled = scheduledIncomeRows(p, view.today).filter(row => row.date <= view.today && row.status !== 'received' && row.status !== 'cancelled').length;
  const eligibleMovements = new Set(live(p.movements).filter(row => row.value.scheduled).map(row => row.id));
  const recurring = live(p.occurrences).filter(row => row.value.date <= view.today && eligibleMovements.has(row.value.movementId)).length;
  if (!reminders.length && !scheduled && !recurring) return null;
  return <div className="home-followup">
    {recurring > 0 && <div className="settings-row"><span>{recurring} {recurring === 1 ? 'cargo recurrente por confirmar' : 'cargos recurrentes por confirmar'}</span>
      <a href="#/recurrencias" className="secondary">Ver propuestas</a></div>}
    {scheduled > 0 && <div className="settings-row"><span>{scheduled} {scheduled === 1 ? 'ingreso por confirmar' : 'ingresos por confirmar'}</span>
      <a href="#/ingresos?panel=programados" className="secondary">Registrar recepción</a></div>}
    {reminders.length > 0 && <>
      <h3>Avisos ({reminders.length})</h3>
      <ul>{(expanded ? reminders : reminders.slice(0, 3)).map(reminder => {
        const payment = payments.get(reminder.key);
        return <li key={reminder.key}><span><strong>{reminder.title}</strong>
          <small>{shortDate(reminder.date)} · {money(reminder.amountCents)}{reminder.overdue ? ' · vencido' : ''}</small></span>
          <div className="inline-actions">
            {payment && <button className="secondary" disabled={busy} onClick={() => openPayment(payment)}>Registrar pago</button>}
            <button className="text-button" disabled={busy} onClick={() => dismiss(reminder.key, false)}>Atendido</button>
            <button className="text-button" disabled={busy} onClick={() => dismiss(reminder.key, true)}>Mañana</button>
          </div>
        </li>;
      })}</ul>
      {reminders.length > 3 && <button type="button" className="text-button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
        {expanded ? 'Mostrar menos avisos' : 'Ver todos los avisos'}
      </button>}
    </>}
  </div>;
}
