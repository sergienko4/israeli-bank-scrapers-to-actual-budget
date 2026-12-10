/**
 * Builds the options for the Actual Budget API's init call, with the API's
 * console logging off.
 *
 * <p>`@actual-app/api` logs at info level unless init receives
 * `verbose: false`, and its reconcile step then prints every imported
 * transaction (payee text, amount, date, notes and account name) to stdout,
 * which is the container's log. Every connection builds its options here so
 * that none of them leaves the setting out. The API's warnings and errors
 * still print.
 */

/** Settings for a budget the API opens from its data directory only. */
export interface ILocalConnection {
  /** Directory where the API keeps budget files. */
  readonly dataDir: string;
  /** Absent: a local budget has no server. */
  readonly serverURL?: undefined;
  /** Absent: a local budget has no server password. */
  readonly password?: undefined;
}

/** Settings for a budget the API also syncs with an Actual server. */
export interface IServerConnection {
  /** Directory where the API keeps budget files. */
  readonly dataDir: string;
  /** URL of the Actual Budget server. */
  readonly serverURL: string;
  /** Actual Budget server password. */
  readonly password: string;
}

/** What the API's init call receives: a connection with its logging off. */
export type ActualInitOptions = (ILocalConnection | IServerConnection) & {
  readonly verbose: false;
};

/**
 * Adds `verbose: false` to a connection's settings, replacing any value they carry.
 * @param connection - The data directory, plus the server URL and password in server mode.
 * @returns The same settings, with the API's info and debug logging off.
 */
export default function quietInitOptions<T extends ILocalConnection | IServerConnection>(
  connection: T
): Omit<T, 'verbose'> & { readonly verbose: false } {
  return { ...connection, verbose: false };
}
