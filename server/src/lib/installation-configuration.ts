import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ConfigurationDiagnostic, ConfigurationView, InstallationConnectionStatus } from '@audiostream/shared';

type ConfigurationFile = 'config.json' | 'secrets.json';
type Values = Record<string, string>;
const CONNECTION_CHECK_INTERVAL_MS = 5000;

export interface InstallationConnection {
  name: string;
  fields: readonly string[];
  check(settings: Readonly<Values>): Promise<void>;
}

export interface ConfigurationSetting {
  name: string;
  file?: ConfigurationFile;
  defaultValue?: string;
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

function writeFile(path: string, values: Values, file: ConfigurationFile): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(values, null, 2) + '\n', {
      flag: 'wx',
      mode: file === 'secrets.json' ? 0o600 : 0o644,
    });
    renameSync(temporary, path);
  } catch {
    rmSync(temporary, { force: true });
    throw new ConfigurationError(path, '(file)', 'AudioStream could not save this file.');
  }
}

export class InstallationConfiguration {
  private readonly directory: string | undefined;
  private readonly files: ConfigurationFile[];
  private readonly settings: Map<string, ConfigurationSetting>;
  private readonly defaults: Values;
  private active: Values;
  private persisted: Values = {};
  private diagnostic: ConfigurationView['diagnostic'] = null;
  private lastRead: string | undefined;
  private rejectedSource: { signature: string; retryAt: number } | undefined;
  private nextHealthCheckAt = 0;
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
      this.restoreCheckpoint();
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

  private checkpoint(file: ConfigurationFile): string {
    return resolve(this.directory!, `.${file}.last-valid`);
  }

  private restoreCheckpoint(): void {
    const saved: Values = {};
    try {
      for (const file of this.files) {
        const path = this.checkpoint(file);
        const raw = readFile(path);
        if (raw !== undefined) Object.assign(saved, this.parseDocument(raw, file, path));
      }
      this.validate({ ...this.defaults, ...saved });
      this.apply(saved);
    } catch (error) {
      this.reject(error);
    }
  }

  private apply(persisted: Values): void {
    const previous = this.active;
    this.persisted = persisted;
    this.active = { ...this.defaults, ...persisted };
    if ([...this.settings.keys()].some((name) => previous[name] !== this.active[name])) {
      for (const subscriber of this.subscribers) subscriber(this.active);
    }
  }

  private reject(error: unknown): void {
    if (!(error instanceof ConfigurationError)) throw error;
    const diagnostic = error.toJSON();
    if (JSON.stringify(diagnostic) !== JSON.stringify(this.diagnostic)) this.onRejected(diagnostic);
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
    const changed = this.connections.filter((connection) =>
      this.isConfigured(connection, settings) &&
      connection.fields.some((field) => settings[field] !== this.active[field]),
    );
    await Promise.all(changed.map((connection) => connection.check(settings)));
    return changed;
  }

  private accept(candidate: Values, checked: InstallationConnection[]): void {
    this.apply(candidate);
    this.diagnostic = null;
    for (const connection of this.connections) {
      if (!this.isConfigured(connection, this.active)) this.statuses.delete(connection.name);
    }
    for (const connection of checked) this.statuses.set(connection.name, { status: 'connected' });
  }

  private async monitorConnections(): Promise<void> {
    if (Date.now() < this.nextHealthCheckAt) return;
    this.nextHealthCheckAt = Date.now() + CONNECTION_CHECK_INTERVAL_MS;
    const active = this.active;
    await Promise.all(this.connections.map(async (connection) => {
      if (!this.isConfigured(connection, active)) return;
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
      for (const { file, raw } of sources) {
        if (raw !== undefined) {
          const path = this.checkpoint(file);
          const values = this.valuesFor(file, candidate);
          if (JSON.stringify(values) !== JSON.stringify(this.valuesFor(file, this.persisted)) || readFile(path) === undefined) {
            writeFile(path, values, file);
          }
        }
      }
      this.lastRead = signature;
      this.accept(candidate, checked);
    } catch (error) {
      this.reject(error);
    }
  }

  snapshot(): Readonly<Values> {
    return this.active;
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
    return { settings, secretsConfigured, diagnostic: this.diagnostic, connections };
  }

  update(input: unknown): Promise<void> {
    return this.enqueue(async () => {
      if (this.directory) await this.reload();
      const patch = this.parseEntries(input);
      const candidate = { ...this.persisted, ...patch };
      const signature = this.directory ? JSON.stringify(this.sources()) : undefined;
      const checked = await this.checkCandidate(candidate);
      if (this.directory) {
        if (signature !== JSON.stringify(this.sources())) {
          throw new ConfigurationError(this.filename('config.json'), '(file)', 'Configuration files changed during the check. Save again.');
        }
        const modifiedFiles = new Set(Object.keys(patch).map((name) => fileFor(this.settings.get(name)!)));
        for (const file of modifiedFiles) {
          const values = this.valuesFor(file, candidate);
          writeFile(this.filename(file), values, file);
          writeFile(this.checkpoint(file), values, file);
        }
        this.lastRead = undefined;
        this.rejectedSource = undefined;
      }
      this.accept(candidate, checked);
      if (this.directory) await this.reload();
    });
  }
}
