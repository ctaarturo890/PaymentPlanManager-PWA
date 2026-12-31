import { useMemo, useState } from 'react';
import type { VaultSession } from '@paymentplan/application';
import { accountFree, bankLoanSchedule, cashView, financeView, latestBalance, live } from '@paymentplan/domain';
import type { Change, FinanceView, Portfolio } from '@paymentplan/domain';
import { Check, Field, FormDialog, amount, money, parseMoney, shortDate, str } from './ui.tsx';

export type DebtPaymentModal = {
  type: 'debtPayment';
  kind?: 'card' | 'loan';
  targetId?: string;
  accountId?: string;
  dueDate?: string;
  scheduledPaymentId?: string;
};

type Target = {
  id: string;
  kind: 'card' | 'loan';
  name: string;
  earliest: string;
  accountId: string | null;
  amountCents: number | null;
  dueDate: string | null;
  source: string;
  statementId?: string;
  cutDate?: string;
  installmentDate?: string;
};

function paymentTargets(p: Portfolio, view: FinanceView): Target[] {
  const cards = view.cards.map((card): Target => {
    const value = p.cards.find(row => row.id === card.id)!.value;
    // Cuts can overlap. The current cut already includes any balance carried forward.
    const current = card.cuts.find(row => row.current && row.pendingCents > 0);
    const cut = current ?? card.projections.find(row => row.pendingCents > 0);
    return { id: card.id, kind: 'card', name: card.name, earliest: latestBalance(p, card.id).value.date,
      accountId: value.payAccountId ?? null, amountCents: cut?.pendingCents ?? null, dueDate: cut?.dueDate ?? null,
      source: !cut ? 'Sin importe pendiente en el corte vigente' : !current || cut.projection ? 'Proyección del próximo corte' :
        cut.estimated ? 'Corte estimado' : 'Corte confirmado por el banco',
      ...(current ? { statementId: current.id, cutDate: current.cutDate } : {}) };
  });
  const loans = view.loans.flatMap((loan): Target[] => {
    const value = p.loans.find(row => row.id === loan.id)!.value;
    if (value.archived || loan.balanceCents <= 0) return [];
    const next = view.obligations.find(row => row.loanId === loan.id);
    return [{ id: loan.id, kind: 'loan', name: loan.person, earliest: value.balanceDate, accountId: value.chargeAccountId ?? null,
      amountCents: next?.amountCents ?? (loan.loanType === 'personal' ? loan.balanceCents : null), dueDate: next?.dueDate ?? value.dueDate,
      source: next?.scheduled ? 'Abono programado' : loan.loanType === 'bank' ? 'Cuota bancaria estimada' : 'Saldo pendiente del préstamo',
      ...(loan.loanType === 'bank' && next && !next.scheduled ? { installmentDate: next.dueDate } : {}) }];
  });
  return [...cards, ...loans].sort((a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.name.localeCompare(b.name));
}

export function UpcomingDebtPayments({ p, view, open, disabled }: {
  p: Portfolio; view: FinanceView; open: (modal: DebtPaymentModal) => void; disabled: boolean;
}) {
  const pending = paymentTargets(p, view).filter(target => target.amountCents !== null);
  if (!pending.length) return null;
  return <section className="panel debt-payment-panel">
    <div className="section-heading"><h2>Pagos pendientes</h2><button className="secondary" disabled={disabled} onClick={() => open({ type: 'debtPayment', kind: pending[0]!.kind })}>Ver opciones de pago</button></div>
    <ul className="debt-payment-list">{pending.slice(0, 5).map(target =>
      <li key={target.id}><div><strong>{target.name}</strong><small>{target.source}{target.dueDate ? ' · Vence ' + shortDate(target.dueDate) : ''}</small></div>
        <strong>{money(target.amountCents!)}</strong>
        <button className="secondary" aria-label={'Registrar pago de ' + target.name} disabled={disabled} onClick={() => open({ type: 'debtPayment', kind: target.kind, targetId: target.id })}>Registrar pago</button>
      </li>)}</ul>
  </section>;
}

export function DebtPaymentForm({ modal, session, today, close, save }: {
  modal: DebtPaymentModal; session: VaultSession; today: string; close: () => void; save: (changes: Change[]) => Promise<void>;
}) {
  const p = session.portfolio;
  const view = useMemo(() => financeView(p, today), [p, today]);
  const accounts = useMemo(() => cashView(p, today).accounts.filter(row => accountFree(p, row.id)), [p, today]);
  const [kind, setKind] = useState(modal.kind ?? 'card');
  const [targetId, setTargetId] = useState(modal.targetId ?? '');
  const [accountOverride, setAccountOverride] = useState<string | null>(modal.accountId ?? null);
  const [plannedOverride, setPlannedOverride] = useState<string | null>(modal.scheduledPaymentId ?? null);
  const [amountOverride, setAmountOverride] = useState<string | null>(null);
  const [dateOverride, setDateOverride] = useState<string | null>(null);
  const [duplicateOk, setDuplicateOk] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const suggestions = useMemo(() => paymentTargets(p, view), [p, view]);
  const targets = suggestions.filter(row => row.kind === kind);
  const target = targets.find(row => row.id === targetId);
  const preferredAccount = [target?.accountId, live(p.incomes)[0]?.value.payrollAccountId].find(id => accounts.some(row => row.id === id));
  const accountId = accountOverride ?? preferredAccount ?? (accounts.length === 1 ? accounts[0]!.id : '');
  const account = accounts.find(row => row.id === accountId);
  const planned = kind === 'card' ? live(p.movements).filter(row => row.value.cardId === targetId && row.value.kind === 'payment' && row.value.scheduled)
    : live(p.loanPayments).filter(row => row.value.loanId === targetId && row.value.scheduled);
  const duePlans = planned.filter(row => row.value.date <= today);
  const plannedId = plannedOverride ?? (duePlans.length === 1 ? duePlans[0]!.id : '');
  const selectedPlan = planned.find(row => row.id === plannedId);
  const specificLoan = kind === 'loan' && targetId === modal.targetId && modal.dueDate
    ? view.obligations.find(row => row.loanId === targetId && row.dueDate === modal.dueDate && !row.scheduled) : undefined;
  const installmentDate = specificLoan?.dueDate ?? target?.installmentDate;
  const loan = kind === 'loan' ? p.loans.find(row => row.id === targetId) : undefined;
  const canSettle = loan && installmentDate && (!selectedPlan || selectedPlan.value.date === installmentDate) &&
    bankLoanSchedule(loan.value).some(row => row.dueDate === installmentDate);
  const suggested = selectedPlan?.value.amountCents ?? specificLoan?.amountCents ?? target?.amountCents ?? null;
  const amountText = amountOverride ?? (suggested === null ? '' : amount(suggested));
  const paymentDate = dateOverride ?? today;
  const earliest = [account?.value.openingDate, target?.earliest].filter(Boolean).sort().at(-1);
  const available = account?.freeCents ?? null;
  let paymentCents = 0;
  try { paymentCents = parseMoney(amountText); } catch { /* Show the preview once the amount is valid. */ }
  const alreadyRecorded = paymentCents > 0 && (kind === 'card'
    ? live(p.movements).some(row => row.value.cardId === targetId && row.value.kind === 'payment' && !row.value.scheduled && row.value.date === paymentDate && row.value.amountCents === paymentCents)
    : live(p.loanPayments).some(row => row.value.loanId === targetId && !row.value.scheduled && row.value.date === paymentDate && row.value.amountCents === paymentCents));

  function selectTarget(id: string) {
    setTargetId(id); setPlannedOverride(null); setAmountOverride(null); setDuplicateOk(false); setError('');
  }

  async function submit(data: FormData) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (!account || !target) throw Error('Selecciona la cuenta de origen y la deuda que pagaste.');
      if (alreadyRecorded && !duplicateOk) throw Error('Revisa el pago similar antes de guardar.');
      const date = str(data, 'date'), cents = parseMoney(data.get('amount'));
      const description = str(data, 'description') || (kind === 'card' ? 'Pago a ' : 'Pago de préstamo · ') + target.name;
      const cmd = session.commands(today);
      const changes = kind === 'card'
        ? cmd.payCardFromAccount(account.id, target.id, date, cents, description, {
          ...(target.statementId && target.cutDate && target.cutDate <= date ? { statementId: target.statementId } : {}),
          ...(selectedPlan ? { scheduledPaymentId: selectedPlan.id } : {}) })
        : cmd.payLoanFromAccount(account.id, target.id, date, cents, description, {
          ...(canSettle && installmentDate && data.has('settled') ? { settledInstallmentDate: installmentDate } : {}),
          ...(selectedPlan ? { scheduledPaymentId: selectedPlan.id } : {}) });
      await save(changes);
      close();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'No se pudo guardar el pago.');
    } finally { setBusy(false); }
  }

  return <FormDialog title="Registrar pago desde cuenta" close={close} busy={busy} error={error} submit={data => void submit(data)}
    submitLabel="Registrar pago" submitDisabled={!target || !account || paymentCents <= 0 || (alreadyRecorded && !duplicateOk)}>
    <label className="field"><span>Tipo de deuda</span><select name="debtKind" value={kind} onChange={event => {
      setKind(event.target.value === 'loan' ? 'loan' : 'card'); selectTarget('');
    }}><option value="card">Tarjeta de crédito</option><option value="loan">Préstamo</option></select></label>
    <label className="field"><span>{kind === 'card' ? 'Tarjeta' : 'Préstamo'}</span><select name="debtId" value={targetId} onChange={event => selectTarget(event.target.value)} required>
      <option value="">Selecciona {kind === 'card' ? 'una tarjeta' : 'un préstamo'}</option>
      {targets.map(row => <option key={row.id} value={row.id}>{row.name}{row.amountCents === null ? '' : ' · ' + money(row.amountCents)}</option>)}
    </select></label>
    {target && <div className="form-note debt-payment-suggestion"><div><strong>{selectedPlan ? 'Pago programado' : target.source}</strong>
      {(specificLoan?.dueDate ?? target.dueDate) && <small>Vence {shortDate((specificLoan?.dueDate ?? target.dueDate)!)}</small>}</div>
      {suggested !== null && <strong>{money(suggested)}</strong>}</div>}
    {planned.length > 0 && <label className="field"><span>Pago programado</span><select value={plannedId} onChange={event => {
      setPlannedOverride(event.target.value); setAmountOverride(null); setDuplicateOk(false);
    }}><option value="">Registrar un pago distinto</option>{planned.map(row => <option key={row.id} value={row.id}>
      Confirmar el del {shortDate(row.value.date)} · {money(row.value.amountCents)}
    </option>)}</select><small>Si ya lo programaste, selecciónalo para actualizar ese registro.</small></label>}
    <label className="field"><span>Cuenta de origen</span><select name="accountId" value={accountId} required onChange={event => setAccountOverride(event.target.value)}>
      <option value="">Selecciona una cuenta</option>{accounts.map(row => <option key={row.id} value={row.id}>
        {row.value.name} · {money(row.freeCents)} libres
      </option>)}
    </select>{!accounts.length && <small>Agrega una cuenta de libre disposición en Cuentas para vincular un pago.</small>}</label>
    <label className="field"><span>Fecha real del pago</span><input type="date" name="date" value={paymentDate} min={earliest} max={today} required
      onChange={event => { setDateOverride(event.target.value); setDuplicateOk(false); }} /></label>
    <label className="field"><span>Importe pagado <small>MXN</small></span><input name="amount" inputMode="decimal" maxLength={18} required
      value={amountText} onChange={event => { setAmountOverride(event.target.value); setDuplicateOk(false); }} />
      {available !== null && paymentCents > 0 && <small className={paymentCents > available ? 'negative' : undefined}>
        {paymentCents > available ? 'El importe supera el saldo libre de hoy.' : 'Saldo libre restante hoy: ' + money(available - paymentCents)}
      </small>}</label>
    {canSettle && installmentDate && <Check key={installmentDate} name="settled" label={'El banco confirmó que quedó liquidada la cuota del ' + shortDate(installmentDate)} />}
    <Field label="Nota (opcional)" name="description" required={false} />
    {alreadyRecorded && <label className="check"><input type="checkbox" checked={duplicateOk} onChange={event => setDuplicateOk(event.target.checked)} />
      <span>Ya hay un pago del mismo importe y fecha. Confirmo que este es otro pago.</span></label>}
    <p className="form-note">Registra un pago que ya hiciste. Se actualizarán la cuenta y la deuda en la misma operación.</p>
  </FormDialog>;
}
