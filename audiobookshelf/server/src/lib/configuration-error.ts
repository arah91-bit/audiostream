import type { ConfigurationDiagnostic } from '@audiostream/shared';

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
