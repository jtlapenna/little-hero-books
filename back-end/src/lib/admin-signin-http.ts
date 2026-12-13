import { z } from 'zod';
import { readBoundedRequestText, RequestBodyError } from './request-body';
import { adminIdentityPolicy, humanAdminRequestAllowed } from './admin-auth-policy';
import { adminReturnPath } from './admin-login-target';
import { managedAdminEnabled, managedAuthClient, approvedManagedUser, rememberManagedSession, clearManagedSession, clearLocalAccessSession, applyManagedCookieUpdates } from './admin-managed-auth';

const credentialsSchema = z.object({
  username: z.string().trim().toLowerCase().min(1).max(320),
  password: z.string().min(1).max(1024),
  remember: z.boolean(),
  returnTo: z.string().max(512).default('/'),
}).strict();

function resolveUsername(username: string, emails: Set<string>): string | undefined {
  if (emails.has(username)) return username;
  const matches = [...emails].filter(email => email.split('@')[0] === username);
  return matches.length === 1 ? matches[0] : undefined;
}

function response(request: Request, body: object, status = 200, extra: Record<string,string> = {}): Response {
  return applyManagedCookieUpdates(request,Response.json(body,{status,headers:{'Cache-Control':'private, no-store','CDN-Cache-Control':'no-store','Referrer-Policy':'no-referrer',...extra}}));
}
function trustedBrowser(request: Request): boolean {
  const origin = adminIdentityPolicy()?.origin;
  if (!origin || request.headers.has('authorization') || !humanAdminRequestAllowed(request,origin)) return false;
  const actual = new URL(request.url);
  return actual.origin === origin || process.env.NODE_ENV === 'development' && actual.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(actual.hostname);
}
export function createAdminSignInHandler(action: 'password' | 'logout') {
  return async function POST(request: Request): Promise<Response> {
    if(!trustedBrowser(request))return response(request,{error:'This sign-in request could not be verified.'},403);
    if(!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')??''))return response(request,{error:'Expected a JSON request.'},415);
    try {
      const input:unknown=JSON.parse(await readBoundedRequestText(request,4096));
      if(action==='logout'){
        z.object({}).strict().parse(input);
        if(managedAdminEnabled()) { try { await managedAuthClient(request).auth.signOut({scope:'local'}); } catch { /* Clear this browser even if the provider is unavailable. */ } }
        clearManagedSession(request,true);return response(request,{signedOut:true});
      }
      if (!managedAdminEnabled()) return response(request, { error: 'Password sign-in is temporarily unavailable.' }, 503);

      const { username, password, remember, returnTo } = credentialsSchema.parse(input);
      const target = adminReturnPath(returnTo);
      if (!target) return response(request, { error: 'Invalid return destination.' }, 400);

      const invalid = { error: 'Incorrect username or password.' };
      const email = resolveUsername(username, adminIdentityPolicy()!.emails);
      if (!email) {
        clearManagedSession(request);
        return response(request, invalid, 401);
      }

      const client = managedAuthClient(request, remember);
      const { data, error } = await client.auth.signInWithPassword({ email, password });
      if (error || !data.session) {
        clearManagedSession(request);
        if (error?.status === 429) {
          return response(request, { error: 'Too many attempts. Please wait and try again.' }, 429, { 'Retry-After': '60' });
        }
        if (error?.status === 400 || error?.status === 401 || error?.status === 403) return response(request, invalid, 401);
        return response(request, { error: 'Sign-in is temporarily unavailable. Please try again.' }, 503);
      }
      const current = await client.auth.getUser();
      if (current.error || !approvedManagedUser(current.data.user, email)) {
        try { await client.auth.signOut({ scope: 'local' }); } finally { clearManagedSession(request); }
        return response(request, invalid, 401);
      }
      rememberManagedSession(request, remember);
      clearLocalAccessSession(request);
      return response(request,{authenticated:true,redirectTo:target});
    } catch(error) {
      if(action==='password')clearManagedSession(request);
      if(error instanceof z.ZodError || error instanceof SyntaxError)return response(request,{error:'Enter your username and password.'},400);
      if(error instanceof RequestBodyError)return response(request,{error:'The sign-in request is too large.'},error.status);
      return response(request,{error:'Sign-in is temporarily unavailable. Please try again.'},503);
    }
  };
}
