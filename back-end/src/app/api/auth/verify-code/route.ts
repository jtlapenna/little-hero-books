// Retire the email-code endpoints for clients with a cached sign-in page.
export function POST() {
  return Response.json(
    { error: 'Sign in with your username and password. Reload the sign-in page.' },
    { status: 410, headers: { 'Cache-Control': 'no-store' } },
  );
}
