import type { ThemeMode } from '@audiostream/shared';

export const MAX_DIAGNOSTIC_LOGS = 100;

export type DiagnosticCategory = 'sync' | 'playback' | 'backup' | 'search' | 'network';
export type DiagnosticLevel = 'info' | 'warn' | 'error';

export interface DiagnosticLogEntry {
  id: number;
  timestamp: string;
  category: DiagnosticCategory;
  level: DiagnosticLevel;
  message: string;
  detail?: string;
}

export interface DebugInfoContext {
  username: string;
  isOnline: boolean;
  pendingSyncCount: number;
  theme: ThemeMode;
  defaultSpeed: number;
  downloadsCount: number;
}

let nextLogId = 1;
const entries: DiagnosticLogEntry[] = [];
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const listener of listeners) {
    listener();
  }
}

export function logDiagnostic(
  input: Omit<DiagnosticLogEntry, 'id' | 'timestamp'>
): DiagnosticLogEntry {
  const entry: DiagnosticLogEntry = {
    id: nextLogId++,
    timestamp: new Date().toISOString(),
    ...input,
  };
  entries.push(entry);
  if (entries.length > MAX_DIAGNOSTIC_LOGS) {
    entries.splice(0, entries.length - MAX_DIAGNOSTIC_LOGS);
  }
  notifyListeners();
  return entry;
}

export function getDiagnosticLogs(): DiagnosticLogEntry[] {
  return [...entries];
}

export function clearDiagnosticLogs(): void {
  if (entries.length === 0) return;
  entries.length = 0;
  notifyListeners();
}

export function subscribeDiagnosticLogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function formatDebugInfo(context: DebugInfoContext): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown';
  const header = [
    `AudioStream Debug Info (${new Date().toISOString()})`,
    `User: ${context.username}`,
    `Online: ${context.isOnline}`,
    `Pending sync changes: ${context.pendingSyncCount}`,
    `Theme: ${context.theme}`,
    `Default speed: ${context.defaultSpeed}x`,
    `Offline downloads: ${context.downloadsCount}`,
    `User-Agent: ${ua}`,
    '',
    `Diagnostics (${entries.length}):`,
  ];

  const lines =
    entries.length === 0
      ? ['(none)']
      : entries.map((e) => {
          const detail = e.detail ? ` — ${e.detail}` : '';
          return `[${e.timestamp}] [${e.level.toUpperCase()}] [${e.category}] ${e.message}${detail}`;
        });

  return [...header, ...lines].join('\n');
}
