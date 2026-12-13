import { createAdminSignInHandler } from '@/lib/admin-signin-http';
export const dynamic = 'force-dynamic';
export const POST = createAdminSignInHandler('password');
