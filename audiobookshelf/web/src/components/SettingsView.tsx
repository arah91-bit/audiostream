import { useEffect, useState, type ChangeEvent } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ChartNoAxesColumnIncreasing,
  Check,
  ChevronRight,
  Copy,
  Download,
  HardDrive,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  Sliders,
  Sun,
  Trash2,
  Upload,
  User,
  WifiOff,
} from 'lucide-react';
import {
  DEFAULT_AUTO_REWIND_PREFERENCES,
  DEFAULT_PLAYER_TOOLBAR_ACTIONS,
  DEFAULT_SLEEP_TIMER_PREFERENCES,
  PLAYER_TOOLBAR_ACTIONS,
  validateAudioStreamBackup,
  type AuthUser,
  type BookNote,
  type BookRating,
  type OfflineDownloadRecord,
  type PlayQueueState,
  type PlayerToolbarAction,
  type SavedBook,
  type SeriesCharacterNote,
  type ThemeMode,
  type UserPreferences,
  type UserPreferencesPatch,
} from '@audiostream/shared';
import { api } from '../api';
import {
  clearDiagnosticLogs,
  formatDebugInfo,
  getDiagnosticLogs,
  logDiagnostic,
  subscribeDiagnosticLogs,
  type DiagnosticLogEntry,
} from '../diagnostics';
import { formatBytes } from '../offline/downloadManager';
import { ReportProblem } from './Reports';
import { AuthSessions } from './AuthSessions';
import { AutoRewindSettings } from './AutoRewindSettings';
import { SleepTimerSettings } from './SleepTimerSettings';
import { StatsView } from './StatsView';

export interface ImportedBackupPayload {
  preferences: UserPreferences;
  saved: SavedBook[];
  queue: PlayQueueState;
  ratings: BookRating[];
  notes: SeriesCharacterNote[];
  bookNotes?: BookNote[];
}

interface SettingsViewProps {
  user: AuthUser;
  preferences: UserPreferences;
  syncing: boolean;
  lastSyncedAt?: number;
  syncFailed?: boolean;
  needsSignIn?: boolean;
  downloads?: OfflineDownloadRecord[];
  storageUsage?: {
    totalBytes: number;
    downloadCount: number;
  };
  isOnline?: boolean;
  pendingSyncCount?: number;
  onUpdatePreferences: (patch: UserPreferencesPatch) => void;
  onSyncNow: () => void;
  onBackupImported?: (data: ImportedBackupPayload) => void;
  onRemoveDownload?: (libraryItemId: string) => void;
  onLogout: () => void;
  playbackReport?: Parameters<typeof ReportProblem>[0];
  onSignedOut?: () => void;
}

const THEME_OPTIONS = [
  { mode: 'dark', label: 'Dark', Icon: Moon },
  { mode: 'light', label: 'Light', Icon: Sun },
  { mode: 'system', label: 'System', Icon: Monitor },
] as const satisfies readonly { mode: ThemeMode; label: string; Icon: typeof Moon }[];

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const SKIP_BACK_OPTIONS = [10, 15, 30, 45];
const SKIP_FORWARD_OPTIONS = [15, 30, 45, 60];

const TOOLBAR_ACTION_LABELS: Record<PlayerToolbarAction, string> = {
  chapters: 'Chapters',
  bookmarks: 'Bookmarks',
  queue: 'Play Queue',
  characters: 'Character Glossary',
  speed: 'Playback Speed',
  audio: 'Audio Effects',
  sleep: 'Sleep Timer',
  download: 'Offline Download',
};

export function SettingsView({
  user,
  preferences,
  syncing,
  lastSyncedAt,
  syncFailed,
  needsSignIn,
  downloads = [],
  storageUsage,
  isOnline = true,
  pendingSyncCount = 0,
  onUpdatePreferences,
  onSyncNow,
  onBackupImported,
  onRemoveDownload,
  onLogout,
  playbackReport,
  onSignedOut,
}: SettingsViewProps) {
  const [showStats, setShowStats] = useState(false);
  const [backupBusy, setBackupBusy] = useState<'export' | 'import' | null>(null);
  const [backupStatus, setBackupStatus] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [diagnosticLogs, setDiagnosticLogs] = useState<DiagnosticLogEntry[]>(() =>
    getDiagnosticLogs()
  );
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  useEffect(() => {
    setDiagnosticLogs(getDiagnosticLogs());
    return subscribeDiagnosticLogs(() => {
      setDiagnosticLogs(getDiagnosticLogs());
    });
  }, []);

  if (showStats) {
    return <StatsView isOnline={isOnline} onBack={() => setShowStats(false)} />;
  }

  async function handleExportBackup() {
    if (backupBusy) return;
    setBackupBusy('export');
    setBackupStatus(null);
    setBackupError(null);
    try {
      const backup = await api.exportBackup();
      const json = JSON.stringify(backup, null, 2);
      if (typeof URL.createObjectURL === 'function') {
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `audiostream-backup-${backup.exportedAt.slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL?.(url);
      }
      setBackupStatus(
        `Backup exported (${backup.saved.length} saved, ${backup.queue.items.length} queued, ${backup.ratings.length} ratings, ${backup.notes.length} notes)`
      );
      logDiagnostic({ category: 'backup', level: 'info', message: 'Exported JSON backup' });
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : 'Failed to export backup');
    } finally {
      setBackupBusy(null);
    }
  }

  async function readFileText(file: File): Promise<string> {
    if (typeof file.text === 'function') {
      return file.text();
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('Failed to read backup file'));
      reader.readAsText(file);
    });
  }

  async function handleImportBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file || backupBusy) return;
    setBackupBusy('import');
    setBackupStatus(null);
    setBackupError(null);
    try {
      const text = await readFileText(file);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        setBackupError('Selected file is not valid JSON');
        return;
      }
      const { backup, error } = validateAudioStreamBackup(parsed);
      if (error || !backup) {
        setBackupError(error ?? 'Invalid backup schema');
        return;
      }
      const imported = await api.importBackup(backup);
      onBackupImported?.({
        preferences: imported.preferences,
        saved: imported.saved,
        queue: imported.queue,
        ratings: imported.ratings,
        notes: imported.notes,
        bookNotes: imported.bookNotes,
      });
      setBackupStatus(
        `Backup imported (${imported.saved.length} saved, ${imported.queue.items.length} queued, ${imported.ratings.length} ratings, ${imported.notes.length} notes)`
      );
      logDiagnostic({ category: 'backup', level: 'info', message: 'Imported JSON backup' });
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : 'Failed to import backup');
    } finally {
      setBackupBusy(null);
    }
  }

  const activeToolbarActions: PlayerToolbarAction[] = [
    ...(preferences.playerToolbarActions ?? DEFAULT_PLAYER_TOOLBAR_ACTIONS),
  ];
  const orderedToolbarCatalog: PlayerToolbarAction[] = [
    ...activeToolbarActions,
    ...PLAYER_TOOLBAR_ACTIONS.filter((a) => !activeToolbarActions.includes(a)),
  ];

  function toggleToolbarAction(action: PlayerToolbarAction) {
    const exists = activeToolbarActions.includes(action);
    if (exists) {
      if (activeToolbarActions.length <= 1) return;
      onUpdatePreferences({
        playerToolbarActions: activeToolbarActions.filter((a) => a !== action),
      });
    } else {
      onUpdatePreferences({
        playerToolbarActions: [...activeToolbarActions, action],
      });
    }
  }

  function moveToolbarAction(action: PlayerToolbarAction, direction: -1 | 1) {
    const idx = activeToolbarActions.indexOf(action);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= activeToolbarActions.length) return;
    const next = [...activeToolbarActions];
    [next[idx], next[targetIdx]] = [next[targetIdx], next[idx]];
    onUpdatePreferences({ playerToolbarActions: next });
  }

  return (
    <div className="space-y-6 pb-8 [overflow-wrap:anywhere]">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
          Settings
        </h1>
      </div>


      {/* Profile Card */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-[1_1_9rem] items-center gap-3 min-w-0 [overflow-wrap:anywhere]">
          <div className="size-[44px] rounded-full bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
            <User className="w-5 h-5 text-[var(--accent)]" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
              {user.username}
            </p>
            <p className="text-xs text-[var(--text-secondary)]">
              Audiobookshelf profile
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onLogout}
          className="min-h-12 px-3 py-2 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          <LogOut className="w-3.5 h-3.5" />
          Sign out
        </button>
      </section>

      <button
        type="button"
        onClick={() => setShowStats(true)}
        className="flex w-full items-center gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left text-sm font-semibold cursor-pointer"
      >
        <ChartNoAxesColumnIncreasing className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
        Listening Stats
        <ChevronRight className="ml-auto h-4 w-4 text-[var(--text-secondary)]" aria-hidden="true" />
      </button>

      {onSignedOut && <AuthSessions key={user.id} isOnline={isOnline && !needsSignIn} onSignedOut={onSignedOut} />}

      {/* Appearance */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            Appearance
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            System follows your device’s theme.
          </p>
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(6.5rem,100%),1fr))] gap-2.5" role="group" aria-label="Theme">
          {THEME_OPTIONS.map(({ mode, label, Icon }) => {
            const active = preferences.theme === mode;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => onUpdatePreferences({ theme: mode })}
                className={`min-h-12 rounded-xl px-2 py-2 text-sm font-semibold flex flex-wrap items-center justify-center gap-1 border cursor-pointer transition ${
                  active
                    ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] border-[var(--accent)]'
                    : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{label}</span>
                {active && <Check className="size-4 shrink-0" aria-hidden="true" />}
              </button>
            );
          })}
        </div>
      </section>

      {/* Playback Defaults */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-4">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            Playback Defaults
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Synced across devices via your user profile.
          </p>
        </div>

        <div className="space-y-2">
          <p className="block text-sm font-medium text-[var(--text-secondary)]">
            Default Playback Speed
          </p>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(4.75rem,100%),1fr))] gap-2" role="group" aria-label="Default Playback Speed">
            {SPEED_OPTIONS.map((spd) => {
              const active = preferences.defaultSpeed === spd;
              return (
                <button
                  key={spd}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onUpdatePreferences({ defaultSpeed: spd })}
                  className={`min-h-12 rounded-xl px-1 py-2 text-sm font-semibold border cursor-pointer flex flex-wrap items-center justify-center gap-1 ${
                    active
                      ? 'bg-[var(--accent)] text-[var(--accent-contrast)] border-transparent'
                      : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                  }`}
                >
                  {active && <Check className="size-4" aria-hidden="true" />}
                  <span>{spd}x</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-2">
            <p className="block text-sm font-medium text-[var(--text-secondary)]">
              Skip Back Interval
            </p>
            <div
              className="grid grid-cols-[repeat(auto-fit,minmax(min(3.5rem,100%),1fr))] gap-1.5"
              role="group"
              aria-label="Skip Back Interval"
            >
              {SKIP_BACK_OPTIONS.map((sec) => {
                const active = preferences.skipBackSeconds === sec;
                return (
                  <button
                    key={sec}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onUpdatePreferences({ skipBackSeconds: sec })}
                    className={`min-h-12 rounded-xl px-1 py-2 text-sm font-semibold border cursor-pointer flex flex-wrap items-center justify-center gap-1 ${
                      active
                        ? 'bg-[var(--accent)] text-[var(--accent-contrast)] border-transparent'
                        : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                    }`}
                  >
                    {active && <Check className="size-4" aria-hidden="true" />}
                    <span>{sec}s</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <p className="block text-sm font-medium text-[var(--text-secondary)]">
              Skip Forward Interval
            </p>
            <div
              className="grid grid-cols-[repeat(auto-fit,minmax(min(3.5rem,100%),1fr))] gap-1.5"
              role="group"
              aria-label="Skip Forward Interval"
            >
              {SKIP_FORWARD_OPTIONS.map((sec) => {
                const active = preferences.skipForwardSeconds === sec;
                return (
                  <button
                    key={sec}
                    type="button"
                    aria-pressed={active}
                    onClick={() =>
                      onUpdatePreferences({ skipForwardSeconds: sec })
                    }
                    className={`min-h-12 rounded-xl px-1 py-2 text-sm font-semibold border cursor-pointer flex flex-wrap items-center justify-center gap-1 ${
                      active
                        ? 'bg-[var(--accent)] text-[var(--accent-contrast)] border-transparent'
                        : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                    }`}
                  >
                    {active && <Check className="size-4" aria-hidden="true" />}
                    <span>{sec}s</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
        {playbackReport && (
          <div className="border-t border-[var(--border-subtle)]">
            <ReportProblem key={playbackReport.recording} {...playbackReport} />
          </div>
        )}
        <label className="flex items-center justify-between gap-3 cursor-pointer">
          <span>
            <span className="block text-sm font-medium text-[var(--text-primary)]">
              Auto-finish near the end
            </span>
            <span className="block text-xs text-[var(--text-secondary)]">
              Mark the audiobook finished when you stop near the end or during closing credits.
            </span>
          </span>
          <input
            type="checkbox"
            checked={preferences.autoFinishNearEnd !== false}
            onChange={(event) => onUpdatePreferences({ autoFinishNearEnd: event.currentTarget.checked })}
            className="size-5 shrink-0 accent-[var(--accent)]"
          />
        </label>
        <label className="flex items-center justify-between gap-3 cursor-pointer">
          <span>
            <span className="block text-sm font-medium text-[var(--text-primary)]">
              Adjust remaining time for playback speed
            </span>
            <span className="block text-xs text-[var(--text-secondary)]">
              Show real wall-clock remaining book and chapter times at the active playback speed.
            </span>
          </span>
          <input
            type="checkbox"
            checked={preferences.adjustRemainingTimeForSpeed !== false}
            onChange={(event) =>
              onUpdatePreferences({
                adjustRemainingTimeForSpeed: event.currentTarget.checked,
              })
            }
            className="size-5 shrink-0 accent-[var(--accent)]"
          />
        </label>
      </section>

      <AutoRewindSettings
        key={JSON.stringify(preferences.autoRewind)}
        settings={preferences.autoRewind ?? DEFAULT_AUTO_REWIND_PREFERENCES}
        onSave={(autoRewind) => onUpdatePreferences({ autoRewind })}
      />

      <SleepTimerSettings
        key={JSON.stringify(preferences.sleepTimer)}
        settings={preferences.sleepTimer ?? DEFAULT_SLEEP_TIMER_PREFERENCES}
        onSave={(sleepTimer) => onUpdatePreferences({ sleepTimer })}
      />

      {/* Now Playing Toolbar */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Sliders className="w-4 h-4 text-[var(--accent)]" aria-hidden="true" />
              Now Playing Toolbar
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              Choose and order quick-action shortcuts shown in the player.
            </p>
          </div>
          {preferences.playerToolbarActions && (
            <button
              type="button"
              onClick={() =>
                onUpdatePreferences({
                  playerToolbarActions: [...DEFAULT_PLAYER_TOOLBAR_ACTIONS],
                })
              }
              className="text-xs font-medium text-[var(--accent)] hover:underline cursor-pointer shrink-0"
            >
              Reset
            </button>
          )}
        </div>

        <div className="space-y-1.5">
          {orderedToolbarCatalog.map((action) => {
            const label = TOOLBAR_ACTION_LABELS[action];
            const activeIndex = activeToolbarActions.indexOf(action);
            const isEnabled = activeIndex >= 0;
            return (
              <div
                key={action}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-2"
              >
                <label className="flex items-center gap-2.5 text-sm text-[var(--text-primary)] cursor-pointer flex-[1_1_8rem] min-w-0">
                  <input
                    type="checkbox"
                    checked={isEnabled}
                    disabled={isEnabled && activeToolbarActions.length <= 1}
                    onChange={() => toggleToolbarAction(action)}
                    className="size-4 accent-[var(--accent)] shrink-0"
                  />
                  <span>{label}</span>
                </label>
                {isEnabled && (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => moveToolbarAction(action, -1)}
                      disabled={activeIndex === 0}
                      aria-label={`Move ${label} up`}
                      className="grid size-[44px] place-items-center rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => moveToolbarAction(action, 1)}
                      disabled={activeIndex === activeToolbarActions.length - 1}
                      aria-label={`Move ${label} down`}
                      className="grid size-[44px] place-items-center rounded-lg text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
                    >
                      <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Offline Storage */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <HardDrive className="w-4 h-4 text-[var(--accent)]" />
              Offline Storage
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              {formatBytes(
                storageUsage?.totalBytes ??
                  downloads.reduce((sum, d) => sum + (d.totalBytes || 0), 0)
              )}{' '}
              used across {storageUsage?.downloadCount ?? downloads.length}{' '}
              {(storageUsage?.downloadCount ?? downloads.length) === 1 ? 'book' : 'books'}
            </p>
          </div>
        </div>

        <div className="space-y-3 pt-1">
          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span>
              <span className="block text-sm font-medium text-[var(--text-primary)]">
                Auto-download next queued book on Wi-Fi
              </span>
              <span className="block text-xs text-[var(--text-secondary)]">
                Cache the next owned Play Queue book when nearing the end on Wi-Fi.
              </span>
            </span>
            <input
              type="checkbox"
              checked={preferences.autoDownloadNextOnWifi === true}
              onChange={(event) =>
                onUpdatePreferences({
                  autoDownloadNextOnWifi: event.currentTarget.checked,
                })
              }
              className="size-5 shrink-0 accent-[var(--accent)]"
            />
          </label>

          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <span>
              <span className="block text-sm font-medium text-[var(--text-primary)]">
                Remove offline copy when finished
              </span>
              <span className="block text-xs text-[var(--text-secondary)]">
                Automatically delete cached audio from this device once a book is marked finished.
              </span>
            </span>
            <input
              type="checkbox"
              checked={preferences.autoRemoveFinishedDownload === true}
              onChange={(event) =>
                onUpdatePreferences({
                  autoRemoveFinishedDownload: event.currentTarget.checked,
                })
              }
              className="size-5 shrink-0 accent-[var(--accent)]"
            />
          </label>
        </div>

        {downloads.length > 0 && (
          <div className="space-y-2 pt-1">
            {downloads.map((dl) => (
              <div
                key={`settings-dl-${dl.libraryItemId}`}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-2"
              >
                <div className="min-w-0 flex-[1_1_7rem]">
                  <p className="text-xs font-semibold text-[var(--text-primary)] [overflow-wrap:anywhere]">
                    {dl.book.title}
                  </p>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    {formatBytes(dl.totalBytes)}
                  </p>
                </div>
                {onRemoveDownload && (
                  <button
                    type="button"
                    onClick={() => onRemoveDownload(dl.libraryItemId)}
                    aria-label={`Remove ${dl.book.title} download`}
                    className="min-h-12 px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-primary)] hover:bg-red-500/10 flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Profile Sync */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)] flex flex-wrap items-center gap-1.5">
            Profile Sync
            {!isOnline && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-semibold text-[var(--accent)]">
                <WifiOff className="w-3 h-3" />
                Offline
              </span>
            )}
          </h2>
          <div role="status" className="space-y-1 text-sm text-[var(--text-secondary)]">
            <p>{lastSyncedAt
              ? 'Last synced ' + new Date(lastSyncedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
              : 'No completed sync on this device yet.'}</p>
            {pendingSyncCount > 0 && (
              <p>{pendingSyncCount} pending {pendingSyncCount === 1 ? 'change' : 'changes'}</p>
            )}
            {needsSignIn ? <p>Sign in to resume syncing.</p>
              : !isOnline ? <p>Changes will sync when you reconnect.</p>
              : syncFailed && !syncing ? <p>Sync failed. Try again when the server is available.</p>
              : null}
          </div>
        </div>
        <button
          type="button"
          onClick={onSyncNow}
          disabled={syncing || !isOnline || needsSignIn}
          className="min-h-12 px-3.5 py-2 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
          {syncing ? 'Syncing…' : 'Sync Now'}
        </button>
      </section>

      {/* Backup & Restore */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            Backup &amp; Restore
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Export or import your preferences, saved books, play queue, star ratings, notes and character glossary as versioned JSON.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void handleExportBackup()}
            disabled={backupBusy !== null}
            className="min-h-12 px-3.5 py-2 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            Export JSON Backup
          </button>
          <label className="min-h-12 px-3.5 py-2 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer">
            <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            Import JSON Backup
            <input
              type="file"
              accept="application/json,.json"
              aria-label="Import JSON Backup"
              onChange={(e) => void handleImportBackup(e)}
              disabled={backupBusy !== null}
              className="sr-only"
            />
          </label>
        </div>
        {backupStatus && (
          <p role="status" className="text-xs font-medium text-[var(--text-primary)]">
            {backupStatus}
          </p>
        )}
        {backupError && (
          <p role="alert" className="text-xs font-medium text-[var(--text-primary)]">
            {backupError}
          </p>
        )}
      </section>

      {/* Diagnostics */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Activity className="w-4 h-4 text-[var(--accent)]" aria-hidden="true" />
              Diagnostics ({diagnosticLogs.length})
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              Recent client sync and network events kept locally in memory.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={async () => {
                const payload = formatDebugInfo({
                  username: user.username,
                  isOnline,
                  pendingSyncCount,
                  theme: preferences.theme,
                  defaultSpeed: preferences.defaultSpeed,
                  downloadsCount: downloads.length,
                });
                try {
                  if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(payload);
                    setCopyStatus('Debug info copied');
                  } else {
                    setCopyStatus('Clipboard unavailable on this device');
                  }
                } catch {
                  setCopyStatus('Failed to copy debug info');
                }
              }}
              className="min-h-12 px-3 py-1.5 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              Copy Debug Info
            </button>
            {diagnosticLogs.length > 0 && (
              <button
                type="button"
                onClick={() => clearDiagnosticLogs()}
                aria-label="Clear diagnostics"
                className="min-h-12 px-2.5 py-1.5 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {copyStatus && (
          <p role="status" className="text-xs font-medium text-[var(--text-primary)]">
            {copyStatus}
          </p>
        )}

        {diagnosticLogs.length === 0 ? (
          <p className="text-xs text-[var(--text-secondary)]">
            No diagnostic events recorded yet.
          </p>
        ) : (
          <ul
            aria-label="Diagnostics log"
            className="max-h-48 overflow-y-auto space-y-1.5 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] p-2.5 text-xs"
          >
            {[...diagnosticLogs].reverse().map((entry) => (
              <li
                key={entry.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--border-subtle)] last:border-b-0 pb-1.5 last:pb-0"
              >
                <div className="min-w-0 flex-1">
                  <span className="font-mono text-[10px] uppercase text-[var(--accent)] mr-1.5">
                    [{entry.category}]
                  </span>
                  <span className="font-medium text-[var(--text-primary)]">
                    {entry.message}
                  </span>
                  {entry.detail && (
                    <span className="text-[var(--text-secondary)] ml-1.5">
                      {entry.detail}
                    </span>
                  )}
                </div>
                <span className="font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                  {entry.timestamp.slice(11, 19)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
