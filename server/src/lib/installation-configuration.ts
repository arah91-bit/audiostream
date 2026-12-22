import { dirname, resolve } from 'node:path';
import type { ConfigurationDiagnostic, ConfigurationView, InstallationConnectionStatus } from '@audiostream/shared';

import { ConfigurationError } from './configuration-error.js';
import { InstallationDocuments, isObject, type ConfigurationFile, type DocumentChange } from './installation-documents.js';

export { ConfigurationError };
type Values = Record<string, string>;
const CONNECTION_CHECK_INTERVAL_MS = 5000;

// Keep known provider settings from the Audiobookshelf installation in their
// original files for rollback. They are never active or writable via the API.
const preservedFields = new Map<string, ConfigurationFile>([
  ['audiobookDbAgreementConfirmed', 'config.json'],
  ['audiobookDbContact', 'config.json'],
  ['hardcoverEnabled', 'config.json'],
  ['audnexusEnabled', 'config.json'],
  ['librivoxEnabled', 'config.json'],
  ['torboxApiKey', 'secrets.json'],
  ['audiobookDbApiKey', 'secrets.json'],
  ['hardcoverToken', 'secrets.json'],
  ['googleBooksApiKey', 'secrets.json'],
]);

export interface InstallationConnection {
  optional?: boolean;
  preserveIncomplete?: (active: Readonly<Values>, importedAbsUrl: string | undefined) => boolean;
  checkIntervalMs?: number;
  name: string;
  fields: readonly string[];
  check(settings: Readonly<Values>): Promise<void>;
}

export interface ConfigurationSetting {
  name: string;
  file?: ConfigurationFile;
  defaultValue?: string;
  restartRequired?: boolean;
  /** A validation error must describe the expected value without including the supplied value. */
  parse(value: unknown): string;
}

function fileFor(setting: ConfigurationSetting): ConfigurationFile {
  return setting.file ?? 'config.json';
}

class CandidateConnectionError extends ConfigurationError {
  constructor(
    failure: ConfigurationError,
    readonly connections: Record<string, InstallationConnectionStatus>,
  ) {
    super(failure.file, failure.setting, failure.message);
  }
}

async function probeConnection(
  connection: InstallationConnection,
  settings: Readonly<Values>,
): Promise<InstallationConnectionStatus> {
  try {
    await connection.check(settings);
    return { status: 'connected' };
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    return { status: 'unavailable', diagnostic: error.toJSON() };
  }
}

function parseHttpUrl(value: unknown): string {
  const input = typeof value === 'string' ? value.trim() : '';
  const url = /^https?:\/\/[^/\\]/i.test(input) ? URL.parse(input) : null;
  if (
    !url || (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username || url.password || url.search || url.hash || url.href.length > 2048
  ) {
    throw new Error('Enter an absolute HTTP or HTTPS URL up to 2048 characters, without credentials, a query, or a fragment.');
  }
  return url.href;
}

export const listenerUrlSetting: ConfigurationSetting = { name: 'listenerUrl', parse: parseHttpUrl };

export function connectionUrlSetting(name: string, defaultValue?: string): ConfigurationSetting {
  return { name, defaultValue, parse: (value) => parseHttpUrl(value).replace(/\/+$/, '') };
}

function documentFor(values: Values): string {
  return JSON.stringify(values, null, 2) + '\n';
}

export class InstallationConfiguration {
  private readonly documents: InstallationDocuments | undefined;
  private readonly files: ConfigurationFile[];
  private readonly settings: Map<string, ConfigurationSetting>;
  private readonly defaults: Values;
  private active: Values;
  private importedAbsUrl: string | undefined;
  private startup: Values | undefined;
  private persisted: Values = {};
  private diagnostic: ConfigurationView['diagnostic'] = null;
  private candidateConnections: ConfigurationView['candidateConnections'];
  private lastRead: string | undefined;
  private rejectedSource: { signature: string; retryAt: number } | undefined;
  private readonly nextHealthCheckAt = new Map<string, number>();
  private pending = Promise.resolve();
  private busy = false;
  private closed = false;
  private readonly statuses = new Map<string, InstallationConnectionStatus>();
  private readonly subscribers = new Set<(settings: Readonly<Values>) => void>();
  private readonly timer: NodeJS.Timeout | undefined;

  constructor(
    dbPath: string,
    settings: readonly ConfigurationSetting[],
    private readonly onRejected: (diagnostic: ConfigurationDiagnostic) => void,
    private readonly validate: (settings: Readonly<Values>) => void = () => {},
    private readonly connections: readonly InstallationConnection[] = [],
    initialSettings: Readonly<Values> = {},
    private readonly onRestartRequired: (settings: string[]) => void = () => {},
  ) {
    this.files = [...new Set(settings.map(fileFor))];
    this.documents = dbPath === ':memory:' ? undefined : new InstallationDocuments(dirname(resolve(dbPath)), this.files);
    this.settings = new Map(settings.map((setting) => [setting.name, setting]));
    this.defaults = Object.fromEntries(
      settings.filter((setting) => setting.defaultValue !== undefined)
        .map((setting) => [setting.name, setting.defaultValue!]),
    );
    this.active = { ...this.defaults };
    if (this.documents) {
      this.restoreCheckpoint(this.documents, initialSettings);
      this.busy = true;
      this.pending = this.reload().finally(() => { this.busy = false; });
      this.timer = setInterval(() => {
        if (!this.busy) void this.enqueue(async () => {
          await Promise.all([this.reload(), this.monitorConnections()]);
        });
      }, 1000).unref();
    }
  }

  private filename(file: ConfigurationFile): string {
    return this.documents?.filename(file) ?? file;
  }

  private parseEntries(input: unknown, file?: ConfigurationFile, path?: string): Values {
    if (!isObject(input)) {
      throw new ConfigurationError(path ?? this.filename(file ?? 'config.json'), '(document)', 'Expected a JSON object.');
    }
    return Object.fromEntries(Object.entries(input).map(([name, value]) => {
      const setting = this.settings.get(name);
      const originalFile = preservedFields.get(name);
      if (!setting && path && originalFile && (!file || file === originalFile) && typeof value === 'string') {
        return [name, value];
      }
      if (!setting || (file && fileFor(setting) !== file)) {
        throw new ConfigurationError(path ?? this.filename(file ?? 'config.json'), name, 'This setting does not belong in this file.');
      }
      try {
        return [name, setting.parse(value)];
      } catch (error) {
        throw new ConfigurationError(path ?? this.filename(fileFor(setting)), name, (error as Error).message);
      }
    }));
  }

  private parseDocument(raw: string, file: ConfigurationFile, path: string): Values {
    let input: unknown;
    try {
      input = JSON.parse(raw);
    } catch {
      throw new ConfigurationError(path, '(document)', 'Invalid JSON. Check the syntax and save the file again.');
    }
    return this.parseEntries(input, file, path);
  }

  private valuesFor(file: ConfigurationFile, values: Values): Values {
    return Object.fromEntries(Object.entries(values).filter(([name]) => {
      const setting = this.settings.get(name);
      return (setting ? fileFor(setting) : preservedFields.get(name)) === file;
    }));
  }

  private activeSettings(values: Values): Values {
    const settings = { ...this.defaults };
    for (const [name, value] of Object.entries(values)) {
      if (this.settings.has(name)) settings[name] = value;
    }
    return settings;
  }

  private restoreCheckpoint(documents: InstallationDocuments, initialSettings: Readonly<Values>): void {
    try {
      const envelope = documents.readCheckpoint();
      if (envelope) {
        const saved = this.parseEntries(envelope.values, undefined, documents.checkpoint);
        if (envelope.importedAbsUrl !== undefined) {
          this.importedAbsUrl = this.parseEntries({ absUrl: envelope.importedAbsUrl }, undefined, documents.checkpoint).absUrl;
        }
        this.apply(saved);
        documents.resume({ ...envelope, values: saved, importedAbsUrl: this.importedAbsUrl });
        return;
      }

      // Earlier releases stored independent per-file checkpoints.
      const saved: Values = {};
      const sources = documents.sources();
      let hasSavedConfiguration = sources.some(({ raw }) => raw !== undefined);
      for (const file of this.files) {
        const { path, raw: legacy } = documents.legacyCheckpoint(file);
        if (legacy !== undefined) {
          hasSavedConfiguration = true;
          Object.assign(saved, this.parseDocument(legacy, file, path));
        }
      }
      if (!hasSavedConfiguration) {
        Object.assign(saved, this.parseEntries(initialSettings));
        this.importedAbsUrl = saved.absUrl;
      }
      const bootstrapSecret = this.defaults.sessionSecret;
      if (bootstrapSecret) saved.sessionSecret ??= bootstrapSecret;
      this.apply(saved);
      const changes: DocumentChange[] = [];
      for (const { file, raw: before } of sources) {
        const values = this.valuesFor(file, saved);
        if (!Object.keys(values).length) continue;
        let supplied: Values;
        try {
          supplied = before === undefined ? {} : this.parseDocument(before, file, this.filename(file));
        } catch (error) {
          this.reject(error);
          continue;
        }
        if (Object.keys(values).every((name) => Object.hasOwn(supplied, name))) continue;
        changes.push({ file, before, after: documentFor({ ...values, ...supplied }) });
      }
      if (changes.length) {
        // A restart must complete the first import from the captured values even
        // if the old environment has already been removed.
        const checkpoint = { values: saved, pending: changes, bootstrap: true as const, importedAbsUrl: this.importedAbsUrl };
        documents.writeCheckpoint(checkpoint);
        documents.resume(checkpoint);
      } else {
        documents.writeCheckpoint({ values: saved, importedAbsUrl: this.importedAbsUrl });
      }
    } catch (error) {
      this.reject(error);
    }
  }

  private apply(persisted: Values): void {
    const previous = this.active;
    const restartBefore = this.restartRequired();
    this.persisted = persisted;
    this.active = this.activeSettings(persisted);
    if ([...this.settings.keys()].some((name) => previous[name] !== this.active[name])) {
      for (const subscriber of this.subscribers) subscriber(this.active);
      const restartAfter = this.restartRequired();
      if (restartAfter.length && restartBefore.join() !== restartAfter.join()) this.onRestartRequired(restartAfter);
    }
  }

  private reject(error: unknown): void {
    if (!(error instanceof ConfigurationError)) throw error;
    const diagnostic = error.toJSON();
    if (error instanceof CandidateConnectionError) {
      for (const [name, result] of Object.entries(error.connections)) {
        if (result.status === 'unavailable' && JSON.stringify(this.candidateConnections?.[name]) !== JSON.stringify(result)) {
          this.onRejected(result.diagnostic);
        }
      }
      this.candidateConnections = error.connections;
    } else {
      if (JSON.stringify(diagnostic) !== JSON.stringify(this.diagnostic)) this.onRejected(diagnostic);
      this.candidateConnections = undefined;
    }
    this.diagnostic = diagnostic;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const task = this.pending.then(async () => {
      this.busy = true;
      try {
        return await work();
      } finally {
        this.busy = false;
      }
    });
    this.pending = task.then(() => {}, () => {});
    return task;
  }

  private isConfigured(connection: InstallationConnection, settings: Readonly<Values>): boolean {
    return connection.fields.every((field) => Boolean(settings[field]));
  }

  private async checkCandidate(candidate: Values): Promise<InstallationConnection[]> {
    const settings = this.activeSettings(candidate);
    this.validate(settings);
    for (const connection of this.connections) {
      const changed = connection.fields.some((field) => settings[field] !== this.active[field]);
      if (connection.optional || !changed || (
        !this.isConfigured(connection, this.active) &&
        !connection.preserveIncomplete?.(this.active, this.importedAbsUrl)
      )) continue;
      const missing = connection.fields.find((field) => !settings[field]);
      if (missing) {
        const file = fileFor(this.settings.get(missing)!);
        throw new ConfigurationError(this.filename(file), missing, 'This setting is required for the configured connection.');
      }
    }
    const changed = this.connections.filter((connection) =>
      this.isConfigured(connection, settings) &&
      connection.fields.some((field) => settings[field] !== this.active[field]),
    );
    const results = await Promise.all(changed.map(async (connection) =>
      [connection.name, await probeConnection(connection, settings)] as const
    ));
    const failure = results.find(([, result]) => result.status === 'unavailable')?.[1];
    if (failure?.status === 'unavailable') {
      const { file, setting, message } = failure.diagnostic;
      throw new CandidateConnectionError(new ConfigurationError(file, setting, message), Object.fromEntries(results));
    }
    return changed;
  }

  private accept(candidate: Values, checked: InstallationConnection[]): void {
    this.apply(candidate);
    this.diagnostic = null;
    this.candidateConnections = undefined;
    for (const connection of this.connections) {
      if (!this.isConfigured(connection, this.active)) this.statuses.delete(connection.name);
    }
    for (const connection of checked) {
      this.statuses.set(connection.name, { status: 'connected' });
      this.scheduleHealthCheck(connection);
    }
  }

  private scheduleHealthCheck(connection: InstallationConnection): void {
    this.nextHealthCheckAt.set(connection.name, Date.now() + (connection.checkIntervalMs ?? CONNECTION_CHECK_INTERVAL_MS));
  }

  private async monitorConnections(): Promise<void> {
    const active = this.active;
    await Promise.all(this.connections.map(async (connection) => {
      if (!this.isConfigured(connection, active) || Date.now() < (this.nextHealthCheckAt.get(connection.name) ?? 0)) return;
      this.scheduleHealthCheck(connection);
      const outcome = await probeConnection(connection, active);
      if (this.closed || connection.fields.some((field) => active[field] !== this.active[field])) return;
      const previous = this.statuses.get(connection.name);
      if (outcome.status === 'unavailable' && JSON.stringify(previous) !== JSON.stringify(outcome)) {
        this.onRejected(outcome.diagnostic);
      }
      this.statuses.set(connection.name, outcome);
    }));
  }

  private async reload(): Promise<void> {
    const documents = this.documents;
    if (this.closed || !documents) return;
    try {
      const sources = documents.sources();
      const signature = JSON.stringify(sources);
      if (signature === this.lastRead) {
        this.diagnostic = null;
        this.candidateConnections = undefined;
        return;
      }
      if (this.rejectedSource?.signature === signature && Date.now() < this.rejectedSource.retryAt) return;

      const candidate: Values = {};
      for (const { file, raw } of sources) {
        const path = this.filename(file);
        if (raw !== undefined) {
          Object.assign(candidate, this.parseDocument(raw, file, path));
        } else if (Object.keys(this.valuesFor(file, this.persisted)).length) {
          throw new ConfigurationError(path, '(file)', 'The configuration file is missing. Restore it to apply edits.');
        }
      }

      // The generated bootstrap key remains available if a secrets edit omits it.
      if (this.persisted.sessionSecret) candidate.sessionSecret ??= this.persisted.sessionSecret;
      let checked: InstallationConnection[];
      try {
        checked = await this.checkCandidate(candidate);
      } catch (error) {
        if (!this.closed && signature === JSON.stringify(documents.sources())) {
          this.rejectedSource = { signature, retryAt: Date.now() + CONNECTION_CHECK_INTERVAL_MS };
          this.reject(error);
        }
        return;
      }
      if (this.closed || signature !== JSON.stringify(documents.sources())) return;
      if (JSON.stringify(candidate) !== JSON.stringify(this.persisted) || !documents.hasCheckpoint()) {
        documents.writeCheckpoint({ values: candidate, importedAbsUrl: this.importedAbsUrl });
      }
      this.lastRead = signature;
      this.accept(candidate, checked);
    } catch (error) {
      this.reject(error);
    }
  }

  async initialize(): Promise<void> {
    await this.pending;
    this.startup = this.active;
  }

  private restartRequired(): string[] {
    const startup = this.startup;
    return startup ? [...this.settings.values()].filter((setting) =>
      setting.restartRequired && startup[setting.name] !== this.active[setting.name],
    ).map(({ name }) => name) : [];
  }

  snapshot(): Readonly<Values> {
    return this.active;
  }

  legacyAbsUrl(): string | undefined {
    return this.importedAbsUrl;
  }

  subscribe(listener: (settings: Readonly<Values>) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.subscribers.clear();
  }

  view(): ConfigurationView {
    const settings: Values = {};
    const secretsConfigured: Record<string, boolean> = {};
    for (const setting of this.settings.values()) {
      if (fileFor(setting) === 'secrets.json') secretsConfigured[setting.name] = Boolean(this.active[setting.name]);
      else settings[setting.name] = this.active[setting.name] ?? '';
    }
    const connections = Object.fromEntries<InstallationConnectionStatus>(this.connections.map((connection) => [
      connection.name,
      this.statuses.get(connection.name) ?? {
        status: this.isConfigured(connection, this.active) ? 'checking' : 'unconfigured',
      },
    ]));
    const ready = this.connections.filter(({ optional }) => !optional)
      .every(({ name }) => connections[name].status === 'connected');
    return {
      ready,
      restartRequired: this.restartRequired(),
      settings,
      secretsConfigured,
      diagnostic: this.diagnostic,
      connections,
      candidateConnections: this.candidateConnections,
    };
  }

  update(input: unknown): Promise<void> {
    return this.enqueue(async () => {
      const documents = this.documents;
      if (documents) await this.reload();
      const patch = this.parseEntries(input);
      const candidate = { ...this.persisted, ...patch };
      const before = documents?.sources() ?? [];
      const signature = JSON.stringify(before);
      const checked = await this.checkCandidate(candidate);
      if (documents) {
        if (signature !== JSON.stringify(documents.sources())) {
          throw new ConfigurationError(this.filename('config.json'), '(file)', 'Configuration files changed during the check. Save again.');
        }
        const modifiedFiles = new Set(Object.keys(patch).map((name) => fileFor(this.settings.get(name)!)));
        const changes = before.filter(({ file }) => modifiedFiles.has(file)).map(({ file, raw }) => ({
          file,
          before: raw,
          after: documentFor(this.valuesFor(file, candidate)),
        }));
        documents.commit(
          { values: this.persisted, importedAbsUrl: this.importedAbsUrl },
          { values: candidate, importedAbsUrl: this.importedAbsUrl },
          changes,
        );
        this.lastRead = undefined;
        this.rejectedSource = undefined;
      }
      this.accept(candidate, checked);
      if (documents) await this.reload();
    });
  }
}
