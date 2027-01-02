import type pg from 'pg';
import { sha256 } from './crypto.js';
import { HttpError } from './errors.js';

/**
 * The terms people accept before linking a bank. This is the only copy: the
 * website and native apps show what GET /api/v1/terms returns.
 *
 * Changing any wording needs a new `version` (the date it takes effect), and
 * then everyone is asked again before their next link. test/terms.test.ts fails
 * until both are updated. Every statement here must stay true of the code and
 * the deployment: check it when changing what is collected, stored or deleted.
 */
export interface TermsSection {
  title: string;
  paragraphs?: string[];
  bullets?: string[];
}

export interface TermsDocument {
  version: string;
  title: string;
  operator: string;
  intro: string;
  sections: TermsSection[];
  /**
   * Part of what is accepted: security_program.md and security_review.md, as far
   * as they concern users. Never the files themselves: they say where the weak
   * spots are and how a break-in is handled.
   */
  documents: { title: string; intro: string; sections: TermsSection[] }[];
  links: { label: string; url: string }[];
  /** What the checkbox says. */
  consent: string;
}

export const TERMS: TermsDocument = {
  version: '2027-01-01',
  title: 'Budj.It terms and conditions',
  operator: 'Apollo Software Services',
  intro:
    'These terms cover Budj.It and the financial data you choose to bring into it. Budj.It is operated by Apollo '
    + 'Software Services (“we”, “us”). You need to accept them before you link a bank, card, loan or investment account. '
    + 'Two documents at the end are part of them: our security program and our latest security review.',
  sections: [
    {
      title: '1. How these terms fit with Apollo SFS',
      paragraphs: [
        'You use Budj.It with your Apollo SFS account, so the Apollo SFS Terms of Service and Privacy Policy apply here '
        + 'too. Where they say something different about your financial data, these terms apply instead.',
      ],
    },
    {
      title: '2. Linking accounts through Plaid',
      paragraphs: [
        'Budj.It connects to financial institutions through Plaid Inc. When you link an institution, you authorize us and '
        + 'Plaid to access the accounts you select and to fetch their data as described below, until you remove the connection.',
        'We fetch new data when you sign in to or open Budj.It, at most once every 24 hours, and when you ask for a refresh, '
        + 'link or reconnect an account, or load older transactions. We do not fetch data while you are away.',
        'You sign in through Plaid or on your institution’s own site. We never receive or store your bank username or '
        + 'password. Plaid handles your information under its End User Privacy Policy, and by linking an account you '
        + 'acknowledge and agree that it does so.',
        'The connection is read-only. Budj.It cannot move money, make payments or change anything at your institution.',
      ],
    },
    {
      title: '3. What we collect',
      paragraphs: ['For the accounts you select, and depending on what your institution provides, we receive and store:'],
      bullets: [
        'Institution name, account names and types, and the last digits of account numbers. We do not request full account or routing numbers.',
        'Current and available balances, credit limits, and a daily history of balances.',
        'Transactions: date, amount, description, merchant and category. We start with the past 90 days. If you ask for older ones, we go back up to one year. Plaid itself collects up to a year when you link.',
        'Loan and card details, such as interest rates, payment due dates, minimum payments and whether a payment is overdue.',
        'Investment holdings: securities, quantities, values and cost basis.',
        'Recurring income and bills that Plaid detects in your transactions.',
        'A security record of actions such as signing in, linking a bank and exporting data: your user ID, the action, the time and your IP address. It contains no financial data.',
      ],
    },
    {
      title: '4. How we use it',
      paragraphs: [
        'We use your financial data only to run Budj.It for you: to show balances, transactions, upcoming bills and '
        + 'estimates, to keep them up to date, and to keep the service secure and working.',
        'We do not sell or rent it, use it for advertising, or use it to make credit, insurance or employment decisions about you.',
      ],
    },
    {
      title: '5. Who can see it',
      bullets: [
        'You. Other Budj.It users cannot see your data.',
        'Plaid, which supplies the data and keeps its own records under its own policy.',
        'The administrators who run our servers. They are able to reach stored data, and may do so only to maintain or secure the service, to help you when you ask, or when the law requires it.',
        'Authorities, when we are legally required to disclose it.',
      ],
    },
    {
      title: '6. How we protect it',
      paragraphs: [
        'Your connection to Budj.It is encrypted. The access keys that Plaid gives us for your accounts are encrypted '
        + 'before they are stored. The database separates each person’s records, so requests made as one user cannot read another’s.',
        'Balances, transactions and other account details are stored in our access-controlled database without that '
        + 'additional layer of encryption. No system is perfectly secure, and we cannot guarantee that unauthorized access will never happen.',
        'If we learn that your financial data was accessed without authorization, we will notify you without unreasonable '
        + 'delay and as the law requires.',
        'The security program and the security review at the end of these terms say more, including what is not done yet.',
      ],
    },
    {
      title: '7. How long we keep it, and how to delete it',
      paragraphs: [
        'We delete bank records, such as transactions and daily balances, once they are more than one year old. If you do not '
        + 'open Budj.It for a year, we end its access to your banks and erase all of your Budj.It data, without a further reminder.',
        'To stop, choose Remove next to an institution on the Banks page. That ends our access through Plaid and deletes '
        + 'the institution’s accounts, balances and transactions from Budj.It.',
        'On your Budj.It profile page you can download a copy of your data or delete all of it. When your Apollo SFS account '
        + 'is deleted, Budj.It ends its access to your banks and erases your data too, usually within a few minutes.',
        'Two things remain for a while. The security record is kept for one year, so that we can investigate misuse. Encrypted '
        + 'backups made before a deletion can still contain the deleted data; backups older than 30 days are deleted when a new one is made.',
        'While Budj.It is being tested, it works with Plaid’s test banks, and accounts can be opened with a test payment. What you '
        + 'enter during the test stays there and does not appear in the real Budj.It. Once testing ends, a testing account can use '
        + 'Budj.It for 7 days without a subscription. If it was opened for testing and you do not subscribe in the 90 days after that, '
        + 'we delete the account and its data. We email you when testing ends. Accounts that existed before, or that hold storage, are not deleted.',
      ],
    },
    {
      title: '8. Withdrawing your permission',
      paragraphs: [
        'You can withdraw your permission at any time by removing the connection in Budj.It. You can also review and end '
        + 'connections in the Plaid Portal, or at your institution where it offers this. Ending access there stops new data. '
        + 'We then erase what that connection had stored after 30 days, or at once if you remove the connection in Budj.It. '
        + 'If you withdraw a single account, we erase its data when we are told.',
      ],
    },
    {
      title: '9. Estimates, not advice',
      paragraphs: [
        'Budj.It provides information, not financial, investment, tax or legal advice. Data can be late, incomplete or '
        + 'wrong, and upcoming bills, income and payoff dates are estimates. Check amounts and due dates with your '
        + 'institution before acting on them. You remain responsible for making your payments on time.',
      ],
    },
    {
      title: '10. Your responsibilities',
      bullets: [
        'You are at least 18 years old.',
        'You link only accounts that you own or are authorized to access. For a joint account, you have any permission you need from the other holders.',
        'You keep your Apollo SFS sign-in private, sign out on shared devices, and tell us promptly if you think someone else has used your account.',
      ],
    },
    {
      title: '11. Warranties, liability and disputes',
      paragraphs: [
        'The sections of the Apollo SFS Terms of Service on warranties, liability, governing law and disputes also apply to '
        + 'Budj.It. Nothing in these terms limits rights that the law does not allow you to give up.',
      ],
    },
    {
      title: '12. Changes to these terms',
      paragraphs: [
        'If we change these terms, we will ask you to accept the new version before you link or reconnect an account. '
        + 'If you do not agree to a change, you can remove your connections at any time.',
      ],
    },
    {
      title: '13. Contact',
      paragraphs: ['For questions, copies of your data, deletion requests or security concerns, write to privacy@apollo-sfs.com.'],
    },
  ],
  documents: [
    {
      title: 'Security program',
      intro: 'How we protect the financial data you bring into Budj.It.',
      sections: [
        {
          title: 'Who is responsible',
          paragraphs: [
            'One person at Apollo Software Services is responsible for the security of Budj.It and for this program. You can '
            + 'reach them at privacy@apollo-sfs.com, also to report a weakness you have found.',
          ],
        },
        {
          title: 'What protects your data',
          bullets: [
            'Signing in: you use your Apollo SFS account. You can add a second step there, an authenticator app or a passkey. Codes sent by email do not count as one. Once Budj.It requires the second step, it will not show any financial data without it.',
            'Sessions: Budj.It signs you out after 15 minutes without use, and asks Apollo SFS again after 60 minutes at most. You can sign out on all devices from your profile page.',
            'Separation: the database itself keeps each person’s records apart from everyone else’s.',
            'Encryption: connections to Budj.It, the access keys to your banks, and backups are encrypted. The key that opens the backups is not kept on the server.',
            'Less data: we fetch only while you use Budj.It, start with 90 days of transactions, and delete bank records after one year.',
            'Records: sign-ins, exports, deletions and refused attempts are recorded, without financial data.',
            'Software: the packages we use are checked automatically for known weaknesses.',
          ],
        },
        {
          title: 'Companies that handle your data',
          bullets: [
            'Plaid supplies the data from your institutions.',
            'Cloudflare carries the traffic between you and Budj.It.',
          ],
        },
        {
          title: 'If something goes wrong',
          paragraphs: [
            'We stop the access first, if necessary by turning Budj.It off, and keep the evidence. We then replace the keys '
            + 'and passwords concerned, and work out whose data was involved. If we cannot rule someone out, we treat them as affected.',
            'We tell the people affected what happened, which data was involved, what we have done and what they can do. '
            + 'We also inform the authorities and Plaid where that is required.',
          ],
        },
      ],
    },
    {
      title: 'Security review, December 2026',
      intro:
        'What we checked, what we changed and what is still open. We leave out details that would help an attacker.',
      sections: [
        {
          title: 'What was reviewed',
          paragraphs: [
            'We reviewed Budj.It’s code and the setup of its server software, using AI tools, against the OWASP Application '
            + 'Security Verification Standard, the security rules of the US Federal Trade Commission for financial data '
            + '(the Safeguards Rule) and Plaid’s policies. This was our own review. It was not an independent audit, a '
            + 'certification or a test by outside attackers.',
          ],
        },
        {
          title: 'What we found',
          paragraphs: [
            'We found no way for one user to read another user’s data, and no critical problem. We did find weaknesses in what surrounds the data, and have since:',
          ],
          bullets: [
            'encrypted the backups, and limited how long they are kept;',
            'set limits on how long data is kept and how much is fetched;',
            'given you a way to download and delete your data yourself;',
            'made deleting your Apollo SFS account delete your Budj.It data too;',
            'added a security record and shorter sessions, which can be ended on all devices;',
            'made sure that data is deleted when you withdraw permission at your bank or at Plaid;',
            'kept passwords, keys and sign-in codes out of settings and logs where they do not belong;',
            'made it possible to replace the key that protects access to your banks.',
          ],
        },
        {
          title: 'What is still open',
          bullets: [
            'The disk of our server is not encrypted yet. Until it is, we use Budj.It only with Plaid’s test banks, not with real accounts.',
            'The second step at sign-in is available, but Budj.It does not require it yet.',
            'Linking has been tried only with Plaid’s test banks.',
          ],
        },
      ],
    },
  ],
  links: [
    { label: 'Plaid End User Privacy Policy', url: 'https://plaid.com/legal/#end-user-privacy-policy' },
    { label: 'Plaid Portal', url: 'https://my.plaid.com' },
    { label: 'Apollo SFS Terms of Service', url: 'https://apollo-sfs.com/terms' },
    { label: 'Apollo SFS Privacy Policy', url: 'https://apollo-sfs.com/privacy' },
  ],
  consent:
    'I have read and agree to these terms, including the security program and the security review, and I authorize Budj.It to collect and store financial data from the accounts I link through Plaid.',
};

/** Fingerprint of the exact text, stored with each acceptance. */
export const TERMS_SHA256 = sha256(JSON.stringify(TERMS)).toString('hex');

/** When the current user accepted the current version, or null. Runs under their RLS. */
export async function termsAcceptedAt(c: pg.PoolClient): Promise<Date | null> {
  const { rows } = await c.query(
    'SELECT accepted_at FROM terms_acceptances WHERE version = $1 AND content_sha256 = $2',
    [TERMS.version, TERMS_SHA256],
  );
  return rows[0]?.accepted_at ?? null;
}

/** Clients recognise the code and show the terms. */
export const termsRequired = () =>
  new HttpError(403, 'please accept the terms and conditions before linking an account', 'terms_required');
