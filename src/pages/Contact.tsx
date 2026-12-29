import { LegalPage, Section, List } from '@/components/LegalPage';

const CONTACT = '1lastfootball@gmail.com';

export default function Contact() {
  return (
    <LegalPage
      title="Contact"
      description="How to reach Last Football about the website, the app, a story or your account."
      path="/contact"
      updated="28 December 2026"
    >
      <Section title="Write to us">
        <p>
          Email{' '}
          <a href={`mailto:${CONTACT}`} className="text-primary hover:underline">
            {CONTACT}
          </a>
          . Last Football is run by Sports Alert Pvt. Ltd. in Kathmandu, Nepal.
        </p>
      </Section>

      <Section title="What helps us answer">
        <List
          items={[
            'A problem with the app or website: tell us your phone or browser, and what you saw. A screenshot helps.',
            'A mistake in a story or a score: send the link to the page and tell us what is wrong.',
            'Your account or your data: write from the email address on the account.',
            'Sponsorship: tell us the name of your business and its website.',
          ]}
        />
      </Section>
    </LegalPage>
  );
}
