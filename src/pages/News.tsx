import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import Header from '@/components/Header';
import SEOHead from '@/components/SEOHead';
import OptimizedImage from '@/components/OptimizedImage';
import { Article } from '@/types/article';
import { fetchArticles } from '@/services/articlesApi';
import { Flame, Clock, Loader2, Newspaper, FileText } from 'lucide-react';

export default function News() {
  const [articles, setArticles] = useState<Article[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const rows = await fetchArticles({ limit: 120, category: 'match-report' });
        if (cancelled) return;

        if (rows) {
          const mapped: Article[] = rows.map((p: any) => ({
            id: p.id,
            slug: p.slug,
            title: p.title,
            summary: p.subtitle || p.excerpt || '',
            body: p.body,
            category: (p.league || '').toLowerCase().includes('world cup') ? 'featured' : 'match-report',
            leagueName: p.league || '',
            leagueLogo: undefined,
            homeTeam: { name: p.teams?.[0] || '', logo: undefined },
            awayTeam: { name: p.teams?.[1] || '', logo: undefined },
            matchId: 0,
            publishedAt: p.published_at,
            isFeatured: (p.league || '').toLowerCase().includes('world cup'),
          }));
          // World Cup first, then newest
          mapped.sort((a, b) => {
            if (a.isFeatured && !b.isFeatured) return -1;
            if (!a.isFeatured && b.isFeatured) return 1;
            return new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
          });
          setArticles(mapped);
        }
      } catch {}
      if (!cancelled) setLoading(false);
    };
    load();
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="min-h-screen bg-background">
      <SEOHead
        title="Football News & Match Reports — LastFootball"
        description="Original match reports from football leagues around the world."
        path="/news"
      />
      <Header />

      <div className="bg-gradient-to-r from-primary/10 via-primary/5 to-transparent border-b border-primary/20">
        <div className="container py-4 flex items-center gap-3">
          <div className="p-2 rounded-xl bg-primary/10">
            <Newspaper className="w-6 h-6 text-primary" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-foreground">News & Reports</h1>
            <p className="text-xs text-muted-foreground">{articles.length} latest match reports</p>
          </div>
        </div>
      </div>

      <main className="container py-4 pb-20 md:pb-4">
        {loading ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 className="w-6 h-6 animate-spin text-primary" />
            <span className="ml-2 text-sm text-muted-foreground">Loading news...</span>
          </div>
        ) : articles.length === 0 ? (
          <div className="text-center py-20 text-muted-foreground">
            <FileText className="w-12 h-12 mx-auto mb-3 opacity-30" />
            <p className="text-lg font-medium">No match reports yet</p>
            <p className="text-sm mt-1">Reports are generated after matches finish</p>
          </div>
        ) : (
          <div className="space-y-4">
            {articles.filter(a => a.isFeatured).length > 0 && (
              <div>
                <h3 className="text-xs font-bold text-amber-400 uppercase tracking-wider mb-3 px-1 flex items-center gap-1.5">
                  <Flame className="w-3.5 h-3.5" /> Featured Matches
                </h3>
                <div className="space-y-3">
                  {articles.filter(a => a.isFeatured).slice(0, 4).map(article => (
                    <FeaturedReport key={article.id} article={article} />
                  ))}
                </div>
              </div>
            )}

            <div>
              <h3 className="text-xs font-bold text-muted-foreground uppercase tracking-wider mb-3 px-1 flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5" /> All Reports
              </h3>
              <div className="space-y-2">
                {articles.filter(a => !a.isFeatured).map(article => (
                  <ReportCard key={article.id} article={article} />
                ))}
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

function FeaturedReport({ article }: { article: Article }) {
  return (
    <Link
      to={`/news/${article.slug}`}
      state={{ article }}
      className="block rounded-xl overflow-hidden border border-primary/20 bg-gradient-to-br from-card to-primary/5 hover:border-primary/40 transition-all group"
    >
      <div className="flex items-center justify-between px-4 py-3 bg-primary/5 border-b border-primary/10">
        <div className="flex items-center gap-2">
          {article.homeTeam.logo && <OptimizedImage src={article.homeTeam.logo} alt="" className="w-6 h-6 object-contain" />}
          <span className="text-sm font-bold text-foreground">{article.homeTeam.name}</span>
        </div>
        <span className="text-lg font-black text-foreground tabular-nums px-3">
          {article.title.match(/(\d+\s*-\s*\d+)/)?.[0] || 'FT'}
        </span>
        <div className="flex items-center gap-2">
          <span className="text-sm font-bold text-foreground">{article.awayTeam.name}</span>
          {article.awayTeam.logo && <OptimizedImage src={article.awayTeam.logo} alt="" className="w-6 h-6 object-contain" />}
        </div>
      </div>

      <div className="p-4">
        <div className="flex items-center gap-2 mb-2">
          {article.leagueLogo && <OptimizedImage src={article.leagueLogo} alt="" className="w-3.5 h-3.5 object-contain" />}
          <span className="text-[10px] font-semibold text-primary uppercase tracking-wider">{article.leagueName}</span>
          <span className="text-[10px] text-muted-foreground flex items-center gap-1">
            <Clock className="w-2.5 h-2.5" />
            {formatTimeAgo(article.publishedAt)}
          </span>
        </div>
        <h2 className="text-lg font-bold text-foreground leading-tight group-hover:text-primary transition-colors mb-2">
          {article.title}
        </h2>
        <p className="text-sm text-muted-foreground line-clamp-2">{article.summary}</p>
        <span className="inline-flex items-center gap-1 mt-3 text-xs text-primary font-semibold">
          Read full report →
        </span>
      </div>
    </Link>
  );
}

function ReportCard({ article }: { article: Article }) {
  return (
    <Link
      to={`/news/${article.slug}`}
      state={{ article }}
      className="flex gap-3 p-3 rounded-xl border border-border bg-card hover:border-primary/30 hover:bg-card/80 transition-all group"
    >
      <div className="w-12 flex flex-col items-center justify-center gap-1 flex-shrink-0">
        {article.homeTeam.logo && <OptimizedImage src={article.homeTeam.logo} alt="" className="w-6 h-6 object-contain" />}
        <span className="text-[10px] font-black text-muted-foreground">vs</span>
        {article.awayTeam.logo && <OptimizedImage src={article.awayTeam.logo} alt="" className="w-6 h-6 object-contain" />}
      </div>

      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2 mb-1">
          <span className="text-[10px] font-semibold text-primary">{article.leagueName}</span>
          <span className="text-muted-foreground/30">·</span>
          <span className="text-[10px] text-muted-foreground">{formatTimeAgo(article.publishedAt)}</span>
        </div>
        <h3 className="text-sm font-semibold text-foreground line-clamp-2 leading-tight group-hover:text-primary transition-colors">
          {article.title}
        </h3>
        <p className="text-xs text-muted-foreground mt-1 line-clamp-1">{article.summary}</p>
      </div>
    </Link>
  );
}

function formatTimeAgo(dateStr: string): string {
  try {
    const diff = Date.now() - new Date(dateStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  } catch { return ''; }
}
