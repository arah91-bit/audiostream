import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ConfigurationDiagnostic, ConfigurationView, InstallationConnectionStatus } from '@audiostream/shared';

type ConfigurationFile = 'config.json' | 'secrets.json';
type Values = Record<string, string>;
const CONNECTION_CHECK_INTERVAL_MS = 5000;

export interface InstallationConnection {
  optional?: boolean;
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

export class ConfigurationError extends Error {
  constructor(
    readonly file: string,
    readonly setting: string,
    message: string,
  ) {
    super(message);
  }

  toJSON(): ConfigurationDiagnostic {
    return { file: this.file, setting: this.setting, message: this.message };
  }
}

class CandidateConnectionError extends ConfigurationError {
  constructor(
    failure: ConfigurationError,
    readonly connections: Record<string, InstallationConnectionStatus>,
  ) {
    super(failure.file, failure.setting, failure.message);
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

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new ConfigurationError(path, '(file)', 'AudioStream could not read this file.');
  }
}

function writeDocument(path: string, raw: string, mode: number): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, raw, { flag: 'wx', mode });
    renameSync(temporary, path);
  } catch {
    rmSync(temporary, { force: true });
    throw new ConfigurationError(path, '(file)', 'AudioStream could not save this file.');
  }
}

function documentFor(values: Values): string {
  return JSON.stringify(values, null, 2) + '\n';
}

type DocumentChange = { file: ConfigurationFile; before?: string; after: string };

function isDocumentChange(input: unknown): input is DocumentChange {
  return isObject(input) &&
    (input.file === 'config.json' || input.file === 'secrets.json') &&
    (input.before === undefined || typeof input.before === 'string') &&
    typeof input.after === 'string';
}

export class InstallationConfiguration {
  private readonly directory: string | undefined;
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
    this.directory = dbPath === ':memory:' ? undefined : dirname(resolve(dbPath));
    this.files = [...new Set(settings.map(fileFor))];
    this.settings = new Map(settings.map((setting) => [setting.name, setting]));
    this.defaults = Object.fromEntries(
      settings.filter((setting) => setting.defaultValue !== undefined)
        .map((setting) => [setting.name, setting.defaultValue!]),
    );
    this.active = { ...this.defaults };
    if (this.directory) {
      this.restoreCheckpoint(initialSettings);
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
    return this.directory ? resolve(this.directory, file) : file;
  }

  private parseEntries(input: unknown, file?: ConfigurationFile, path?: string): Values {
    if (!isObject(input)) {
      throw new ConfigurationError(path ?? this.filename(file ?? 'config.json'), '(document)', 'Expected a JSON object.');
    }
    return Object.fromEntries(Object.entries(input).map(([name, value]) => {
      const setting = this.settings.get(name);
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
    return Object.fromEntries(Object.entries(values).filter(([name]) => fileFor(this.settings.get(name)!) === file));
  }

  private get checkpoint(): string {
    return resolve(this.directory!, '.installation.last-valid.json');
  }

  private writeCheckpoint(values: Values, pending?: DocumentChange[], bootstrap?: true): void {
    const raw = JSON.stringify({ values, pending, bootstrap, importedAbsUrl: this.importedAbsUrl }, null, 2) + '\n';
    writeDocument(this.checkpoint, raw, 0o600);
  }

  private writeSource(file: ConfigurationFile, raw: string): void {
    writeDocument(this.filename(file), raw, file === 'secrets.json' ? 0o600 : 0o644);
  }

  private rollbackDocuments(changes: DocumentChange[]): void {
    for (const { file, before, after } of changes) {
      const path = this.filename(file);
      if (readFile(path) !== after) continue;
      if (before === undefined) rmSync(path);
      else this.writeSource(file, before);
    }
  }

  private finishBootstrap(changes: DocumentChange[]): void {
    for (const { file, before, after } of changes) {
      if (readFile(this.filename(file)) === before) this.writeSource(file, after);
    }
  }

  private restoreCheckpoint(initialSettings: Readonly<Values>): void {
    try {
      const raw = readFile(this.checkpoint);
      if (raw !== undefined) {
        let envelope: { values: unknown; pending?: DocumentChange[]; bootstrap?: true; importedAbsUrl?: unknown };
        try {
          envelope = JSON.parse(raw);
          if (!isObject(envelope) || (envelope.pending !== undefined &&
            (!Array.isArray(envelope.pending) || !envelope.pending.every(isDocumentChange))) ||
            (envelope.bootstrap !== undefined && (envelope.bootstrap !== true || !envelope.pending))) {
            throw new Error();
          }
        } catch {
          throw new ConfigurationError(this.checkpoint, '(document)', 'The last valid configuration checkpoint could not be read.');
        }
        const saved = this.parseEntries(envelope.values, undefined, this.checkpoint);
        if (envelope.importedAbsUrl !== undefined) {
          this.importedAbsUrl = this.parseEntries({ absUrl: envelope.importedAbsUrl }, undefined, this.checkpoint).absUrl;
        }
        this.apply(saved);
        if (envelope.pending) {
          if (envelope.bootstrap) this.finishBootstrap(envelope.pending);
          else this.rollbackDocuments(envelope.pending);
          this.writeCheckpoint(saved);
        }
        return;
      }

      // Earlier releases stored independent per-file checkpoints.
      const saved: Values = {};
      const sources = this.sources();
      let hasSavedConfiguration = sources.some(({ raw }) => raw !== undefined);
      for (const file of this.files) {
        const path = resolve(this.directory!, `.${file}.last-valid`);
        const legacy = readFile(path);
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
        this.writeCheckpoint(saved, changes, true);
        this.finishBootstrap(changes);
      }
      this.writeCheckpoint(saved);
    } catch (error) {
      this.reject(error);
    }
  }

  private commitDocuments(candidate: Values, changes: DocumentChange[]): void {
    if (!changes.length) {
      this.writeCheckpoint(candidate);
      return;
    }
    this.writeCheckpoint(this.persisted, changes);
    try {
      for (const { file, after } of changes) this.writeSource(file, after);
      this.writeCheckpoint(candidate);
    } catch (error) {
      this.rollbackDocuments(changes);
      this.writeCheckpoint(this.persisted);
      throw error;
    }
  }

  private apply(persisted: Values): void {
    const previous = this.active;
    const restartBefore = this.restartRequired();
    this.persisted = persisted;
    this.active = { ...this.defaults, ...persisted };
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

  private sources() {
    return this.files.map((file) => ({ file, raw: readFile(this.filename(file)) }));
  }

  private isConfigured(connection: InstallationConnection, settings: Readonly<Values>): boolean {
    return connection.fields.every((field) => Boolean(settings[field]));
  }

  private async checkCandidate(candidate: Values): Promise<InstallationConnection[]> {
    const settings = { ...this.defaults, ...candidate };
    this.validate(settings);
    for (const connection of this.connections) {
      if (connection.optional || !this.isConfigured(connection, this.active)) continue;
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
    const results = await Promise.all(changed.map(async (connection) => {
      try {
        await connection.check(settings);
      } catch (error) {
        if (!(error instanceof ConfigurationError)) throw error;
        return error;
      }
    }));
    const failure = results.find((result) => result !== undefined);
    if (failure) {
      throw new CandidateConnectionError(failure, Object.fromEntries<InstallationConnectionStatus>(
        changed.map(({ name }, index) => {
          const result = results[index];
          return [name, result ? { status: 'unavailable', diagnostic: result.toJSON() } : { status: 'connected' }];
        }),
      ));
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
      let outcome: InstallationConnectionStatus;
      try {
        await connection.check(active);
        outcome = { status: 'connected' };
      } catch (error) {
        if (!(error instanceof ConfigurationError)) throw error;
        outcome = { status: 'unavailable', diagnostic: error.toJSON() };
      }
      if (this.closed || connection.fields.some((field) => active[field] !== this.active[field])) return;
      const previous = this.statuses.get(connection.name);
      if (outcome.status === 'unavailable' && JSON.stringify(previous) !== JSON.stringify(outcome)) {
        this.onRejected(outcome.diagnostic);
      }
      this.statuses.set(connection.name, outcome);
    }));
  }

  private async reload(): Promise<void> {
    if (this.closed) return;
    try {
      const sources = this.sources();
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
        if (!this.closed && signature === JSON.stringify(this.sources())) {
          this.rejectedSource = { signature, retryAt: Date.now() + CONNECTION_CHECK_INTERVAL_MS };
          this.reject(error);
        }
        return;
      }
      if (this.closed || signature !== JSON.stringify(this.sources())) return;
      if (JSON.stringify(candidate) !== JSON.stringify(this.persisted) || readFile(this.checkpoint) === undefined) {
        this.writeCheckpoint(candidate);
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
      if (this.directory) await this.reload();
      const patch = this.parseEntries(input);
      const candidate = { ...this.persisted, ...patch };
      const before = this.directory ? this.sources() : [];
      const signature = JSON.stringify(before);
      const checked = await this.checkCandidate(candidate);
      if (this.directory) {
        if (signature !== JSON.stringify(this.sources())) {
          throw new ConfigurationError(this.filename('config.json'), '(file)', 'Configuration files changed during the check. Save again.');
        }
        const modifiedFiles = new Set(Object.keys(patch).map((name) => fileFor(this.settings.get(name)!)));
        const changes = before.filter(({ file }) => modifiedFiles.has(file)).map(({ file, raw }) => ({
          file,
          before: raw,
          after: documentFor(this.valuesFor(file, candidate)),
        }));
        this.commitDocuments(candidate, changes);
        this.lastRead = undefined;
        this.rejectedSource = undefined;
      }
      this.accept(candidate, checked);
      if (this.directory) await this.reload();
    });
  }
}
