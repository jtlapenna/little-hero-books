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
