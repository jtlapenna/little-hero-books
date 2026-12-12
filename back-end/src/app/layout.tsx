import type { Metadata } from 'next';
import { DM_Sans, Fraunces } from 'next/font/google';
import './globals.css';
import { AdminSessionGuard } from '@/components/ui/admin-session-guard';
import { ConditionalNavigation } from '@/components/ui/conditional-navigation';

const bodyFont = DM_Sans({ subsets: ['latin'], variable: '--admin-body' });
const headingFont = Fraunces({ subsets: ['latin'], variable: '--admin-heading' });

export const metadata: Metadata = {
  title: 'Admin · Little Hero Labs',
  description: 'Human-in-the-loop asset review system for personalized children\'s books',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // No-op deployment marker for Cloudflare Pages verification.
  return (
    <html lang="en">
      <body className={bodyFont.variable + ' ' + headingFont.variable}>
        <AdminSessionGuard><ConditionalNavigation />{children}</AdminSessionGuard>
      </body>
    </html>
  );
}
