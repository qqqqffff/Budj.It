import { Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { MdAccountBalance, MdClose, MdMenu, MdPerson, MdScience } from 'react-icons/md';
import type { Me } from '../api';
import { ACCOUNT_URL, APPS, CURRENT_APP } from '../config/apps';
import { AppsMenu } from './AppsMenu';
import { BudjitIcon } from './BudjitIcon';

const LINKS = [
  { to: '/', label: 'Overview', exact: true },
  { to: '/accounts', label: 'Accounts', exact: false },
  { to: '/connections', label: 'Banks', exact: false },
  { to: '/profile', label: 'Profile', exact: false },
] as const;

const link = 'rounded-md px-3 py-1.5 text-sm text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900';
const activeLink = 'rounded-md px-3 py-1.5 text-sm font-medium text-blue-600 bg-blue-50';
const mobileLink = 'rounded-md px-3 py-2 text-sm text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900';
const mobileActive = 'rounded-md px-3 py-2 text-sm font-medium text-blue-600 bg-blue-50';
const eyebrow = 'px-3 pt-1 pb-0.5 text-xs font-semibold tracking-wider text-gray-400 uppercase';

/**
 * The platform navbar (app_design_guidelines.md §6.1), as in Apollo SFS:
 * brand and this app's links on the left; Apps menu, profile chip and sign-out
 * on the right; a hamburger panel below xl.
 */
export function Navbar({ viewer, signingOut, onSignOut }: { viewer: Me; signingOut: boolean; onSignOut: () => void }) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!panel.current?.contains(target) && !toggle.current?.contains(target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const close = () => setOpen(false);

  return (
    <div className="sticky top-0 z-50">
      <nav aria-label="Main" className="flex h-14 items-center justify-between gap-3 border-b border-gray-200 bg-white px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-5">
          <Link to="/" className="flex shrink-0 items-center gap-2">
            <BudjitIcon size={26} />
            <span className="text-sm font-semibold tracking-tight whitespace-nowrap text-gray-900">Budj.It</span>
          </Link>
          <div className="hidden items-center gap-1 xl:flex">
            {LINKS.map((l) => (
              <Link key={l.to} to={l.to} activeOptions={{ exact: l.exact }} inactiveProps={{ className: link }} activeProps={{ className: activeLink }}>{l.label}</Link>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {viewer.plaid_env === 'sandbox' && (
            <span
              title="Bank linking uses Plaid's sandbox: test banks only, no real accounts"
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium whitespace-nowrap text-amber-700"
            >
              <MdScience className="text-sm" aria-hidden />
              Sandbox
            </span>
          )}
          {viewer.plaid_env === 'production' && viewer.environments.length > 0 && (
            <span
              title="This session shows real bank accounts. You can switch on your profile page"
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium whitespace-nowrap text-gray-700"
            >
              <MdAccountBalance className="text-sm" aria-hidden />
              Production
            </span>
          )}
          <AppsMenu />
          <a
            href={ACCOUNT_URL}
            title="Your account, in Apollo SFS"
            className="flex max-w-28 items-center gap-1.5 truncate rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700 transition-colors hover:bg-gray-200 sm:max-w-44 xl:max-w-40 2xl:max-w-56"
          >
            <MdPerson className="shrink-0 text-sm" aria-hidden />
            <span className="truncate">{viewer.username}</span>
            <AccountBadge viewer={viewer} />
          </a>
          <button
            onClick={onSignOut}
            disabled={signingOut}
            className="hidden cursor-pointer text-sm whitespace-nowrap text-gray-500 hover:text-gray-900 disabled:opacity-50 xl:block"
          >
            Sign out
          </button>
          <button
            ref={toggle}
            onClick={() => setOpen((o) => !o)}
            aria-label="Toggle navigation"
            aria-expanded={open}
            className="cursor-pointer text-gray-500 hover:text-gray-900 xl:hidden"
          >
            {open ? <MdClose className="text-xl" /> : <MdMenu className="text-xl" />}
          </button>
        </div>
      </nav>

      {open && (
        <div ref={panel} className="flex flex-col gap-1 border-b border-gray-200 bg-white px-4 py-3 xl:hidden">
          {LINKS.map((l) => (
            <Link key={l.to} to={l.to} activeOptions={{ exact: l.exact }} onClick={close} inactiveProps={{ className: mobileLink }} activeProps={{ className: mobileActive }}>{l.label}</Link>
          ))}
          <div className={eyebrow}>Applications</div>
          {APPS.map((app) => (
            app.id === CURRENT_APP
              ? <MobileItem key={app.id} current>{app.name}</MobileItem>
              : <a key={app.id} href={app.url} onClick={close} className={mobileLink}>{app.name}</a>
          ))}
          <div className="mt-2 border-t border-gray-100 pt-2">
            <button
              onClick={() => {
                close();
                onSignOut();
              }}
              disabled={signingOut}
              className={`w-full cursor-pointer text-left disabled:opacity-50 ${mobileLink}`}
            >
              Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function MobileItem({ current, children }: { current?: boolean; children: ReactNode }) {
  return <a href="/" aria-current={current ? 'page' : undefined} className={mobileActive}>{children}</a>;
}

/** Apollo SFS's navbar badge (its GroupBadge colors); plain users have none there either. */
function AccountBadge({ viewer }: { viewer: Me }) {
  if (!viewer.is_admin && !viewer.is_premium) return null;
  const [label, colors] = viewer.is_admin ? ['Admin', 'bg-purple-100 text-purple-700'] : ['Premium', 'bg-amber-100 text-amber-700'];
  return <span className={`inline-block shrink-0 rounded-full px-1.5 py-px text-[9px] font-medium whitespace-nowrap ${colors}`}>{label}</span>;
}
