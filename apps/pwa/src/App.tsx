import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { VaultSession, assertBackup, decodeBatches, synchronizeDrive, importLegacy, adoptVaultAccess } from '@paymentplan/application';
import type { DownloadProgress, EncryptedBackup, ImportPreview } from '@paymentplan/application';
import { createVault, unlockVault, recoverVault, assertVaultHeader, changeVaultPassword } from '@paymentplan/crypto';
import type { VaultHeader, VaultCipher } from '@paymentplan/crypto';
import { IndexedVaultStore, LocalRevisionError } from '@paymentplan/storage';
import type { VaultMetadata } from '@paymentplan/storage';
import { DriveTransport, mergeRevisions, GoogleAuthorizationError } from '@paymentplan/sync';
import type { Change } from '@paymentplan/domain';
import { live, addDays, addMonths } from '@paymentplan/domain';
import { isNative } from './native.ts';
import { GoogleAccess } from './google.ts';
import { FinancialForm } from './financial-forms.tsx';
import type { FinancialModal } from './financial-forms.tsx';
import { Dashboard, CardsView, MovementsView, CalendarView, BudgetView, LoansView, PeriodsView } from './financial-views.tsx';
import { Dialog, Field, MoneyField, SelectField, Icon, Check, download, money, parseMoney, str, todayInMexico } from './ui.tsx';
import oauth from '../../../config/google-oauth.json';
import { applyUpdate } from './offline.ts';
import { BankImport } from './bank-import.tsx';
import { BrowserReminders } from './browser-reminders.tsx';
import { EducationView, InsightsView, PayoffView } from './growth-views.tsx';
import { AccountEntryForm, PlanningView } from './planning-views.tsx';
import { PageLinks, PrimaryLinks, accountsHistory, quickSections, readRoute, sections } from './navigation.tsx';
import { PlanningOverview, RegisterDialog, SetupLinks } from './workspace-tools.tsx';
import { ConflictReview } from './conflicts.tsx';
import { TandasPanel } from './tandas-panel.tsx';
import { ScheduledIncomesPanel } from './scheduled-incomes-panel.tsx';
import { VocaliaView } from './vocalia-view.tsx';
import { QuickCapture } from './quick-capture-view.tsx';
import { CaptureInbox, LockedCapture } from './capture-inbox-view.tsx';

const google = new GoogleAccess(oauth.web.clientId);
const message = (error: unknown): string => error instanceof Error ? error.message : 'No se pudo completar la operación.';

export function App() {
  useEffect(() => { if (isNative) document.body.classList.add('native'); }, []);
  const [store] = useState(() => new IndexedVaultStore());
  const [vaults, setVaults] = useState<VaultMetadata[]>([]), [loaded, setLoaded] = useState(false);
  const [interruptedRecovery, setInterruptedRecovery] = useState(false);
  const [recoveryProgress, setRecoveryProgress] = useState<DownloadProgress | 'listing' | null>(null);
  const [session, setSession] = useState<VaultSession | null>(null), sessionRef = useRef<VaultSession | null>(null);
  const [revision, setRevision] = useState(0), [route, setRoute] = useState(readRoute);
  const { section, params } = route;
  const accountActivity = section === 'movimientos' && params.get('origen') === 'cuentas';
  const panel = params.get('panel');
  const incomePanel = panel === 'programados' || panel === 'tandas' ? panel : 'nomina';
  const settingsPanel = panel === 'avisos' || panel === 'migracion' ? panel : 'datos';
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { const saved = localStorage.getItem('paymentplan-sidebar'); if (saved) return saved === 'collapsed'; } catch { /* Use the responsive default when storage is unavailable. */ }
    return window.matchMedia('(max-width: 980px)').matches;
  });
  function toggleSidebar() {
    const collapsed = !sidebarCollapsed; setSidebarCollapsed(collapsed);
    try { localStorage.setItem('paymentplan-sidebar', collapsed ? 'collapsed' : 'expanded'); } catch { /* Navigation remains usable without persisting the preference. */ }
  }
  const contentScroll = useRef<HTMLElement>(null);
  const captureStatusSlot = useRef<HTMLSpanElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  function toggleMore() {
    if (moreOpen) { setMoreOpen(false); return; }
    setMoreOpen(true);
    requestAnimationFrame(() => {
      const navigation = document.getElementById('primary-navigation');
      (navigation?.querySelector<HTMLElement>('a[aria-current="page"]') ?? navigation?.querySelector<HTMLElement>('a'))?.focus({ preventScroll: true });
    });
  }
  useEffect(() => { contentScroll.current?.scrollTo({ top: 0, left: 0 }); setMoreOpen(false); }, [route.key]);
  useEffect(() => {
    if (!moreOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMoreOpen(false); document.getElementById('more-navigation')?.focus(); }
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [moreOpen]);
  const [today, setToday] = useState(todayInMexico), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false), busyRef = useRef(false), [modal, setModal] = useState<FinancialModal | null>(null);
  const [googleReady, setGoogleReady] = useState(google.ready), [authorized, setAuthorized] = useState(false);
  const [remoteHeaders, setRemoteHeaders] = useState<VaultHeader[]>([]), [backup, setBackup] = useState<EncryptedBackup | null>(null);
  const [creation, setCreation] = useState<Awaited<ReturnType<typeof createVault>> | null>(null);
  const [migration, setMigration] = useState<ImportPreview | null>(null);
  const [bankOpen, setBankOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [registerOpen, setRegisterOpen] = useState(false), [accountEntryOpen, setAccountEntryOpen] = useState(false);
  const [lockedCapture, setLockedCapture] = useState(false);
  const [updateAvailable, setUpdateAvailable] = useState(false), [offlineUnavailable, setOfflineUnavailable] = useState(false);
  useEffect(() => { const update = () => setUpdateAvailable(true), offline = () => setOfflineUnavailable(true);
    window.addEventListener('paymentplan-update', update); window.addEventListener('paymentplan-offline-unavailable', offline);
    return () => { window.removeEventListener('paymentplan-update', update); window.removeEventListener('paymentplan-offline-unavailable', offline); }; }, []);
  const [newMode, setNewMode] = useState(false), [recoverMode, setRecoverMode] = useState(false);
  const [selectedVault, setSelectedVault] = useState(''), [lastSync, setLastSync] = useState('');
  const channel = useRef<BroadcastChannel | null>(null), lastActivity = useRef(Date.now());
  const refreshVaults = useCallback(async () => {
    const entries = await store.list(), completeVaults = entries.filter(entry => !entry.restoring);
    setVaults(completeVaults);
    setInterruptedRecovery(entries.some(entry => entry.restoring));
    setSelectedVault(value => value || completeVaults[0]?.vaultId || '');
    setLoaded(true);
  }, [store]);
  useEffect(() => { void refreshVaults().catch(e => { setError(message(e)); setLoaded(true); }); }, [refreshVaults]);
  useEffect(() => { const update = () => setRoute(readRoute()); window.addEventListener('hashchange', update); return () => window.removeEventListener('hashchange', update); }, []);
  const lock = useCallback(() => { sessionRef.current?.lock(); sessionRef.current = null; setSession(null); google.forget(); setAuthorized(false); setModal(null); setQuickOpen(false); setRegisterOpen(false); setAccountEntryOpen(false); setLockedCapture(false); setBankOpen(false); setBackup(null); setMigration(null); setRemoteHeaders([]); setError(''); setNotice('Cartera bloqueada.'); }, []);
  useEffect(() => {
    const nativeError = (event: Event) => setError((event as CustomEvent<string>).detail);
    const resume = () => { if (sessionRef.current && Date.now() - lastActivity.current > 15 * 60_000) lock(); };
    window.addEventListener('paymentplan-native-error', nativeError); window.addEventListener('paymentplan-native-resume', resume);
    return () => { window.removeEventListener('paymentplan-native-error', nativeError); window.removeEventListener('paymentplan-native-resume', resume); };
  }, [lock]);
  useEffect(() => {
    const touch = () => { lastActivity.current = Date.now(); };
    for (const event of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(event, touch, { passive: true });
    const timer = setInterval(() => { setToday(todayInMexico()); if (sessionRef.current && Date.now() - lastActivity.current > 15 * 60_000) lock(); }, 30_000);
    const hide = () => { if (document.visibilityState === 'visible' && Date.now() - lastActivity.current > 15 * 60_000) lock(); };
    document.addEventListener('visibilitychange', hide);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', hide); for (const event of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(event, touch); };
  }, [lock]);
  useEffect(() => {
    if (!('BroadcastChannel' in window)) return;
    const c = new BroadcastChannel('paymentplan-vault-updates'); channel.current = c;
    c.onmessage = event => { const current = sessionRef.current; if (current && event.data?.vaultId === current.header.vaultId) void current.refresh().then(() => setRevision(v => v + 1)).catch(e => setError(message(e))); };
    return () => { c.close(); channel.current = null; };
  }, []);
  async function run(task: () => Promise<void>) {
    if (busyRef.current) return; busyRef.current = true; setBusy(true); setError('');
    try { await task(); } catch (e) { if (e instanceof GoogleAuthorizationError) { google.forget(); setAuthorized(false); } if (e instanceof LocalRevisionError && sessionRef.current) { await sessionRef.current.refresh(); setRevision(v => v + 1); } setError(message(e)); }
    finally { busyRef.current = false; setBusy(false); }
  }
  async function enter(header: VaultHeader, cipher: VaultCipher) {
    const current = new VaultSession(store, header, cipher);
    try { await current.refresh(); } catch (e) { current.lock(); throw e; }
    sessionRef.current?.lock(); sessionRef.current = current; lastActivity.current = Date.now(); setSession(current); setRevision(v => v + 1);
    setCreation(null); setBackup(null); setRemoteHeaders([]); setSelectedVault(header.vaultId); setNewMode(false); setRecoverMode(false); setNotice(''); await refreshVaults();
  }
  async function save(changes: Change[], inboxId?: string) {
    if (!session || busyRef.current) throw Error('Espera a que termine la operación en curso.');
    busyRef.current = true; setBusy(true);
    try { await session.commit(changes, today, false, inboxId); setRevision(v => v + 1); channel.current?.postMessage({ vaultId: session.header.vaultId }); setNotice('Cambios guardados y cifrados en este dispositivo.'); }
    catch (e) { if (e instanceof LocalRevisionError) { await session.refresh(); setRevision(v => v + 1); } throw e; }
    finally { busyRef.current = false; setBusy(false); }
  }
  const act = (prepare: () => Change[] | Promise<Change[]>) => { void run(async () => {
    if (!session) return; const changes = await prepare(); await session.commit(changes, today); setRevision(v => v + 1); channel.current?.postMessage({ vaultId: session.header.vaultId }); setNotice('Cambios guardados.');
  }); };
  async function sync() { const current = sessionRef.current; if (!current) return; const result = await synchronizeDrive(current, new DriveTransport(google.getToken));
    setRevision(v => v + 1); setLastSync(new Date().toLocaleTimeString('es-MX')); setNotice(`Sincronización terminada: ${result.downloaded} recibidos, ${result.uploaded} enviados.`); channel.current?.postMessage({ vaultId: current.header.vaultId }); }
  useEffect(() => {
    if (!session || !authorized) return;
    const automatic = () => { if (!busyRef.current && navigator.onLine && google.getToken()) void run(sync); };
    const timer = setInterval(automatic, 60_000), debounce = setTimeout(automatic, 2500);
    window.addEventListener('online', automatic); return () => { clearInterval(timer); clearTimeout(debounce); window.removeEventListener('online', automatic); };
    // Re-arm when financial state changes, without prompting for authorization.
  }, [session, authorized, session?.pendingCount]);
  function authorize() { const promise = google.authorize(); void run(async () => { await promise; setAuthorized(true);
    if (sessionRef.current) await sync(); else {
      const transport = new DriveTransport(google.getToken), headers: VaultHeader[] = [];
      for (const info of await transport.vaults()) { const value = await transport.header(info.remoteId); assertVaultHeader(value); if (value.vaultId !== info.vaultId || value.keyId !== info.keyId || value.passwordWrap.blockId !== info.wrapId) throw Error('Encabezado de Drive inconsistente.'); headers.push(value); }
      setRemoteHeaders(headers.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))); setNotice(headers.length ? 'Elige la cartera que quieres recuperar de Drive.' : 'No hay una cartera guardada en esta cuenta.');
    } }); }
  async function readBackup(file?: File) {
    if (!file) return; if (file.size > 100_000_000) throw Error('El respaldo excede 100 MB.');
    const value: unknown = JSON.parse(await file.text()); assertBackup(value); setBackup(value); setNotice('Respaldo seleccionado. Verifica la contraseña para importarlo.');
  }
  async function importBackup(password: string, recoveryKey?: string) {
    if (!backup) return; const { blocks } = backup;
    const recovered = recoveryKey ? await recoverVault(backup.header, recoveryKey, password) : null;
    const header = recovered?.header ?? backup.header, cipher = recovered?.cipher ?? await unlockVault(header, password);
    try {
      mergeRevisions(await decodeBatches(header, cipher, blocks));
      const existing = (await store.list()).find(v => v.vaultId === header.vaultId);
      if (existing) { assertVaultHeader(existing.header); if (existing.header.keyId !== header.keyId) throw Error('Esta cartera usa otra clave.'); }
      if (!existing || recovered) await store.initialize(header, Boolean(existing));
      const chosenHeader = recovered || !existing ? header : existing.header as VaultHeader;
      const target = new VaultSession(store, chosenHeader, cipher); await target.refresh(); await target.receive(blocks);
      // A restored local backup must also be queued, so it can seed an empty Drive.
      const stored = await store.load(header.vaultId); await store.commit(header.vaultId, stored.metadata.version, stored.metadata.sequence, blocks, true);
      if (stored.metadata.restoring) await store.initialize(chosenHeader, true, false);
      await enter(chosenHeader, cipher); setNotice('Respaldo importado. Los registros repetidos no se duplicaron.');
    } catch (e) { cipher.lock(); throw e; }
  }
  const sectionData = sections.find(s => s[0] === section)!;
  const portfolio = session?.portfolio;
  const problems = useMemo(() => session?.issues(today) ?? [], [session, portfolio, today, revision]);
  const view = useMemo(() => session && !problems.length ? session.view(today) : null, [session, today, problems]);
  const needsDrive = interruptedRecovery && !vaults.length && !remoteHeaders.length && !newMode && !backup;
  const visibleVault = vaults.some(entry => entry.vaultId === selectedVault) || remoteHeaders.some(entry => entry.passwordWrap.blockId === selectedVault)
    ? selectedVault : vaults[0]?.vaultId ?? remoteHeaders[0]?.passwordWrap.blockId ?? '';
  const blocked = Boolean(session?.hasRevisionConflicts || problems.length);
  useEffect(() => {
    if (!session || blocked || busyRef.current || !live(session.portfolio.recurrences).some(r => r.value.enabled)) return;
    const timer = setTimeout(() => { if (busyRef.current || !session.unlocked) return;
      void run(async () => { const changes = await session.commands(today).prepareRecurrences(addMonths(today, 12));
        if (changes.length) { await session.commit(changes, today); setRevision(v => v + 1); channel.current?.postMessage({ vaultId: session.header.vaultId }); }
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [session, revision, today, blocked]);
  const googleButtons = <div className="inline-actions">{!googleReady ? <button className="secondary" disabled={busy} onClick={() => void run(async () => { await google.prepare(); setGoogleReady(true); })}>Preparar Google Drive</button> : <button className="secondary" disabled={busy} onClick={authorize}>{authorized ? 'Renovar autorización' : 'Autorizar Google Drive'}</button>}{authorized && <button className="text-button" disabled={busy} onClick={() => { google.forget(); setAuthorized(false); setRemoteHeaders([]); setNotice('Google desconectado de esta sesión.'); }}>Desconectar</button>}</div>;
  return <div className={`app-layout${sidebarCollapsed ? ' sidebar-collapsed' : ''}${moreOpen ? ' more-open' : ''}`}><a className="skip-link" href="#main" onClick={e => { e.preventDefault(); document.getElementById('main')?.focus(); }}>Ir al contenido</a>
    <aside className="sidebar"><div className="sidebar-head"><a className="brand" href="#/inicio" aria-label="PaymentPlan · Inicio"><span className="brand-symbol">P</span><span>Payment<span className="brand-light">Plan</span></span></a><button type="button" className="icon-button sidebar-toggle" aria-label={sidebarCollapsed ? 'Expandir menú' : 'Reducir menú'} title={sidebarCollapsed ? 'Expandir menú' : 'Reducir menú'} aria-expanded={!sidebarCollapsed} aria-controls="primary-navigation" onClick={toggleSidebar}><Icon name={sidebarCollapsed ? 'panel-expand' : 'panel-collapse'} size={18} /></button></div>
      <PrimaryLinks section={section} onNavigate={() => {
        if (moreOpen) requestAnimationFrame(() => contentScroll.current?.focus());
        setMoreOpen(false);
      }} />
      <div className="sidebar-note"><Icon name="shield" /><p>Tu información cifrada.<br />Tu plan, en cada quincena.</p></div></aside>
    <div className="main-shell"><header className="topbar"><span>Finanzas personales <span className="separator">/</span> <strong>{sectionData[1]}</strong></span>
      {session && <div className="header-actions"><button className="primary" disabled={busy || blocked} onClick={() => { setMoreOpen(false); setRegisterOpen(true); }}><Icon name="plus" size={16} /><span>Registrar movimiento</span></button>
        <button className="icon-button" aria-label="Sincronizar" title={authorized ? 'Sincronizar' : 'Autoriza Google en Preferencias'} disabled={busy || !authorized} onClick={() => void run(sync)}><Icon name="sync" /></button><span ref={captureStatusSlot} className="capture-status-slot" />
        <button className="icon-button" aria-label="Bloquear cartera" title="Bloquear cartera" disabled={busy} onClick={lock}><Icon name="lock" /></button></div>}</header>
      {updateAvailable && <p className="alert shell-update" role="status">Hay una versión nueva disponible. Se bloqueará la cartera para actualizar.<button className="text-button" disabled={busy || Boolean(modal) || quickOpen || registerOpen || accountEntryOpen || lockedCapture || bankOpen || Boolean(migration) || Boolean(backup)} onClick={() => { lock(); applyUpdate(); }}>Actualizar aplicación</button></p>}
      <main id="main" tabIndex={-1} ref={contentScroll}><div className="page-heading"><div><h1>{session ? sectionData[3] : 'Tu cartera'}</h1></div><span className="currency-tag">MXN</span></div>
        {error && <p role="alert" className="alert error">{error}<button className="text-button" onClick={() => setError('')}>Cerrar</button></p>}{notice && <p role="status" className="notice">{notice}</p>}
        {offlineUnavailable && <p className="alert">No se pudo preparar el acceso sin conexión. Revisa el almacenamiento y vuelve a abrir la aplicación con conexión.</p>}
        {!loaded ? <p>Cargando almacenamiento local…</p> : !session ? <section className="panel unlock-panel"><Icon name="lock" size={30} />
          {creation ? <><h2>Guarda tu clave de recuperación</h2><p>Esta clave permite recuperar tu cartera si olvidas la contraseña. Guárdala por separado del respaldo. No podemos recuperarla por ti.</p><code className="recovery-key">{creation.recoveryKey}</code>
            <button className="secondary" onClick={() => download('paymentplan-clave-recuperacion.txt', creation.recoveryKey, 'text/plain')}>Descargar clave</button>
            <form onSubmit={e => { e.preventDefault(); void run(async () => { await store.initialize(creation.header); await enter(creation.header, creation.cipher); }); }}><label className="check"><input type="checkbox" required />Guardé la clave de recuperación en un lugar seguro</label><button className="primary" disabled={busy}>Abrir mi cartera</button></form></> : <>
            <h2>{needsDrive ? 'Continúa la recuperación' : newMode || (!vaults.length && !remoteHeaders.length && !backup) ? 'Crea tu cartera' : recoverMode ? 'Recupera el acceso' : 'Desbloquea tu cartera'}</h2>
            {!needsDrive && <form onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void run(async () => {
              const password = str(data, 'password');
              if (backup) { if (recoverMode && password !== str(data, 'confirmation')) throw Error('Las contraseñas no coinciden.'); await importBackup(password, recoverMode ? str(data, 'recovery') : undefined); return; }
              if (newMode || (!vaults.length && !remoteHeaders.length)) { if (password !== str(data, 'confirmation')) throw Error('Las contraseñas no coinciden.'); setCreation(await createVault(password)); return; }
              const remote = remoteHeaders.find(h => h.passwordWrap.blockId === str(data, 'vault'));
              const local = vaults.find(v => v.vaultId === str(data, 'vault')); const header = remote ?? local?.header; assertVaultHeader(header);
              if (recoverMode) { if (password !== str(data, 'confirmation')) throw Error('Las contraseñas no coinciden.'); const recovered = await recoverVault(header, str(data, 'recovery'), password);
                if (!local) throw Error('Primero importa un respaldo cifrado o recupera la cartera desde Drive.'); await store.initialize(recovered.header, true); await enter(recovered.header, recovered.cipher); }
              else { const { cipher, header: chosen } = await adoptVaultAccess(store, header, password, remoteHeaders);
                try {
                if (remote && !local) {
                  const cached = (await store.list()).find(v => v.vaultId === chosen.vaultId);
                  if (!cached) await store.initialize(chosen, false, true);
                  const target = new VaultSession(store, chosen, cipher);
                  setRecoveryProgress('listing');
                  try {
                    await synchronizeDrive(target, new DriveTransport(google.getToken), setRecoveryProgress);
                    if (!cached || cached.restoring) await store.initialize(chosen, true, false);
                  } finally {
                    setRecoveryProgress(null);
                    await refreshVaults();
                  }
                }
                await enter(chosen, cipher);
              } catch (e) { cipher.lock(); throw e; } }
            }); }}>
              {!newMode && !backup && (vaults.length > 0 || remoteHeaders.length > 0) && <label className="field"><span>Cartera</span><select name="vault" value={visibleVault} onChange={e => setSelectedVault(e.target.value)}>{vaults.map(v => <option key={v.vaultId} value={v.vaultId}>Local · {v.vaultId.slice(0, 8)}</option>)}{remoteHeaders.map(v => <option key={v.passwordWrap.blockId} value={v.passwordWrap.blockId}>Drive · {v.vaultId.slice(0, 8)} · {v.createdAt.slice(0, 10)}</option>)}</select></label>}
              {recoverMode && <Field label="Clave de recuperación" name="recovery" />}
              <Field label={recoverMode ? 'Nueva contraseña maestra' : 'Contraseña maestra'} name="password" type="password" />
              {(newMode || recoverMode || (!vaults.length && !remoteHeaders.length && !backup)) && <Field label="Repite la contraseña" name="confirmation" type="password" />}
              <p className="caption">Al menos 12 caracteres. Cifrado local AES-256-GCM; la contraseña y los tokens permanecen en memoria durante esta sesión.</p><button className="primary" disabled={busy}>{busy ? 'Verificando…' : backup ? 'Importar respaldo' : newMode || (!vaults.length && !remoteHeaders.length) ? 'Crear cartera' : recoverMode ? 'Cambiar contraseña y desbloquear' : 'Desbloquear'}</button></form>}
            {!newMode && !recoverMode && !backup && vaults.some(v => v.vaultId === visibleVault) && <button type="button" className="secondary" disabled={busy} onClick={() => setLockedCapture(true)}>Capturar sin desbloquear</button>}
            {lockedCapture && <LockedCapture store={store} vaultId={visibleVault} today={today} close={() => setLockedCapture(false)} saved={() => { setLockedCapture(false); setNotice('Captura cifrada guardada en este dispositivo; revísala al desbloquear.'); }} />}
            <div className="inline-actions">{(vaults.length > 0 || interruptedRecovery) && <button className="text-button" onClick={() => { setNewMode(!newMode); setRecoverMode(false); }}> {newMode ? 'Volver' : 'Crear otra cartera'}</button>}{(vaults.length > 0 || backup) && <button className="text-button" onClick={() => { setRecoverMode(!recoverMode); setNewMode(false); }}>{recoverMode ? 'Usar contraseña' : 'Olvidé mi contraseña'}</button>}
              <label className="file-button secondary">Importar respaldo cifrado<input type="file" accept=".json" onChange={e => void run(() => readBackup(e.target.files?.[0]))} /></label>{backup && <button className="text-button" onClick={() => setBackup(null)}>Cancelar importación</button>}</div>
            {recoveryProgress && <div className="recovery-progress" role="status">
              {recoveryProgress === 'listing' ? 'Buscando los datos de esta cartera en Drive…' : <>
                <span>{recoveryProgress.total ? `Bloques guardados: ${recoveryProgress.received} de ${recoveryProgress.total}` : 'La copia local ya está al día.'}</span>
                {recoveryProgress.total > 0 && <progress aria-label="Datos recuperados desde Drive" max={recoveryProgress.total} value={recoveryProgress.received} />}
              </>}
            </div>}
            {interruptedRecovery && !recoveryProgress && <p className="caption">Hay una recuperación pendiente. Selecciona la cartera de Drive para continuar desde los datos ya guardados.</p>}
            <hr /><h3>¿Ya tienes tu cartera en otro dispositivo?</h3><p className="caption">Autoriza Drive para buscar tu cartera cifrada. Si cambiaste la contraseña en otro dispositivo, autoriza aquí la misma cuenta de Google y desbloquea con la nueva contraseña para actualizar este acceso local. Google es opcional para trabajar con el acceso ya guardado en este dispositivo.</p>{googleButtons}</>}
          </section> : <>
          {blocked && <ConflictReview session={session} today={today} issues={problems} busy={busy} perform={work => void run(async () => { await work(); setRevision(v => v + 1); channel.current?.postMessage({ vaultId: session.header.vaultId }); })} />}
          <CaptureInbox session={session} today={today} blocked={blocked} save={save} statusSlot={captureStatusSlot} />

          {view && section === 'inicio' && <><SetupLinks p={session.portfolio} /><Dashboard view={view} modal={setModal} p={session.portfolio} busy={busy}
            dismissReminder={(reminderKey, defer) => act(() => session.commands(today).dismissReminder({ reminderKey, postponedUntil: defer ? addDays(today, 1) : null }))} /></>}
          {view && section === 'tarjetas' && <CardsView view={view} session={session} modal={m => { if (!blocked) setModal(m); }} act={act} />}
          {section === 'movimientos' && <>
            <PageLinks label="Origen de los movimientos" links={[
              { href: '#/movimientos', label: 'Tarjetas', current: !accountActivity },
              { href: accountsHistory, label: 'Cuentas', current: accountActivity },
            ]} />
            {accountActivity ? <PlanningView key={route.key} section="historial" session={session} today={today} blocked={blocked} save={save} openPayment={setModal} /> :
              <><div className="section-heading"><span className="caption">Compras, cargos y pagos de tarjetas</span><button className="secondary" disabled={busy || blocked || !view?.cards.length} onClick={() => setBankOpen(true)}>Importar CSV / Excel</button></div><MovementsView key={route.key} session={session} today={today} modal={m => { if (!blocked) setModal(m); }} act={act} /></>}
          </>}
          {view && section === 'plan' && <CalendarView view={view} p={session.portfolio} modal={m => { if (!blocked) setModal(m); }} />}
          {view && section === 'presupuesto' && <BudgetView view={view} p={session.portfolio} modal={m => { if (!blocked) setModal(m); }} />}
          {(['categorias', 'recurrencias', 'cuentas', 'metas'] as const).some(s => s === section) && <PlanningView key={section} section={section as 'categorias' | 'recurrencias' | 'cuentas' | 'metas'} session={session} today={today} blocked={blocked} save={save} openPayment={setModal} panel={panel} />}
          {view && (section === 'presupuesto' || section === 'plan') && <PlanningOverview p={session.portfolio} today={today} includeGoals={section === 'presupuesto'} />}
          {view && section === 'prestamos' && <LoansView session={session} view={view} modal={m => { if (!blocked) setModal(m); }} act={act} />}
          {view && section === 'aprender' && <EducationView view={view} />}
          {view && section === 'analisis' && <InsightsView p={session.portfolio} today={today} view={view} />}
          {section === 'vocalia' && <VocaliaView session={session} today={today} busy={busy} blocked={blocked} act={act} />}
          {section === 'simulador' && <PayoffView />}
          {section === 'periodos' && <PeriodsView session={session} today={today} act={act} />}
          {section === 'ingresos' && <PageLinks label="Administrar ingresos" links={[
            { href: '#/ingresos', label: 'Nómina y reserva', current: incomePanel === 'nomina' },
            { href: '#/ingresos?panel=programados', label: 'Ingresos programados', current: incomePanel === 'programados' },
            { href: '#/ingresos?panel=tandas', label: 'Tandas', current: incomePanel === 'tandas' },
          ]} />}
          {section === 'ingresos' && incomePanel === 'programados' && <ScheduledIncomesPanel session={session} today={today} busy={busy} blocked={blocked} act={act} save={save} />}
          {section === 'ingresos' && incomePanel === 'tandas' && <TandasPanel session={session} today={today} busy={busy} blocked={blocked} act={act} save={save} />}
          {section === 'ingresos' && incomePanel === 'nomina' && <section className="panel"><h2>Ingresos y reserva</h2><p className="caption">Recibes ingresos el 15 y el último día del mes. La reserva es dinero para imprevistos que se descuenta del presupuesto disponible para pagar.</p>
            <form key={revision} className="form-grid" onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); act(() => session.commands(today).saveIncome({ income15Cents: parseMoney(data.get('income15')), incomeEndCents: parseMoney(data.get('incomeEnd')), expensesCents: parseMoney(data.get('expenses')), reserveCents: parseMoney(data.get('reserve')), payrollAccountId: str(data, 'payrollAccount') || null, voucherCents: parseMoney(data.get('voucher')), voucherAccountId: str(data, 'voucherAccount') || null })); }}>
              <SelectField label="Cuenta de nómina" name="payrollAccount" value={live(session.portfolio.incomes)[0]?.value.payrollAccountId ?? ''}><option value="">Sin vincular</option>{live(session.portfolio.cashAccounts).filter(a => a.value.kind === 'debit' && (!a.value.archived || a.id === live(session.portfolio.incomes)[0]?.value.payrollAccountId)).map(a => <option key={a.id} value={a.id}>{a.value.name}</option>)}</SelectField>
              <p className="form-note wide">Los ingresos del 15 y fin de mes se abonan a esta cuenta cuando confirmas el monto real en Presupuesto. La reserva solo se descuenta del presupuesto; no mueve dinero entre cuentas.</p>
              <MoneyField label="Ingreso del 15" name="income15" value={live(session.portfolio.incomes)[0]?.value.income15Cents ?? 0} /><MoneyField label="Ingreso de fin de mes" name="incomeEnd" value={live(session.portfolio.incomes)[0]?.value.incomeEndCents ?? 0} />
              <SelectField label="Cuenta de vales (opcional)" name="voucherAccount" value={live(session.portfolio.incomes)[0]?.value.voucherAccountId ?? ''}><option value="">Sin vales</option>{live(session.portfolio.cashAccounts).filter(a => a.value.kind === 'debit' && (!a.value.archived || a.id === live(session.portfolio.incomes)[0]?.value.voucherAccountId)).map(a => <option key={a.id} value={a.id}>{a.value.name}</option>)}</SelectField>
              <MoneyField label="Vales por quincena" name="voucher" value={live(session.portfolio.incomes)[0]?.value.voucherCents ?? 0} />
              <p className="form-note wide">Crea antes una cuenta de débito llamada «Vales». Al confirmar tu nómina en Presupuesto, se abona también el monto de vales a esa cuenta; no cuenta como ingreso del presupuesto.</p>
              <MoneyField label="Gastos esenciales por quincena" name="expenses" value={live(session.portfolio.incomes)[0]?.value.expensesCents ?? 0} /><MoneyField label="Reserva por quincena" name="reserve" value={live(session.portfolio.incomes)[0]?.value.reserveCents ?? 0} /><button className="primary" disabled={busy || blocked}>Guardar ingresos</button></form></section>}
          {section === 'preferencias' && <PageLinks label="Preferencias de la cartera" links={[
            { href: '#/preferencias', label: 'Datos y acceso', current: settingsPanel === 'datos' },
            { href: '#/preferencias?panel=avisos', label: 'Avisos', current: settingsPanel === 'avisos' },
            { href: '#/preferencias?panel=migracion', label: 'Migración', current: settingsPanel === 'migracion' },
          ]} />}
          {section === 'preferencias' && settingsPanel === 'avisos' && <section className="panel"><h2>Avisos en la aplicación</h2><form key={'reminders' + revision} className="form-grid" onSubmit={e => { e.preventDefault(); const d = new FormData(e.currentTarget); act(() => session.commands(today).reminders({ enabled: d.has('enabled'), cuts: d.has('cuts'), payments: d.has('payments'), daysBefore: Number(str(d, 'daysBefore')) })); }}><Check name="enabled" label="Mostrar avisos al abrir Inicio" checked={live(session.portfolio.reminderPreferences)[0]?.value.enabled ?? true} /><Field label="Días de anticipación" name="daysBefore" type="number" min={0} max={30} value={live(session.portfolio.reminderPreferences)[0]?.value.daysBefore ?? 3} /><Check name="cuts" label="Cortes de tarjetas" checked={live(session.portfolio.reminderPreferences)[0]?.value.cuts ?? true} /><Check name="payments" label="Pagos y abonos" checked={live(session.portfolio.reminderPreferences)[0]?.value.payments ?? true} /><button className="primary" disabled={busy || blocked}>Guardar avisos</button></form><p className="caption">Los avisos aparecen dentro de la aplicación; no se envían notificaciones cuando está cerrada.</p></section>}
          {view && <BrowserReminders p={session.portfolio} view={view} controls={section === 'preferencias' && settingsPanel === 'avisos'} />}
          {section === 'preferencias' && settingsPanel === 'datos' && <><section className="panel"><h2>Google Drive</h2><p className="caption">Solo se envían bloques cifrados a la carpeta privada de esta aplicación. La sincronización automática revisa cada minuto mientras la cartera está abierta y hay autorización vigente.</p>{googleButtons}
              <div className="settings-row"><span>{authorized ? 'Conectado en esta sesión' : 'Sin conectar'}{lastSync && ` · última sincronización ${lastSync}`}</span><strong>{session.pendingCount} bloques por enviar</strong></div>
              <button className="secondary" disabled={busy || !authorized} onClick={() => void run(sync)}>Sincronizar ahora</button>{authorized && <button className="text-button danger" onClick={() => void run(async () => { await google.revoke(); setAuthorized(false); setNotice('Permiso revocado en Google.'); })}>Revocar permiso de Google</button>}</section></>}
          {section === 'preferencias' && settingsPanel === 'migracion' && <section className="panel"><h2>Migrar desde la aplicación anterior</h2><p className="caption">Selecciona el JSON exportado desde PaymentPlanManager. Se conservan identificadores, planes, pagos y cierres; verás el cuadre antes de guardar. El archivo se procesa en este dispositivo.</p><label className="file-button secondary">Seleccionar respaldo anterior<input type="file" accept=".json" disabled={busy || blocked} onChange={e => { const file = e.target.files?.[0]; void run(async () => { if (!file) return; if (file.size > 20_000_000) throw Error('El respaldo anterior excede 20 MB.'); setMigration(await importLegacy(JSON.parse(await file.text()), session.portfolio, today)); }); }} /></label></section>}
          {section === 'preferencias' && settingsPanel === 'datos' && <><section className="panel"><h2>Cambiar contraseña</h2><p className="caption">Autoriza Google Drive para compartir el nuevo acceso con tus otros dispositivos. Allí, con la cartera bloqueada, autoriza la misma cuenta de Google y escribe la nueva contraseña. Al abrir, se actualizará el acceso local conservando los movimientos pendientes.</p>
              <form className="form-grid" onSubmit={e => { e.preventDefault(); const form = e.currentTarget, data = new FormData(form); void run(async () => {
                if (str(data, 'newPassword') !== str(data, 'repeatPassword')) throw Error('Las contraseñas nuevas no coinciden.');
                if (!authorized || !navigator.onLine) throw Error('Autoriza Google Drive y conéctate para publicar la nueva contraseña.');
                const next = await changeVaultPassword(session.header, str(data, 'currentPassword'), str(data, 'newPassword'));
                const cipher = await unlockVault(next, str(data, 'newPassword'));
                try {
                  await synchronizeDrive(session, new DriveTransport(google.getToken));
                  await new DriveTransport(google.getToken).publishHeader(next);
                  await store.initialize(next, true); form.reset(); await enter(next, cipher);
                  setNotice('Contraseña cambiada y publicada en Drive. En los otros dispositivos autoriza Google desde la pantalla de desbloqueo y usa la nueva contraseña. Descarga un respaldo actualizado.');
                } catch (failure) { cipher.lock(); throw failure; }
              }); }}>
                <Field label="Contraseña actual" name="currentPassword" type="password" /><Field label="Nueva contraseña" name="newPassword" type="password" /><Field label="Repite la nueva contraseña" name="repeatPassword" type="password" />
                <button className="primary" disabled={busy || !authorized}>Cambiar contraseña y publicar en Drive</button>
              </form><p className="caption">La clave de recuperación se conserva. Las copias antiguas y los dispositivos sin actualizar aún pueden abrirse con la contraseña anterior: este cambio no revoca sus copias offline.</p></section>
            <section className="panel"><h2>Respaldo y recuperación</h2><p className="caption">Descarga un respaldo cifrado antes de borrar los datos del navegador. Para restaurarlo necesitas tu contraseña o clave de recuperación. Las exportaciones CSV son archivos legibles; guárdalas en un lugar privado.</p>
              <div className="inline-actions"><button className="secondary" disabled={busy} onClick={() => void run(async () => download(`paymentplan-respaldo-${today}.json`, JSON.stringify(await session.backup())))}>Descargar respaldo cifrado</button><label className="file-button secondary">Importar respaldo cifrado<input type="file" accept=".json" onChange={e => void run(() => readBackup(e.target.files?.[0]))} /></label></div>
              <p className="caption">Cartera {session.header.vaultId.slice(0, 8)} · America/Mexico_City · bloqueo tras 15 minutos sin actividad.</p></section></>}
          {modal && !blocked && <FinancialForm key={JSON.stringify(modal)} modal={modal} session={session} today={today} close={() => setModal(null)} save={save} />}
          {registerOpen && !blocked && <RegisterDialog p={session.portfolio} close={() => setRegisterOpen(false)} choose={kind => {
            setRegisterOpen(false);
            if (kind === 'card') setModal({ type: 'movement' });
            if (kind === 'account') setAccountEntryOpen(true);
            if (kind === 'payment') setModal({ type: 'debtPayment', kind: view?.cards.length ? 'card' : 'loan' });
            if (kind === 'text') setQuickOpen(true);
            if (kind === 'import') setBankOpen(true);
          }} />}
          {accountEntryOpen && !blocked && <AccountEntryForm session={session} today={today} blocked={blocked} save={save}
            close={() => setAccountEntryOpen(false)} openPayment={setModal} />}
          {quickOpen && !blocked && <QuickCapture session={session} today={today} close={() => setQuickOpen(false)} save={save} />}
          {bankOpen && !blocked && <BankImport session={session} today={today} close={() => setBankOpen(false)} save={save} />}
          {backup && <Dialog title="Importar respaldo cifrado" close={() => setBackup(null)}><form onSubmit={e => { e.preventDefault(); const data = new FormData(e.currentTarget); void run(() => importBackup(str(data, 'password'))); }}><p>Se fusionarán los registros sin duplicar sus identificadores. Si hay diferencias financieras, podrás revisarlas.</p><Field label="Contraseña del respaldo" name="password" type="password" /><button className="primary" disabled={busy}>Verificar e importar</button></form></Dialog>}
          {migration && <Dialog title="Revisar migración" close={() => setMigration(null)}><p>{migration.changes.length} registros nuevos · {migration.skipped} registros ya existentes.</p><p>Deuda de tarjetas {money(migration.view.debtCents)} · préstamos {money(migration.view.loanDebtCents)}</p><div className="table-wrap"><table><thead><tr><th>Tarjeta</th><th>Disponible</th><th>Deuda</th><th>A meses</th></tr></thead><tbody>{migration.view.cards.map(c => <tr key={c.id}><td>{c.name}</td><td>{money(c.availableCents)}</td><td>{money(c.debtCents)}</td><td>{money(c.installmentDebtCents)}</td></tr>)}</tbody></table></div>{migration.warnings.map(w => <p className="alert" key={w}>{w}</p>)}<p className="caption">Compara estos saldos con la aplicación anterior antes de confirmar.</p><button className="primary" disabled={busy || blocked} onClick={() => void run(async () => { await session.commit(migration.changes, today); setMigration(null); setRevision(v => v + 1); setNotice('Migración guardada y cifrada.'); })}>Confirmar migración</button></Dialog>}
        </>}
        <footer>PaymentPlan <span>Guardado local cifrado · tus pagos bancarios los realizas tú.</span></footer></main></div>
    {moreOpen && <button type="button" className="navigation-scrim" aria-label="Cerrar menú" onClick={() => { setMoreOpen(false); document.getElementById('more-navigation')?.focus(); }} />}
    <nav className="bottom-nav" aria-label="Navegación rápida">{quickSections.map(id => { const s = sections.find(x => x[0] === id)!; return <a key={id} href={`#/${id}`} aria-label={`Atajo: ${s[1]}`} onClick={() => setMoreOpen(false)} className={section === id ? 'active' : ''} aria-current={section === id ? 'page' : undefined}><Icon name={s[2]} /><span>{s[1]}</span></a>; })}
      <button type="button" id="more-navigation" aria-label="Más" aria-expanded={moreOpen} aria-controls="primary-navigation" className={moreOpen || !quickSections.some(id => id === section) ? 'active' : ''} onClick={toggleMore}><Icon name="panel-expand" /><span>Más</span></button></nav></div>;
}
