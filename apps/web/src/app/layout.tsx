import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'SuperTux AI Assistant',
  description: 'Game AI Harness: active agents, chat, live game view and learning status',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
