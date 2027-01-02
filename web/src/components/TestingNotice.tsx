import { PREMIUM_URL } from '../config/apps';
import { dateOf } from '../format';
import { Banner } from './ui';

/** For people without premium, whom the server lets in only because there are no real banks yet. */
export function SandboxNotice() {
  return (
    <div className="mb-6">
      <Banner tone="info">You are using Budj.It’s sandbox without a subscription. Once testing ends, it needs Apollo SFS premium.</Banner>
    </div>
  );
}

/** For accounts made while Budj.It was being tested, which nobody has paid for yet. */
export function TestingNotice({ until }: { until: string | null }) {
  return (
    <div className="mb-6">
      {until
        ? <Banner>
          Your account was made while Budj.It was being tested. Subscribe by {dateOf(until)} to keep using it.{' '}
          <a href={PREMIUM_URL} className="font-medium underline">Subscribe in Apollo SFS</a>
        </Banner>
        : <Banner tone="info">
          This is a testing account. Once Budj.It leaves testing you have 7 days before it needs a real subscription, and your test data does not move with you.
        </Banner>}
    </div>
  );
}
