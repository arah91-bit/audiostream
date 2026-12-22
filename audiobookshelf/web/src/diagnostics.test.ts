import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearDiagnosticLogs,
  formatDebugInfo,
  getDiagnosticLogs,
  logDiagnostic,
  MAX_DIAGNOSTIC_LOGS,
} from './diagnostics';

describe('client sync diagnostics ring buffer', () => {
  beforeEach(() => {
    clearDiagnosticLogs();
  });

  it('caps stored entries at MAX_DIAGNOSTIC_LOGS keeping the newest entries', () => {
    for (let i = 1; i <= MAX_DIAGNOSTIC_LOGS + 15; i++) {
      logDiagnostic({
        category: 'sync',
        level: 'info',
        message: `Sync event ${i}`,
      });
    }

    const logs = getDiagnosticLogs();
    expect(logs).toHaveLength(MAX_DIAGNOSTIC_LOGS);
    expect(logs[0].message).toBe('Sync event 16');
    expect(logs[logs.length - 1].message).toBe(`Sync event ${MAX_DIAGNOSTIC_LOGS + 15}`);

    clearDiagnosticLogs();
    expect(getDiagnosticLogs()).toEqual([]);
  });

  it('formats debug info summary with state and recent diagnostic entries', () => {
    logDiagnostic({
      category: 'sync',
      level: 'warn',
      message: 'Resolved progress conflict from server',
      detail: 'item-1',
    });

    const text = formatDebugInfo({
      username: 'alice',
      isOnline: true,
      pendingSyncCount: 2,
      theme: 'dark',
      defaultSpeed: 1.5,
      downloadsCount: 1,
    });

    expect(text).toContain('User: alice');
    expect(text).toContain('Online: true');
    expect(text).toContain('Pending sync changes: 2');
    expect(text).toContain('Resolved progress conflict from server');
    expect(text).toContain('item-1');
  });
});
