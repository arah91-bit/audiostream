export interface ConfigurationDiagnostic {
  file: string;
  setting: string;
  message: string;
}

export interface ConfigurationView {
  settings: Record<string, string>;
  secretsConfigured: Record<string, boolean>;
  diagnostic: ConfigurationDiagnostic | null;
}
