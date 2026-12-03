import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ConfigurationDiagnostic, ConfigurationView } from '@audiostream/shared';

type ConfigurationFile = 'config.json' | 'secrets.json';
type Values = Record<string, string>;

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

export const listenerUrlSetting: ConfigurationSetting = {
  name: 'listenerUrl',
  parse(value) {
    const input = typeof value === 'string' ? value.trim() : '';
    const url = /^https?:\/\/[^/\\]/i.test(input) ? URL.parse(input) : null;
    if (
      !url || (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username || url.password || url.search || url.hash || url.href.length > 2048
    ) {
      throw new Error('Enter an absolute HTTP or HTTPS URL up to 2048 characters, without credentials, a query, or a fragment.');
    }
    return url.href;
  },
};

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
  private readonly subscribers = new Set<(settings: Readonly<Values>) => void>();
  private readonly timer: NodeJS.Timeout | undefined;

  constructor(
    dbPath: string,
    settings: readonly ConfigurationSetting[],
    private readonly onRejected: (diagnostic: ConfigurationDiagnostic) => void,
    private readonly validate: (settings: Readonly<Values>) => void = () => {},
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
      this.reload();
      this.timer = setInterval(() => this.reload(), 1000).unref();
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

  private reload(): void {
    try {
      const sources = this.files.map((file) => ({ file, raw: readFile(this.filename(file)) }));
      const signature = JSON.stringify(sources);
      if (signature === this.lastRead) return;
      this.lastRead = signature;

      const candidate: Values = {};
      for (const { file, raw } of sources) {
        const path = this.filename(file);
        if (raw !== undefined) {
          Object.assign(candidate, this.parseDocument(raw, file, path));
        } else if (Object.keys(this.valuesFor(file, this.persisted)).length) {
          throw new ConfigurationError(path, '(file)', 'The configuration file is missing. Restore it to apply edits.');
        }
      }
      this.validate({ ...this.defaults, ...candidate });
      for (const { file, raw } of sources) {
        if (raw !== undefined) {
          const path = this.checkpoint(file);
          const values = this.valuesFor(file, candidate);
          if (JSON.stringify(values) !== JSON.stringify(this.valuesFor(file, this.persisted)) || readFile(path) === undefined) {
            writeFile(path, values, file);
          }
        }
      }
      this.apply(candidate);
      this.diagnostic = null;
    } catch (error) {
      if (error instanceof ConfigurationError && error.setting === '(file)') this.lastRead = undefined;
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
    return { settings, secretsConfigured, diagnostic: this.diagnostic };
  }

  update(input: unknown): void {
    if (this.directory) this.reload();
    const patch = this.parseEntries(input);
    const candidate = { ...this.persisted, ...patch };
    this.validate({ ...this.defaults, ...candidate });
    const modifiedFiles = new Set(Object.keys(patch).map((name) => fileFor(this.settings.get(name)!)));
    if (this.directory) {
      for (const file of modifiedFiles) {
        writeFile(this.filename(file), this.valuesFor(file, candidate), file);
      }
      this.reload();
      if (this.diagnostic && Object.keys(patch).some((name) => patch[name] !== this.active[name])) {
        const { file, setting, message } = this.diagnostic;
        throw new ConfigurationError(file, setting, message);
      }
    } else {
      this.apply(candidate);
    }
  }
}
