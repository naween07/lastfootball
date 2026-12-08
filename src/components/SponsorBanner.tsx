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
 * 1152px of content plus a 300px rail and a gap either side. Below this the
 * rail would sit on top of the page rather than beside it, which is why this
 * is a measured width rather than a Tailwind breakpoint.
 */
const RAIL_MIN_WIDTH = '(min-width: 1800px)';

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

  if (!banner || imageFailed) return null;

  const useRail = wide && !!banner.imageUrlVertical;
  const src = absolute(useRail ? banner.imageUrlVertical! : banner.imageUrl);

  const image = (
    <OptimizedImage
      src={src}
      alt={banner.label}
      onError={() => setImageFailed(true)}
      className={
        useRail
          ? 'w-full aspect-[1/2] object-contain bg-card'
          : 'w-full aspect-[3/1] object-contain bg-card'
      }
    />
  );

  const body = (
    <div className="rounded-xl border border-border/60 overflow-hidden">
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
      // `wide` already gates this on the measured viewport, so no CSS
      // breakpoint is needed and none can silently disagree with it.
      <aside className="fixed right-6 top-28 w-[300px] z-30">
        {body}
      </aside>
    );
  }

  return (
    <section className="container max-w-6xl mx-auto px-4 pt-4">{body}</section>
  );
}
