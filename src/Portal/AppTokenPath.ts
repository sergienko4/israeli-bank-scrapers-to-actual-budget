/**
 * Resolves the app refresh-token registry path. `APP_TOKENS_PATH` overrides
 * the default so the file can live on any mounted volume.
 */

const DEFAULT_APP_TOKENS_PATH = '/app/data/app-tokens.json';

/**
 * Resolves the app-token registry path from `APP_TOKENS_PATH`, falling back to
 * the default Docker data path when the env var is unset or blank.
 * @returns The absolute app-tokens file path.
 */
export default function resolveAppTokensPath(): string {
  const override = process.env.APP_TOKENS_PATH?.trim();
  return override !== undefined && override.length > 0 ? override : DEFAULT_APP_TOKENS_PATH;
}
