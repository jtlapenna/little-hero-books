import { redirect } from 'next/navigation';

export default function OrdersNeedingAttentionPage() {
  redirect('/orders?view=attention');
}
