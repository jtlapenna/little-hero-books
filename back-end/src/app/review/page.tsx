import { redirect } from 'next/navigation';

export default function ReviewPage() {
  redirect('/orders?view=review');
}
