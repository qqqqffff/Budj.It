import { useEffect, useRef, useState } from 'react';
import { MdApps, MdOpenInNew } from 'react-icons/md';
import { APPS, CURRENT_APP } from '../config/apps';

/**
 * The application switcher, the same as Apollo SFS's AppsMenu
 * (app_design_guidelines.md §6.1): every application, Apollo SFS first, this
 * one marked current. Other apps are on their own hosts, so plain anchors.
 */
export function AppsMenu() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        button.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        ref={button}
        onClick={() => setOpen((o) => !o)}
        aria-label="Applications"
        aria-haspopup="menu"
        aria-expanded={open}
        title="Applications"
        className={`flex h-8 w-8 cursor-pointer items-center justify-center rounded-full transition-colors ${
          open ? 'bg-gray-200 text-gray-900' : 'text-gray-500 hover:bg-gray-100 hover:text-gray-900'
        }`}
      >
        <MdApps className="text-xl" />
      </button>
      {open && (
        <div role="menu" className="absolute top-full right-0 z-50 mt-1 w-64 rounded-lg border border-gray-200 bg-white py-1 shadow-lg">
          <div className="px-4 pt-2 pb-1 text-xs font-semibold tracking-wider text-gray-400 uppercase">Applications</div>
          {APPS.map((app) => {
            const current = app.id === CURRENT_APP;
            return (
              <a
                key={app.id}
                role="menuitem"
                href={current ? '/' : app.url}
                aria-current={current ? 'page' : undefined}
                onClick={() => setOpen(false)}
                className={`flex items-center justify-between gap-3 px-4 py-2 transition-colors ${current ? 'bg-blue-50' : 'hover:bg-gray-50'}`}
              >
                <span className="min-w-0">
                  <span className={`block truncate text-sm font-medium ${current ? 'text-blue-600' : 'text-gray-900'}`}>{app.name}</span>
                  <span className="block truncate text-xs text-gray-500">{app.description}</span>
                </span>
                {!current && <MdOpenInNew className="shrink-0 text-base text-gray-400" aria-hidden />}
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
}
