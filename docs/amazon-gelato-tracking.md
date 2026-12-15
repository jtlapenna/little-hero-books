# Amazon orders printed by Gelato

Customer approval queues W4. When the router picks it up, W4 prepares the file and creates a held draft. In **Print Status**, match the order reference in Gelato Orders, verify the book, cost and delivery address, then approve the existing draft in Gelato. Check for an existing paid order before authorizing payment. Creating another draft risks a duplicate.

## Shipment confirmation

The production GitHub workflow **Gelato Amazon tracking** requests a check every 15 minutes. GitHub can delay scheduled runs. The manual run always performs a read-only check of Amazon authentication, the submission queue and Gelato snapshots. It cannot confirm a shipment. A successful check with zero checked orders does not verify a live provider snapshot.

The scheduled path is restricted to submitted Amazon orders created from December 12, 2026 at 4 p.m. Pacific. It refreshes saved provider orders, verifies the book and package mapping and uses the existing notification ledger and Amazon shipment confirmation API. A draft never authorizes printing. Amazon handles buyer updates. The job does not start W4, release a draft, cancel an order or send direct email.

A tracking label can appear during production. Shipment confirmation waits for Gelato to report the item shipped or in transit with a verified package. A delivered item needs an established shipment date. Amazon receives the actual carrier, tracking number, shipment date, package reference and item quantities. Amazon handles buyer notifications.

If an operator changes carriers when paying for the draft, status refresh can follow a released order between USPS and UPS services listed in that book’s saved shipping policy. The original quote and purchase checks stay in place. Unrecognized changes require review.

## Operations

- Bind a dedicated random 32-byte key as lowercase hex in both the admin Pages production secret and GitHub production environment secret named `LHL_AMAZON_TRACKING_KEY`. Never reuse the router credential.
- Deploy, run the manual check and inspect the aggregate counts. Enable only after the check succeeds by setting the GitHub production environment variable `LHL_AMAZON_TRACKING_ACTIVE` to `true`. Set it to `false` to return to check-only mode. Remove the Pages key and redeploy to revoke endpoint access.
- On a failed run, inspect Print Status for the affected orders. Check Gelato and Seller Central against the same order, package, item and quantity. A held or ambiguous confirmation needs reconciliation. Never blindly resubmit. If Amazon has no confirmation and the package has shipped, confirm the actual shipment in Seller Central after preventing a competing automatic attempt.
- An Amazon acceptance receipt records acceptance of tracking, not delivery of email. Verify the first shipped package in Seller Central. No direct buyer message is needed.

## Customer messages

The **Customer messages** workflow runs separately every 15 minutes. Manual dispatch is a read-only check of configuration, pending previews and website submissions. It cannot send, renew a link, approve, charge or print. The GitHub production environment and admin Pages production environment share a dedicated 32-byte random key encoded as lowercase hex in `LHL_CUSTOMER_MESSAGES_KEY`. Set the GitHub production variable `LHL_CUSTOMER_MESSAGES_ACTIVE` to `true` only after the manual check passes. Set it to `false` to suspend scheduled delivery. The order router and global Gelato jobs are independent.

- Amazon sends checkout and shipping updates. Only ask the buyer to review their design through Amazon. The [communication guidelines](https://sellercentral.amazon.com/help/hub/reference/external/G1701?locale=en-US) do not allow proactive order or shipping confirmations. The existing customer status page shows printing while the link remains valid.
- Website purchases get a checkout receipt from the Stripe handler. Website Gelato submissions from December 15, 2026 at 10:40 a.m. Pacific use the stored buyer email after approval. Actual production or printed status triggers the printing email. Shipment or transit with a matched package triggers carrier and tracking details. A draft or label alone never triggers shipping. Inspect the submission notification ledger for receipts, holds and ambiguous outcomes before trying again.
- The initial preview still comes from page review. Both channels get reminders after 24 and 48 hours while an approval is required, with a 24-hour contact limit and a 72-hour review window. The schedule requires evidence of delivery for the same active link, book and recipient. It leaves expiring links alone in the final 30 minutes. If a link expires, check the order and latest contact before sending a new preview from page review. A new preview restarts the review window.
- A failed workflow reports aggregate counts only. For reminder errors inspect the current token and notification logs. Check the provider before resending a failed message. No eligible website submissions means the check verifies configuration and queue access only. An accepted message ID does not prove inbox delivery.

## Unanswered proofs

Print Status asks for explicit confirmation before overriding an unanswered single-book proof. Check the current pages, order, buyer correspondence and deadline first. A revision request needs resolution. Elapsed time alone never authorizes printing.

**Admin override — no customer response** records the admin and decision time in the audit log, waives the current approval requirement and queues W4. The proof stays read-only until expiry. The customer approval timestamp stays empty. A change that invalidates the book review requires a new decision. A held Gelato draft still requires a separate payment and release.

Apply the admin print override database migration before deploying the backend. The print action requires a version matching the current order, a successful send for the latest proof, and an authenticated human admin. Ordinary requests preserve the existing decision.
