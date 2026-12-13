'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Menu, X } from 'lucide-react';
import adminMark from '../../../public/lhl-admin-mark.webp';
import { AdminSignOut } from './admin-sign-out';

const destinations = [
  { label: 'Orders', href: '/orders' },
  { label: 'Order Upload', href: '/admin/csv-upload' },
  { label: 'Analytics', href: '/admin/analytics' },
  { label: 'Operations', href: '/admin/workflow-jobs' },
];

function activeDestination(path: string) {
  if (path === '/admin/csv-upload' || path === '/admin/analytics') return path;
  if (path === '/monitoring' || path.startsWith('/admin/w')) return '/admin/workflow-jobs';
  return '/orders';
}

function AdminNavigation({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  const current = activeDestination(path);

  return (
    <header className="admin-nav">
      <div className="admin-nav-inner">
        <Link href="/orders" className="admin-brand" onClick={() => setOpen(false)}>
          <img width="28" height="33" src={adminMark.src} alt="" />
          <span>Little Hero Labs</span>
          <small>Admin</small>
        </Link>
        <div className="admin-nav-account">
          <AdminSignOut />
          <button type="button" className="admin-nav-toggle" aria-label={open ? 'Close menu' : 'Open menu'}
            aria-expanded={open} aria-controls="admin-navigation" onClick={() => setOpen(!open)}>
            {open ? <X size={19} aria-hidden="true" /> : <Menu size={19} aria-hidden="true" />}
          </button>
        </div>
        <nav id="admin-navigation" aria-label="Admin navigation" className={open ? 'admin-nav-links is-open' : 'admin-nav-links'}>
          {destinations.map(({ label, href }) => (
            <Link key={href} href={href} aria-current={current === href ? 'page' : undefined} onClick={() => setOpen(false)}>
              {label}
            </Link>
          ))}
        </nav>
      </div>
    </header>
  );
}

export function Navigation() {
  const path = usePathname();
  return <AdminNavigation key={path} path={path} />;
}
