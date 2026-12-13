# Admin sign-in

Use the [password sign-in guide](admin-password-sign-in.md) for setup and verification. The login form accepts a unique username or the full allowlisted email. The 30-day option starts unchecked. Former email-code routes return a reload message.

## Production activation

1. Verify each approved administrator can use their existing confirmed Supabase Auth account and has a password before switching the login page. Keep public signup disabled.
2. Check the approved origin and allowlist. Retain provider rate limits and confirm the recovery route works.
3. Provision and verify only the existing approved administrators, `jeff@littleherolabs.com` and `john@littleherolabs.com`. Keep the existing server allowlist unchanged. A shipping/customer email is not an administrator identity.
4. Verify `SUPABASE_URL` and the project's `SUPABASE_ANON_KEY` (anonymous JWT or publishable key) in the production Worker. The auth client is request-scoped and separate from the cached service-role database client. Never use a service-role/secret key for browser sessions.
5. Run the release checks and verify the database migration before deploying. Keep the existing managed sign-in binding on the approved host only. Preview and direct hosts must not become sign-in authorities.
6. Verify username and full-email sign-in at `https://admin.littleherolabs.com/login`, invalid credentials, the requested return screen, session persistence, refresh, and sign-out on desktop and phone.

## Identity and recovery contracts

Every privileged route still checks server-verified identity. Managed sessions require Auth `getUser()`, a confirmed email and the existing allowlist. A present invalid managed session cannot fall back to a different Cloudflare human identity. Explicit machine Bearer authorization takes priority and retains its existing permissions; it does not gain human approval permissions. CSV test admission, W2A recovery, print preparation, workflow-test review and paid release accept either human provider while preserving their original actor/owner/approval checks.

Cookie mutations require the exact configured Origin. Protected API reads require exact Origin, or exact-origin Referer when Origin is absent, and reject explicit cross-site requests. The login page's remembered-session probe explicitly sends same-origin referrer evidence. Duplicate managed cookie names are rejected before parsing. Refreshed chunks cross both the outer Pages boundary and Next middleware, and every cookie update reaches the response.

An expired or unverifiable session prompts sign-in again. Interrupted mutations are never replayed automatically. Resolve any provider issue before retrying. For rollback, set the managed flag false using the reviewed production settings and republish/verify as required by the deployment pipeline. The legacy Access route remains available with its original signed-JWT policy. Managed cookies are ignored while the feature is disabled; the public same-origin sign-out endpoint can still clear local cookies.

## Verification

Run `npm run test:admin-managed-auth`, `npm run test:admin-managed-consumers`, existing application-access suites, runtime binding/upload-identity checks, the actual Pages build and `scripts/test-compiled-pages-worker.ts`. Both managed and Cloudflare operator journeys are retained in CI, with original owner/financial checks. The new managed journey uses synthetic provider transports and engineering fixtures only. Native Linux built-package identity verification remains a required hosted CI step.

Dependencies are pinned to `@supabase/ssr@0.12.7`, compatible SupabaseJS2.114.0, and Next16.4.6 with matching ESLint config. The Next patch includes the vendor's November cookie disclosure fix. Do not reuse old build artifacts after changing these packages.
