import pg from 'pg';
import { Configuration, CountryCode, PlaidApi, PlaidEnvironments, Products } from 'plaid/legacy';
import type { PlaidConfig } from '../config.js';
import type { Environment } from '../db.js';

/** The Plaid calls we use; tests substitute a fake. */
export type Plaid = Pick<
  PlaidApi,
  | 'linkTokenCreate' | 'itemPublicTokenExchange' | 'itemGet' | 'itemRemove' | 'itemAccessTokenInvalidate'
  | 'accountsGet' | 'accountsBalanceGet' | 'liabilitiesGet' | 'investmentsHoldingsGet'
  | 'transactionsGet' | 'transactionsRecurringGet' | 'transactionsRefresh'
  | 'institutionsSearch' | 'webhookVerificationKeyGet'
>;

/** A client for each configured environment. */
export type Plaids = Partial<Record<Environment, Plaid>>;

export function createPlaids(config: { plaid?: PlaidConfig; otherPlaid?: PlaidConfig }): Plaids {
  const plaids: Plaids = {};
  for (const c of [config.plaid, config.otherPlaid]) if (c) plaids[c.env] = createPlaid(c);
  return plaids;
}

export function createPlaid(config: PlaidConfig): Plaid {
  return new PlaidApi(
    new Configuration({
      basePath: PlaidEnvironments[config.env],
      baseOptions: {
        headers: { 'PLAID-CLIENT-ID': config.clientId, 'PLAID-SECRET': config.secret },
        timeout: 60_000,
      },
    }),
  );
}

/** Plaid's error_code, or undefined for network failures and non-Plaid errors. */
export function plaidErrorCode(err: unknown): string | undefined {
  return (err as { response?: { data?: { error_code?: string } } })?.response?.data?.error_code;
}

/** The user withdrew access at Plaid or the bank. ITEM_NOT_FOUND is what the Plaid Portal's removal leaves. */
export const accessWithdrawn = (code: string | undefined): boolean =>
  code === 'USER_PERMISSION_REVOKED' || code === 'ITEM_NOT_FOUND';

/**
 * Safe to log: the raw error holds our secret and the access token in its
 * request config, and a Postgres message can quote the value it refused.
 */
export function describePlaidError(err: unknown): string {
  const data = (err as { response?: { data?: { error_code?: string; request_id?: string } } })?.response?.data;
  if (data?.error_code) return `${data.error_code} (request ${data.request_id ?? '?'})`;
  if (err instanceof pg.DatabaseError) return `database error ${err.code} (${err.table ?? '?'}, ${err.constraint ?? '?'})`;
  return (err as Error)?.message ?? 'unknown error';
}

/**
 * What to ask for, per kind of connection. Plaid hides any institution lacking a
 * product in `products`, so a loan servicer (no transactions) needs its own list.
 */
export type LinkKind = 'bank' | 'loan' | 'brokerage';
type ProductLists = Partial<Record<'products' | 'required_if_supported_products' | 'optional_products', Products[]>>;
export const LINK_KINDS: Record<LinkKind, ProductLists> = {
  bank: {
    products: [Products.Transactions],
    required_if_supported_products: [Products.Liabilities],
    optional_products: [Products.Investments],
  },
  loan: { products: [Products.Liabilities] },
  brokerage: {
    products: [Products.Investments],
    optional_products: [Products.Transactions, Products.Liabilities],
  },
};

/**
 * How much Plaid collects when a bank is linked. It cannot be raised later, so it
 * is the most Budj.It ever keeps; only 90 days are fetched until someone asks for more.
 */
export const HISTORY_DAYS = 365;
export const COUNTRIES = [CountryCode.Us];
