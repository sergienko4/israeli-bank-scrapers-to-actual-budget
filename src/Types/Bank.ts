/**
 * Bank import target, per-bank credentials/config, and transaction shapes.
 */

/** Maps a scraped bank account to an Actual Budget account. */
export interface IBankTarget {
  actualAccountId: string;
  accountName?: string;      // optional friendly label shown in logs and notifications
  reconcile?: boolean | null; // true = reconcile the balance. Default: false (also for null)
  accounts: string[] | 'all';
}

export interface IBankConfig {
  // Common fields
  startDate?: string;   // Fixed date: "2026-02-15" (max 1 year back, not in the future)
  daysBack?: number;    // Relative: 14 = last 14 days (1-30; cannot combine with startDate)
  targets?: IBankTarget[];

  // Bank-specific credentials (different per bank)
  // Discount
  id?: string;
  password?: string;
  num?: string;

  // Hapoalim
  userCode?: string;

  // Leumi, Mizrahi, etc
  username?: string;

  // Yahav
  nationalID?: string;

  // Isracard, Amex
  card6Digits?: string;

  // OneZero, PayBox, Pepper
  email?: string;
  phoneNumber?: string;

  // Token-replay banks (OneZero, PayBox, Hapoalim, Yahav, Visa Cal, Isracard, Amex)
  otpLongTermToken?: string; // Optional seed; the importer stores and reuses tokens itself

  // 2FA settings (per bank)
  twoFactorAuth?: boolean | null;   // true = ask for the OTP. Default: false (also for null)
  twoFactorTimeout?: number | null; // OTP wait in seconds, 1-600. Default: 300 (also for null)

  [key: string]: unknown; // Allow other bank-specific fields
}

export interface IBankTransaction {
  identifier?: string | number;
  chargedAmount?: number;
  originalAmount?: number;
  date: Date | string;
  description?: string;
  memo?: string;
}

export interface ITransactionRecord {
  date: string;
  description: string;
  amount: number;
}
