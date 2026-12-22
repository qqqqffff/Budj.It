import { Link } from '@tanstack/react-router';
import { MdCheck, MdWarningAmber } from 'react-icons/md';
import type { Account, UpcomingItem } from '../api';
import { Badge } from './ui';
import { accountLabel, day, money } from '../format';

function AccountLink({ account, label }: { account: Account | undefined; label?: string }) {
  if (!account) return null;
  return <Link to="/accounts/$accountId" params={{ accountId: account.id }} className="text-gray-600 hover:text-blue-600">{label ?? accountLabel(account)}</Link>;
}

function Where({ item, accounts }: { item: UpcomingItem; accounts: Map<string, Account> }) {
  const account = accounts.get(item.account_id ?? '');
  if (item.kind === 'income') return <>Into <AccountLink account={account} /></>;
  if (item.kind === 'bill') return <>Charged to <AccountLink account={account} /></>;
  const owed = accounts.get(item.owed_account_id ?? '');
  return (
    <>
      {owed && <AccountLink account={owed} label={accountLabel({ name: owed.institution, mask: owed.mask })} />}
      {account && <> · paid from <AccountLink account={account} /></>}
    </>
  );
}

const TYPE = { income: 'Income', bill: 'Bill', card_payment: 'Card minimum', loan_payment: 'Loan payment' };

export function UpcomingList({ items, accounts, empty }: { items: UpcomingItem[]; accounts: Map<string, Account>; empty: string }) {
  if (items.length === 0) return <p className="px-5 py-8 text-center text-sm text-gray-500">{empty}</p>;
  return (
    <ul className="divide-y divide-gray-100">
      {items.map((item, i) => (
        <li key={i} className="flex items-start gap-4 px-5 py-3">
          <div className="w-12 shrink-0 text-center">
            <p className="text-xs text-gray-500">{day(item.date, { weekday: 'short' })}</p>
            <p className="text-sm font-medium text-gray-900">{day(item.date)}</p>
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-gray-900">{item.name}</p>
            <p className="text-xs text-gray-500"><Where item={item} accounts={accounts} /></p>
            <p className="mt-1.5 flex flex-wrap gap-1.5">
              <Badge>{TYPE[item.kind]}</Badge>
              {item.overdue && <Badge tone="danger"><MdWarningAmber aria-hidden />Overdue</Badge>}
              {item.paid && <Badge tone="success"><MdCheck aria-hidden />Minimum paid</Badge>}
            </p>
          </div>
          <div className="shrink-0 text-right">
            <p className="amount text-sm">{item.estimated && item.amount_cents !== null ? '~' : ''}{money(item.amount_cents)}</p>
            {item.statement_cents !== null && <p className="text-xs text-gray-500">of {money(item.statement_cents)} statement</p>}
          </div>
        </li>
      ))}
    </ul>
  );
}
