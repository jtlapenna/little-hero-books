import { redirect } from 'next/navigation';

export default function AttentionAlias() {
  redirect('/orders?view=attention');
}
