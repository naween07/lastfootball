import { Link } from 'react-router-dom';
import { LegalPage, Section } from '@/components/LegalPage';

export default function About() {
  return (
    <LegalPage
      title="About Last Football"
      description="What Last Football is, who runs it, and how its match reports are made."
      path="/about"
      updated="28 December 2026"
    >
      <Section title="What Last Football is">
        <p>
          Last Football is a football service with live scores, fixtures,
          results, standings, statistics and news. You can use it at
          lastfootball.com and in our Android app, and you do not need an
          account to read any of it. We cover leagues and cups around the world,
          from the Premier League and the Champions League to smaller
          competitions.
        </p>
      </Section>

      <Section title="Who runs it">
        <p>
          Last Football is run by Sports Alert Pvt. Ltd., a company registered
          in Nepal and based in Kathmandu.
        </p>
      </Section>

      <Section title="How our match reports are made">
        <p>
          Scores, goals, cards, line-ups and statistics come from API-Football,
          a football data provider. Most of our match reports are written by our
          own software from that data soon after the final whistle, and are
          published without a person reading them first. Other articles are
          written or approved by our editor.
        </p>
        <p>
          Data can be late or wrong, and then so can a report. If you spot a
          mistake, tell us through the{' '}
          <Link to="/contact" className="text-primary hover:underline">
            contact page
          </Link>{' '}
          and we will correct it.
        </p>
      </Section>

      <Section title="How we pay for it">
        <p>
          Last Football is free to use. It is supported by sponsors, whose
          banners are always marked Sponsored. Sponsors have no say in what we
          publish.
        </p>
      </Section>
    </LegalPage>
  );
}
