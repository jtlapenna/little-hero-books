import Link from 'next/link';
import OrdersQueue from '@/components/orders/orders-queue';
import ReviewQueue from '@/components/orders/review-queue';
import AttentionQueue from '@/components/orders/attention-queue';

const views = [
  { key: 'all', label: 'All orders' },
  { key: 'attention', label: 'Needs attention' },
  { key: 'review', label: 'Ready to review' },
  { key: 'customer', label: 'Waiting on customer' },
  { key: 'print', label: 'Ready to print' },
] as const;

export default async function OrdersPage({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const { view } = await searchParams;
  const active = views.find((item) => item.key === view)?.key ?? 'all';

  return (
    <main className="admin-container">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="admin-title">Orders</h1>
          <p className="admin-subtitle">Review books, resolve issues, and get approved orders to print.</p>
        </div>
        <Link className="admin-button-primary" href="/admin/csv-upload">Import orders</Link>
      </div>
      <nav className="admin-view-tabs mb-5" aria-label="Order views">
        {views.map(({ key, label }) => (
          <Link key={key} href={key === 'all' ? '/orders' : '/orders?view=' + key}
            aria-current={active === key ? 'page' : undefined}>
            {label}
          </Link>
        ))}
      </nav>
      {active === 'attention' ? <AttentionQueue /> : active === 'review' ? <ReviewQueue /> : <OrdersQueue key={active} view={active} />}
    </main>
  );
}
