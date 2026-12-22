export interface ConfigurationDiagnostic {
  file: string;
  setting: string;
  message: string;
}

export type InstallationConnectionStatus =
  | { status: 'unconfigured' | 'checking' | 'connected' }
  | { status: 'unavailable'; diagnostic: ConfigurationDiagnostic };

export interface ConfigurationView {
  ready: boolean;
  restartRequired: string[];
  settings: Record<string, string>;
  secretsConfigured: Record<string, boolean>;
  diagnostic: ConfigurationDiagnostic | null;
  connections: Record<string, InstallationConnectionStatus>;
  candidateConnections?: Record<string, InstallationConnectionStatus>;
}
