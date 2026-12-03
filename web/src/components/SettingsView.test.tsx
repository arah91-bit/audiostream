import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { OfflineDownloadRecord, UserPreferences } from '@audiostream/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SettingsView } from './SettingsView';

function makePrefs(overrides?: Partial<UserPreferences>): UserPreferences {
  return {
    theme: 'dark',
    defaultSpeed: 1,
    skipForwardSeconds: 30,
    skipBackSeconds: 15,
    autoFinishNearEnd: true,
    autoDownloadNextOnWifi: false,
    autoRemoveFinishedDownload: false,
    updatedAt: 1000,
    ...overrides,
  };
}

function makeDownload(libraryItemId: string, title: string, totalBytes: number): OfflineDownloadRecord {
  return {
    libraryItemId,
    book: {
      id: `book-${libraryItemId}`,
      title,
      subtitle: null,
      authors: ['Author'],
      series: [],
      summary: null,
      coverUrl: null,
      inLibrary: true,
      libraryItemId,
      defaultEdition: {
        asins: [],
        primaryAsin: libraryItemId,
        title,
        narrators: [],
        isGraphicAudio: false,
        isUnabridged: true,
        isUsaRegion: true,
        releaseDate: null,
        minutes: 60,
        partCount: 1,
        coverUrl: null,
        libraryItemId,
      },
      editions: [],
    },
    session: {
      sessionId: `offline-${libraryItemId}`,
      libraryItemId,
      title,
      authorName: 'Author',
      narratorName: null,
      coverUrl: '',
      duration: 600,
      currentTime: 0,
      chapters: [],
      tracks: [],
    },
    trackUrls: [],
    totalBytes,
    downloadedAt: 1000,
  };
}

describe('SettingsView offline automation preferences and storage usage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('toggles auto-download next queued book on Wi-Fi and remove offline copy when finished', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ supported: false, sessions: [] }))
    );
    const user = userEvent.setup();
    const onUpdatePreferences = vi.fn();

    render(
      <SettingsView
        user={{ id: 'u1', username: 'alice', type: 'user' }}
        preferences={makePrefs()}
        syncing={false}
        onUpdatePreferences={onUpdatePreferences}
        onSyncNow={vi.fn()}
        onLogout={vi.fn()}
        onSignedOut={vi.fn()}
      />
    );

    const autoDownloadToggle = screen.getByRole('checkbox', {
      name: /auto-download next queued book on wi-fi/i,
    });
    const autoRemoveToggle = screen.getByRole('checkbox', {
      name: /remove offline copy when finished/i,
    });

    expect(autoDownloadToggle).not.toBeChecked();
    expect(autoRemoveToggle).not.toBeChecked();

    await user.click(autoDownloadToggle);
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      autoDownloadNextOnWifi: true,
    });

    await user.click(autoRemoveToggle);
    expect(onUpdatePreferences).toHaveBeenCalledWith({
      autoRemoveFinishedDownload: true,
    });
  });

  it('reflects updated offline storage usage when downloads change', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ supported: false, sessions: [] }))
    );
    const dl1 = makeDownload('item-1', 'Book One', 2048);

    const { rerender } = render(
      <SettingsView
        user={{ id: 'u1', username: 'alice', type: 'user' }}
        preferences={makePrefs()}
        syncing={false}
        downloads={[dl1]}
        storageUsage={{ totalBytes: 2048, downloadCount: 1 }}
        onUpdatePreferences={vi.fn()}
        onSyncNow={vi.fn()}
        onLogout={vi.fn()}
        onSignedOut={vi.fn()}
      />
    );

    expect(screen.getByText(/2\.0 KB used across 1 book/i)).toBeInTheDocument();
    expect(screen.getByText('Book One')).toBeInTheDocument();

    rerender(
      <SettingsView
        user={{ id: 'u1', username: 'alice', type: 'user' }}
        preferences={makePrefs()}
        syncing={false}
        downloads={[]}
        storageUsage={{ totalBytes: 0, downloadCount: 0 }}
        onUpdatePreferences={vi.fn()}
        onSyncNow={vi.fn()}
        onLogout={vi.fn()}
        onSignedOut={vi.fn()}
      />
    );

    expect(screen.getByText(/0 B used across 0 books/i)).toBeInTheDocument();
    expect(screen.queryByText('Book One')).not.toBeInTheDocument();
  });
});
