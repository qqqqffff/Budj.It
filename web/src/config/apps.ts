// The applications that share an Apollo SFS account, for the navbar's Apps menu
// (app_design_guidelines.md §6.1). Copied from Apollo SFS's
// frontend/src/config/apps.ts (SUB_APPS), with Apollo SFS itself first: keep
// the two in sync until the list is served from a shared GET /api/v1/apps.
export interface App {
  id: string;
  name: string;
  description: string;
  url: string;
}

export const APOLLO_URL = 'https://apollo-sfs.com';

/** This application's id in APPS. */
export const CURRENT_APP = 'budjit';

export const APPS: App[] = [
  { id: 'apollo-sfs', name: 'Apollo SFS', description: 'Encrypted file storage', url: APOLLO_URL },
  { id: 'budjit', name: 'Budj.It', description: 'Finance tracker & goals', url: 'https://budjit.apollo-sfs.com' },
];

/** Account settings live only in Apollo SFS (§6.3). */
export const ACCOUNT_URL = `${APOLLO_URL}/client/profile`;

/** Where premium is bought. */
export const PREMIUM_URL = `${APOLLO_URL}/premium`;
