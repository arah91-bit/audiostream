import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AudioStreamBackup, AuthUser, UserPreferences } from '@audiostream/shared';
import { clearDiagnosticLogs, logDiagnostic } from '../diagnostics';
import { SettingsView } from './SettingsView';

const TEST_USER: AuthUser = { id: 'u1', username: 'alice', type: 'user' };

function makePreferences(overrides: Partial<UserPreferences> = {}): UserPreferences {
  return {
    theme: 'dark',
    defaultSpeed: 1,
    skipForwardSeconds: 30,
    skipBackSeconds: 15,
    autoFinishNearEnd: true,
    updatedAt: 0,
    ...overrides,
  };
}

describe('SettingsView', () => {
  beforeEach(() => {
    clearDiagnosticLogs();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('customizes and reorders Now Playing toolbar quick-action shortcuts', async () => {
    const user = userEvent.setup();
    const onUpdatePreferences = vi.fn();

    render(
      <SettingsView
        user={TEST_USER}
        preferences={makePreferences()}
        syncing={false}
        onUpdatePreferences={onUpdatePreferences}
        onSyncNow={vi.fn()}
        onLogout={vi.fn()}
        onSignedOut={vi.fn()}
      />
    );

    // Toggle Sleep Timer off
    const sleepToggle = screen.getByRole('checkbox', { name: 'Sleep Timer' });
    expect(sleepToggle).toBeChecked();
    await user.click(sleepToggle);

    expect(onUpdatePreferences).toHaveBeenCalledWith({
      playerToolbarActions: [
        'chapters',
        'bookmarks',
        'queue',
        'characters',
        'speed',
        'audio',
        'download',
      ],
    });

    // Reorder Playback Speed up
    await user.click(screen.getByRole('button', { name: 'Move Playback Speed up' }));
    expect(onUpdatePreferences).toHaveBeenLastCalledWith({
      playerToolbarActions: [
        'chapters',
        'bookmarks',
        'queue',
        'speed',
        'characters',
        'audio',
        'sleep',
        'download',
      ],
    });
  });

  it('exports a versioned JSON backup, validates imported schema, and restores valid backups', async () => {
    const user = userEvent.setup();
    const onBackupImported = vi.fn();
    const exportedBackup: AudioStreamBackup = {
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      preferences: makePreferences({ theme: 'light', defaultSpeed: 1.5 }),
      saved: [],
      queue: { items: [], overridden: false, updatedAt: 100 },
      ratings: [{ bookId: 'book-1', rating: 5, updatedAt: 100 }],
      notes: [
        {
          id: 'n1',
          seriesKey: 'mistborn',
          seriesName: 'Mistborn',
          name: 'Vin',
          role: 'Mistborn',
          notes: 'Hero',
          createdAt: 100,
          updatedAt: 100,
        },
      ],
    };

    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === '/api/backup') {
        return Response.json(exportedBackup);
      }
      if (href === '/api/backup/import' && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body)) as AudioStreamBackup;
        return Response.json({
          ok: true,
          importedAt: 500,
          preferences: parsed.preferences,
          saved: parsed.saved,
          queue: parsed.queue,
          ratings: parsed.ratings,
          notes: parsed.notes,
        });
      }
      return Response.json({ supported: false, sessions: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn(() => 'blob:mock-backup'),
      });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-backup');
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
    } else {
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    }
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(
      <SettingsView
        user={TEST_USER}
        preferences={makePreferences()}
        syncing={false}
        onUpdatePreferences={vi.fn()}
        onSyncNow={vi.fn()}
        onBackupImported={onBackupImported}
        onLogout={vi.fn()}
        onSignedOut={vi.fn()}
      />
    );

    await user.click(screen.getByRole('button', { name: /export json backup/i }));
    expect(await screen.findByText(/backup exported/i)).toBeInTheDocument();
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Invalid schema rejected client-side without hitting /api/backup/import
    const fileInput = screen.getByLabelText(/import json backup/i);
    const badFile = new File([JSON.stringify({ version: 99 })], 'bad.json', {
      type: 'application/json',
    });
    await user.upload(fileInput, badFile);
    expect(await screen.findByRole('alert')).toHaveTextContent(/unsupported backup version/i);
    expect(fetchMock).not.toHaveBeenCalledWith('/api/backup/import', expect.anything());

    // Valid backup restores
    const goodFile = new File([JSON.stringify(exportedBackup)], 'backup.json', {
      type: 'application/json',
    });
    await user.upload(fileInput, goodFile);
    await waitFor(() => {
      expect(onBackupImported).toHaveBeenCalledWith(
        expect.objectContaining({
          preferences: exportedBackup.preferences,
          ratings: exportedBackup.ratings,
          notes: exportedBackup.notes,
        })
      );
    });
    expect(await screen.findByRole('status')).toHaveTextContent(/backup imported/i);
  });

  it('displays client sync diagnostics, copies debug info to clipboard, and clears logs', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    logDiagnostic({
      category: 'sync',
      level: 'info',
      message: 'Reconciled offline progress',
      detail: '2 mutations flushed',
    });

    render(
      <SettingsView
        user={TEST_USER}
        preferences={makePreferences()}
        syncing={false}
        isOnline
        pendingSyncCount={1}
        onUpdatePreferences={vi.fn()}
        onSyncNow={vi.fn()}
        onLogout={vi.fn()}
        onSignedOut={vi.fn()}
      />
    );

    expect(screen.getByText('Reconciled offline progress')).toBeInTheDocument();
    expect(screen.getByText('2 mutations flushed')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /copy debug info/i }));
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining('Reconciled offline progress')
    );
    expect(await screen.findByText(/debug info copied/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /clear diagnostics/i }));
    expect(screen.queryByText('Reconciled offline progress')).not.toBeInTheDocument();
  });
});
