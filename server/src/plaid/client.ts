import { Configuration, CountryCode, PlaidApi, PlaidEnvironments, Products } from 'plaid/legacy';
import type { PlaidConfig } from '../config.js';

/** The Plaid calls we use; tests substitute a fake. */
export type Plaid = Pick<
  PlaidApi,
  | 'linkTokenCreate' | 'itemPublicTokenExchange' | 'itemRemove'
  | 'accountsGet' | 'accountsBalanceGet' | 'liabilitiesGet' | 'investmentsHoldingsGet'
  | 'transactionsSync' | 'transactionsRecurringGet' | 'transactionsRefresh'
  | 'institutionsSearch' | 'webhookVerificationKeyGet'
>;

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

/** Safe to log: the raw error holds our secret and the access token in its request config. */
export function describePlaidError(err: unknown): string {
  const data = (err as { response?: { data?: { error_code?: string; request_id?: string } } })?.response?.data;
  if (data?.error_code) return `${data.error_code} (request ${data.request_id ?? '?'})`;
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

/** Fixed for an Item's lifetime once linked, so take Plaid's maximum. */
export const HISTORY_DAYS = 730;
export const COUNTRIES = [CountryCode.Us];
