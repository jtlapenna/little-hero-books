'use client';

/** After a correction request: put the book, as it is now, back up for the customer's approval. */
export function ReopenAfterCorrection({ disabled, onReopen }: { disabled: boolean; onReopen: (notifyCustomer: boolean) => void }) {
  function reopen(notifyCustomer: boolean) {
    const question = notifyCustomer
      ? 'This sends the customer the standard preview message with a new link. Continue?'
      : 'This re-opens approval with the book exactly as it is now. No message is sent now, but the usual 24 and 48 hour reminders still apply. Continue?';
    if (window.confirm(question)) onReopen(notifyCustomer);
  }

  return (
    <section aria-label="Re-open approval" className="rounded-lg border border-orange-200 bg-orange-50 p-4">
      <h4 className="text-sm font-semibold text-gray-900">Ready to send it back to the customer?</h4>
      <p className="mt-1 text-sm text-gray-700">This re-opens approval with the book as it is now. Nothing is rebuilt.</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={disabled} onClick={() => reopen(false)} className="min-h-11 rounded-md bg-gray-900 px-4 text-sm font-medium text-white disabled:opacity-60">
          Re-open and write my own reply
        </button>
        <button type="button" disabled={disabled} onClick={() => reopen(true)} className="min-h-11 rounded-md border border-gray-300 bg-white px-4 text-sm font-medium text-gray-800 disabled:opacity-60">
          Re-open and send the standard message
        </button>
      </div>
    </section>
  );
}
