import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigurationError } from './configuration-error.js';

export type ConfigurationFile = 'config.json' | 'secrets.json';

export function isObject(value: unknown): value is Record<string, unknown> {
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

export type DocumentChange = { file: ConfigurationFile; before?: string; after: string };

function isDocumentChange(input: unknown): input is DocumentChange {
  return isObject(input) &&
    (input.file === 'config.json' || input.file === 'secrets.json') &&
    (input.before === undefined || typeof input.before === 'string') &&
    typeof input.after === 'string';
}

interface Checkpoint {
  values: unknown;
  pending?: DocumentChange[];
  bootstrap?: true;
  importedAbsUrl?: unknown;
}

export class InstallationDocuments {
  readonly checkpoint: string;

  constructor(private readonly directory: string, private readonly files: readonly ConfigurationFile[]) {
    this.checkpoint = resolve(directory, '.installation.last-valid.json');
  }

  filename(file: ConfigurationFile): string {
    return resolve(this.directory, file);
  }

  sources() {
    return this.files.map((file) => ({ file, raw: readFile(this.filename(file)) }));
  }

  legacyCheckpoint(file: ConfigurationFile) {
    const path = resolve(this.directory, `.${file}.last-valid`);
    return { path, raw: readFile(path) };
  }

  hasCheckpoint(): boolean {
    return readFile(this.checkpoint) !== undefined;
  }

  readCheckpoint(): Checkpoint | undefined {
    const raw = readFile(this.checkpoint);
    if (raw === undefined) return undefined;
    try {
      const envelope: Checkpoint = JSON.parse(raw);
      if (!isObject(envelope) || (envelope.pending !== undefined &&
          (!Array.isArray(envelope.pending) || !envelope.pending.every(isDocumentChange))) ||
          (envelope.bootstrap !== undefined && (envelope.bootstrap !== true || !envelope.pending))) {
        throw new Error();
      }
      return envelope;
    } catch {
      throw new ConfigurationError(this.checkpoint, '(document)', 'The last valid configuration checkpoint could not be read.');
    }
  }

  writeCheckpoint(checkpoint: Checkpoint): void {
    writeDocument(this.checkpoint, JSON.stringify(checkpoint, null, 2) + '\n', 0o600);
  }

  private writeSource(file: ConfigurationFile, raw: string): void {
    writeDocument(this.filename(file), raw, file === 'secrets.json' ? 0o600 : 0o644);
  }

  resume(checkpoint: Checkpoint): void {
    if (!checkpoint.pending) return;
    if (checkpoint.bootstrap) {
      for (const { file, before, after } of checkpoint.pending) {
        if (readFile(this.filename(file)) === before) this.writeSource(file, after);
      }
    } else {
      for (const { file, before, after } of checkpoint.pending) {
        const path = this.filename(file);
        if (readFile(path) !== after) continue;
        if (before === undefined) rmSync(path);
        else this.writeSource(file, before);
      }
    }
    this.writeCheckpoint({ values: checkpoint.values, importedAbsUrl: checkpoint.importedAbsUrl });
  }

  commit(before: Checkpoint, after: Checkpoint, changes: DocumentChange[]): void {
    if (!changes.length) {
      this.writeCheckpoint(after);
      return;
    }
    const pending = { ...before, pending: changes };
    this.writeCheckpoint(pending);
    try {
      for (const { file, after } of changes) this.writeSource(file, after);
      this.writeCheckpoint(after);
    } catch (error) {
      this.resume(pending);
      throw error;
    }
  }
}
