# Admin password sign-in

At the admin login page, enter the part of your approved email before the @ sign, such as `jeff`, or the full email. Use the full email if two approved addresses share the same username. The password is checked by Supabase Auth against the existing account. No public account registration is provided.

Keep me signed in is optional and off by default. Checking it keeps the session on that browser for a rolling 30 days. Sign out ends the current browser session.

Before deploying, verify that an approved administrator knows their Supabase Auth password. If they need a new one, the project owner can set it on the existing Auth account through the Supabase Admin API `updateUserById` operation. Use a private credential prompt and keep the existing user ID and confirmed email. Never pass passwords as command-line arguments or store them in repository files. Keep the current admin allowlist and the existing production Auth binding enabled.

Reload the production login page after deployment and test password sign-in, return to the requested page, and sign-out on the affected phone. Cached email-code forms receive a reload message. The Access setup route remains available to operators through the existing recovery process.
