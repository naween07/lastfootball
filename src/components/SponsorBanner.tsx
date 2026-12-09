import { useEffect, useState } from 'react';
import OptimizedImage from '@/components/OptimizedImage';

/**
 * The homepage sponsor slot.
 *
 * Reads the app backend directly, like EntityNews, rather than Supabase: the
 * banner is managed in the admin panel and has to appear the moment it is
 * switched on, and the Supabase sync only runs every 20 minutes.
 *
 * Two placements, and never both at once:
 *
 *   - a right-hand rail, only on screens wide enough to hold it beside the
 *     1152px content column without overlapping, and only when the sponsor
 *     supplied a tall creative;
 *   - otherwise the in-content banner, which is what phones, laptops and the
 *     Android app all get.
 *
 * Renders nothing at all when there is no live sponsor, when the request
 * fails, or when the image itself fails to load -- an empty bordered box in
 * the middle of the homepage is worse than no slot.
 */

const API = 'https://api.lastfootball.com/graphql/';
const UPLOADS = 'https://api.lastfootball.com';

/**
 * The rail does not float in the leftover margin of a centred column -- that
 * only works on a very wide monitor. It takes a column of its own and the page
 * gives up the width (see `.lf-main` in index.css), which is how every sports
 * site does it. Content is capped at 1152px and shrinks below that, so 1280px
 * is enough for both.
 *
 * Kept in step with that media query by hand: they must not disagree, or the
 * rail sits on top of the content.
 */
const RAIL_MIN_WIDTH = '(min-width: 1280px)';
const RAIL_BODY_CLASS = 'has-sponsor-rail';

type Banner = {
  id: number;
  label: string;
  imageUrl: string;
  imageUrlVertical: string | null;
  linkUrl: string | null;
};

function absolute(path: string): string {
  return path.startsWith('http') ? path : UPLOADS + path;
}

export default function SponsorBanner() {
  const [banner, setBanner] = useState<Banner | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [wide, setWide] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(RAIL_MIN_WIDTH);
    const apply = () => setWide(mq.matches);
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, []);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(API, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            query:
              '{ activeAdBanners { id label imageUrl imageUrlVertical linkUrl } }',
          }),
        });
        const json = await res.json();
        const list: Banner[] = json?.data?.activeAdBanners ?? [];
        if (cancelled || list.length === 0) return;
        // One slot, one banner per page load. With two or three sponsors live
        // this spreads impressions roughly evenly without a carousel.
        setBanner(list[Math.floor(Math.random() * list.length)]);
      } catch {
        // Leave the slot empty rather than surfacing a provider error on the
        // homepage.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  const useRail =
    !!banner && !imageFailed && wide && !!banner.imageUrlVertical;

  // The reserved width lives on <body> rather than in this subtree, because
  // the element that has to give it up is the page, not the banner.
  useEffect(() => {
    document.body.classList.toggle(RAIL_BODY_CLASS, useRail);
    return () => document.body.classList.remove(RAIL_BODY_CLASS);
  }, [useRail]);

  if (!banner || imageFailed) return null;
  const src = absolute(useRail ? banner.imageUrlVertical! : banner.imageUrl);

  const image = (
    <OptimizedImage
      src={src}
      alt={banner.label}
      onError={() => setImageFailed(true)}
      // Neither placement forces an aspect ratio on the creative. A fixed
      // box means whatever shape the sponsor supplies gets letterboxed inside
      // it -- a roll-up banner in a 3:1 frame is a postage stamp in a black
      // field. The rail is bounded by the viewport height instead, and the
      // in-content banner by a maximum height, so each one shows the artwork
      // at its own proportions and takes only the room it needs.
      className={
        useRail
          ? 'w-full h-[calc(100vh-11rem)] object-contain bg-card'
          : 'mx-auto max-h-[420px] max-w-full w-auto object-contain'
      }
    />
  );

  const body = (
    // The in-content card hugs the artwork rather than spanning the column.
    // Full width around a portrait creative leaves it stranded in the middle
    // of a wide empty box, which reads as a layout fault rather than an ad.
    <div
      className={
        useRail
          ? 'rounded-xl border border-border/60 overflow-hidden'
          : 'rounded-xl border border-border/60 overflow-hidden w-fit mx-auto'
      }
    >
      {banner.linkUrl ? (
        <a
          href={banner.linkUrl}
          target="_blank"
          // A paid placement must not pass ranking signals. Without
          // rel="sponsored" this is a paid link under Google's link spam
          // policy, which is a site-wide risk, not a per-page one.
          rel="sponsored noopener noreferrer"
          className="block"
        >
          {image}
        </a>
      ) : (
        image
      )}
      <div className="px-3 py-1 text-[10px] uppercase tracking-wider text-muted-foreground border-t border-border/60">
        Sponsored
      </div>
    </div>
  );

  if (useRail) {
    return (
      // Fixed, so it stays beside the content as the reader scrolls. The
      // width it occupies is reserved by the `.lf-main` rule, which must keep
      // the same 1280px breakpoint as RAIL_MIN_WIDTH above.
      <aside className="fixed right-6 top-28 w-[300px] z-30">
        {body}
      </aside>
    );
  }

  return (
    <section className="container max-w-6xl mx-auto px-4 pt-4">{body}</section>
  );
}
