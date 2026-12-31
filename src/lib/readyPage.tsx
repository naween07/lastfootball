import type { ReactNode } from 'react';

// The server writes a ready page for each club, player, competition and match,
// and React clears it on start. It is kept here, for when the hourly API
// allowance is out: "not found" over a good page is what Google recorded as
// empty for the Champions League on 22 December 2026. Imported by main.tsx so
// that it runs before the first render.
const root = document.getElementById('root')!;
const html = root.querySelector('.prerendered-hub, .prerendered-match') ? root.innerHTML : null;
const path = window.location.pathname;

/** The ready page if this address was opened with one, otherwise `children`. */
export default function ReadyPage({ children }: { children: ReactNode }) {
  if (!html || window.location.pathname !== path) return <>{children}</>;
  return (
    <div
      className="container max-w-3xl py-6 pb-20 text-sm text-muted-foreground [&_h1]:text-xl [&_h1]:font-black [&_h1]:text-foreground [&_h1]:mb-2 [&_ul]:mt-4 [&_li]:py-2 [&_a]:text-primary"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
