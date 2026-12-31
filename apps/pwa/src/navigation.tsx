import { Fragment } from 'react';
import { Icon } from './ui.tsx';

const home = ['inicio', 'Inicio', 'home', 'Tu espacio financiero'] as const;
export const navigationGroups = [
  { label: 'Día a día', pages: [home, ['cuentas', 'Cuentas', 'wallet', 'Tu efectivo y débito'], ['movimientos', 'Movimientos', 'activity', 'Tus movimientos']] },
  { label: 'Deudas', pages: [['tarjetas', 'Tarjetas', 'card', 'Tus tarjetas'], ['prestamos', 'Préstamos', 'people', 'Préstamos personales y bancarios']] },
  { label: 'Planificación', pages: [['presupuesto', 'Presupuesto', 'report', 'Tu presupuesto'], ['plan', 'Calendario', 'calendar', 'Tu calendario de pagos'], ['ingresos', 'Ingresos', 'wallet', 'Ingresos y compromisos'], ['recurrencias', 'Recurrencias', 'repeat', 'Cargos recurrentes'], ['metas', 'Metas', 'target', 'Tus metas de ahorro']] },
  { label: 'Consultas', pages: [['categorias', 'Categorías', 'tag', 'Tus categorías de gastos'], ['analisis', 'Análisis', 'chart', 'Gastos y costos'], ['periodos', 'Periodos', 'archive', 'Tus resúmenes'], ['simulador', 'Simulador', 'calculator', 'Explora cómo reducir tu deuda'], ['aprender', 'Aprender', 'book', 'Educación financiera']] },
  { label: 'Más', pages: [['vocalia', 'Vocalía', 'book', 'Cuotas escolares de los padres'], ['preferencias', 'Preferencias', 'settings', 'A tu manera']] },
] as const;

type Page = typeof navigationGroups[number]['pages'][number];
export const sections = navigationGroups.flatMap<Page>(group => group.pages);
export type Section = Page[0];
export const quickSections = ['inicio', 'cuentas', 'presupuesto', 'tarjetas'] as const;
export const accountsHistory = '#/movimientos?origen=cuentas';

export function readRoute() {
  const [pathname, query] = window.location.hash.slice(2).split('?');
  const params = new URLSearchParams(query);
  const section = sections.find(page => page[0] === pathname)?.[0] ?? 'inicio';
  if (section === 'cuentas' && params.has('registro')) params.set('origen', 'cuentas');
  return { section: section === 'cuentas' && params.has('registro') ? 'movimientos' as const : section, params, key: window.location.hash };
}

export function PrimaryLinks({ section, onNavigate }: { section: Section; onNavigate: () => void }) {
  return <nav id="primary-navigation" aria-label="Navegación principal">
    {navigationGroups.map(group => <Fragment key={group.label}>
      <p className="nav-group">{group.label}</p>
      {group.pages.map(([id, label, icon]) =>
        <a key={id} href={'#/' + id} aria-label={label} title={label} onClick={onNavigate}
          className={section === id ? 'nav-item active' : 'nav-item'} aria-current={section === id ? 'page' : undefined}>
          <Icon name={icon} /><span>{label}</span>
        </a>)}
    </Fragment>)}
  </nav>;
}

export type PageLink = { href: string; label: string; current: boolean };

export function PageLinks({ label, links }: { label: string; links: readonly PageLink[] }) {
  return <nav className="workspace-links" aria-label={label}>
    {links.map(link => <a key={link.href} href={link.href} aria-current={link.current ? 'page' : undefined}>{link.label}</a>)}
  </nav>;
}

export function WorkspaceLinks({ section }: { section: Section }) {
  const contexts: readonly { label: string; pages: readonly Section[] }[] = [
    { label: 'Deudas', pages: ['tarjetas', 'prestamos'] },
    { label: 'Plan de quincenas', pages: ['presupuesto', 'plan', 'ingresos'] },
    { label: 'Consultas', pages: ['analisis', 'periodos', 'simulador', 'aprender'] },
  ];
  const context = contexts.find(group => group.pages.includes(section));
  if (!context) return null;
  return <PageLinks label={context.label} links={context.pages.map(id => ({
    href: '#/' + id, label: sections.find(page => page[0] === id)![1], current: id === section,
  }))} />;
}
