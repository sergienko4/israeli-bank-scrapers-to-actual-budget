/**
 * Configuration loader
 * Follows Single Responsibility Principle: Only handles configuration loading
 */

import { dirname, join } from 'node:path';

import { ConfigurationError } from '../Errors/ErrorTypes.js';
import { getLogger } from '../Logger/Index.js';
import type {
  IImporterConfig, Procedure} from '../Types/Index.js';
import { fail, isFail, isSuccess, succeed } from '../Types/Index.js';
import {
validateActualConfig, validateBank,
validateDataDirContainment, validateServerUrl} from './ConfigLoaderValidator.js';
import { DEFAULT_CONFIG_PATH } from './ConfigPath.js';
import registerConfigSecrets from './ConfigSecretValues.js';
import deepMerge from './Loaders/ConfigMerger.js';
import loadFromEnvironment from './Loaders/EnvLoader.js';
import readJsonFile from './Loaders/JsonFileReader.js';
import readOneSave, { type IConfigPair } from './SaveMarker.js';
import OPTIONAL_SECTION_VALIDATORS from './Validators/OptionalSectionValidators.js';

export interface IConfigLoader {
  load(): Procedure<IImporterConfig>;
}


/** Loads IImporterConfig from config.json, credentials.json, or environment variables. */
export class ConfigLoader implements IConfigLoader {
  private readonly _configPath: string;

  /**
   * Creates a ConfigLoader pointing at the given config file path.
   * @param configPath - Absolute path to config.json; defaults to DEFAULT_CONFIG_PATH.
   */
  constructor(configPath = DEFAULT_CONFIG_PATH) {
    this._configPath = configPath;
  }

  /**
   * Loads, merges, and validates the full importer configuration.
   * @returns Procedure containing the validated IImporterConfig or a failure message.
   */
  public load(): Procedure<IImporterConfig> {
    const merged = this.mergeWithEnvOverrides();
    if (isFail(merged)) return merged;
    return ConfigLoader.validate(merged.data);
  }

  /**
   * Loads and merges config without running validation — used by --validate mode.
   * @returns Procedure containing the merged IImporterConfig or a failure message.
   */
  public loadRaw(): Procedure<IImporterConfig> {
    return this.mergeWithEnvOverrides();
  }

  /**
   * Loads and merges the on-disk config (config.json + credentials.json) WITHOUT
   * applying runtime environment overrides, so an ephemeral variable such as
   * `PROXY_SERVER` is never folded in and then baked into the file. The portal
   * store — which edits this config and writes it back — uses this so a runtime
   * override can never be silently persisted over the operator's real config.
   * @returns Procedure containing the file-merged IImporterConfig or a failure.
   */
  public loadWithoutEnvOverrides(): Procedure<IImporterConfig> {
    return this.mergeFileOrEnv();
  }

  /**
   * Merges the on-disk (or env-only) config and folds in runtime environment
   * overrides, so {@link load} and {@link loadRaw} share one override path and
   * cannot drift. A file/config failure is returned unchanged.
   * @returns Procedure with the env-overridden config, or a merge failure.
   */
  private mergeWithEnvOverrides(): Procedure<IImporterConfig> {
    const merged = this.mergeFileOrEnv();
    if (isFail(merged)) return merged;
    ConfigLoader.applyEnvOverrides(merged.data);
    return merged;
  }

  /**
   * Loads config.json (+ credentials.json), falling back to environment-only
   * config when no config file exists, and registers the secret values it
   * holds with the value masker. A parse/config error is returned as-is;
   * a missing file is not an error (environment config is used instead).
   * @returns Procedure with the merged config, or a file parse/config failure.
   */
  private mergeFileOrEnv(): Procedure<IImporterConfig> {
    const merged = this.readFileOrEnv();
    if (isSuccess(merged)) registerConfigSecrets(merged.data);
    return merged;
  }

  /**
   * Reads config.json (+ credentials.json), or the environment when no file exists.
   * @returns Procedure with the merged config, or a file parse/config failure.
   */
  private readFileOrEnv(): Procedure<IImporterConfig> {
    const fileResult = this.loadFromFile();
    if (isFail(fileResult) && fileResult.status !== 'not-found') return fileResult;
    if (!isFail(fileResult)) return fileResult;
    const envConfig = loadFromEnvironment();
    return succeed(envConfig);
  }

  /**
   * Applies environment-variable overrides onto an already-loaded config.
   * @param config - The config object to mutate with env-var values.
   */
  private static applyEnvOverrides(config: IImporterConfig): void {
    if (process.env.PROXY_SERVER) config.proxy = { server: process.env.PROXY_SERVER };
  }

  /**
   * Attempts to load configuration from config.json (and optional credentials.json).
   * A pair left by an interrupted save, one file from each of two saves, is
   * refused rather than merged.
   * @returns Procedure containing the parsed IImporterConfig, or failure if absent/unreadable.
   */
  private loadFromFile(): Procedure<IImporterConfig> {
    try {
      const read = readOneSave(() => this.readPair());
      if (!read.success) return ConfigLoader.configNotFound();
      const pair = read.data;
      const merged = pair.credentials
        ? deepMerge(pair.config, pair.credentials) : pair.config;
      return succeed(merged);
    } catch (error: unknown) {
      if (error instanceof ConfigurationError) {
        return fail(error.message, { error, status: 'config-error' });
      }
      getLogger().warn(`⚠️  Failed to parse ${this._configPath}`);
      return fail(`Failed to parse ${this._configPath}`, { status: 'parse-error' });
    }
  }

  /**
   * Reports that there is no config.json, so the environment is used instead.
   * @returns The not-found failure the caller falls back on.
   */
  private static configNotFound(): Procedure<IImporterConfig> {
    getLogger().info('📄 config.json not found, using environment variables');
    return fail('config.json not found', { status: 'not-found' });
  }

  /**
   * Reads config.json and, when there is one, the credentials.json beside it.
   * Only a missing file counts as absent; any other read failure throws.
   * @returns Both files as parsed, or a failure when there is no config.json.
   */
  private readPair(): Procedure<IConfigPair> {
    const config = readJsonFile(this._configPath);
    if (!config.success) return config;
    getLogger().info('📄 Loading configuration from config.json');
    const credResult = this.loadCredentials();
    const credentials = credResult.success ? credResult.data : undefined;
    return succeed({ config: config.data, credentials });
  }

  /**
   * Loads a separate credentials.json from the same directory as config.json.
   * @returns The parsed credentials, or a failure when there is no such file.
   */
  private loadCredentials(): Procedure<IImporterConfig> {
    const configDir = dirname(this._configPath);
    const credPath = join(configDir, 'credentials.json');
    const credentials = readJsonFile(credPath);
    if (credentials.success) getLogger().info('🔑 Loading credentials from credentials.json');
    return credentials;
  }

  // ─── Validation ───

  /**
   * Boot-gate validation seam: enforces the exact "is this config bootable?"
   * rules the importer applies at startup, without file loading. The portal
   * write-gate calls this so a saved config can never pass the portal yet make
   * the importer exit(1). Delegates to the loader's own private validation, the
   * same check the loader runs after merging files, so the two cannot drift.
   * @param config - The merged IImporterConfig to validate.
   * @returns Procedure with the validated config, or a config-error failure.
   */
  public static validateBootable(config: IImporterConfig): Procedure<IImporterConfig> {
    return ConfigLoader.validate(config);
  }

  /**
   * Validates the fully merged config, returning a Procedure with the config or failure.
   * @param config - The merged IImporterConfig to validate.
   * @returns Procedure containing the validated config on success, or failure message.
   */
  private static validate(config: IImporterConfig): Procedure<IImporterConfig> {
    const actualResult = validateActualConfig(config);
    if (isFail(actualResult)) return fail(actualResult.message, { status: 'config-error' });
    const dataDirResult = ConfigLoader.validateConfiguredDataDir(config);
    if (isFail(dataDirResult)) return dataDirResult;
    const urlResult = validateServerUrl(config.actual.init.serverURL);
    if (isFail(urlResult)) return fail(urlResult.message, { status: 'config-error' });
    if (Object.keys(config.banks).length === 0) {
      return fail(
        'No bank credentials configured. Please set environment variables or use config.json',
        { status: 'config-error' }
      );
    }
    const bankValidation = ConfigLoader.validateAllBanks(config);
    if (isFail(bankValidation)) return bankValidation;
    const optionalResult = ConfigLoader.validateOptionalSections(config);
    if (isFail(optionalResult)) return optionalResult;
    return succeed(config);
  }

  /**
   * Defaults an omitted data directory and validates its containment.
   * @param config - The merged IImporterConfig whose dataDir to default.
   * @returns Procedure success when contained, else a config-error failure.
   */
  private static validateConfiguredDataDir(config: IImporterConfig): Procedure<{ valid: true }> {
    const rawDataDir = config.actual.init.dataDir;
    const dataDir = typeof rawDataDir === 'string' && rawDataDir.trim() ? rawDataDir : './data';
    const result = validateDataDirContainment(dataDir);
    if (isFail(result)) return fail(result.message, { status: 'config-error' });
    config.actual.init.dataDir = result.data.resolved;
    return succeed({ valid: true as const });
  }

  /**
   * Validates all bank entries in the config.
   * @param config - The IImporterConfig whose banks to validate.
   * @returns Procedure success or first bank validation failure.
   */
  private static validateAllBanks(config: IImporterConfig): Procedure<{ valid: true }> {
    for (const [bankName, bankConfig] of Object.entries(config.banks)) {
      const bankResult = validateBank(bankName, bankConfig);
      if (isFail(bankResult)) return fail(bankResult.message, { status: 'config-error' });
    }
    return succeed({ valid: true as const });
  }

  /**
   * Validates optional config sections (notifications, spending watch, proxy).
   *
   * Iterates {@link OPTIONAL_SECTION_VALIDATORS} instead of an if-chain so
   * adding a new optional section does not modify this dispatcher.
   *
   * @param config - The IImporterConfig whose optional sections to validate.
   * @returns Procedure success or first section failure (wrapped as config-error).
   */
  private static validateOptionalSections(config: IImporterConfig): Procedure<{ valid: true }> {
    for (const section of OPTIONAL_SECTION_VALIDATORS) {
      if (!section.applies(config)) continue;
      const result = section.validate(config);
      if (isFail(result)) return fail(result.message, { status: 'config-error' });
    }
    return succeed({ valid: true as const });
  }

}
