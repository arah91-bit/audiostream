import {
  Check,
  HardDrive,
  LogOut,
  Moon,
  RefreshCw,
  Sun,
  Trash2,
  User,
  WifiOff,
} from 'lucide-react';
import type {
  AuthUser,
  OfflineDownloadRecord,
  ThemeMode,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import { formatBytes } from '../offline/downloadManager';
import { ReportProblem } from './Reports';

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
  onRemoveDownload?: (libraryItemId: string) => void;
  onLogout: () => void;
  playbackReport?: Parameters<typeof ReportProblem>[0];
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const SKIP_BACK_OPTIONS = [10, 15, 30, 45];
const SKIP_FORWARD_OPTIONS = [15, 30, 45, 60];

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
  onRemoveDownload,
  onLogout,
  playbackReport,
}: SettingsViewProps) {
  return (
    <div className="space-y-6 pb-8">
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

      {/* Appearance */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 space-y-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            Appearance
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            Switch between Dark and Light themes without reloading.
          </p>
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(6.5rem,100%),1fr))] gap-2.5" role="group" aria-label="Theme">
          {(['dark', 'light'] as ThemeMode[]).map((mode) => {
            const active = preferences.theme === mode;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => onUpdatePreferences({ theme: mode })}
                className={`min-h-12 rounded-xl px-2 py-2 text-sm font-semibold flex flex-wrap items-center justify-center gap-1 border cursor-pointer transition ${
                  active
                    ? 'bg-[var(--accent)] text-[var(--accent-contrast)] border-transparent'
                    : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                }`}
              >
                {mode === 'dark' ? (
                  <Moon className="size-4 shrink-0" aria-hidden="true" />
                ) : (
                  <Sun className="size-4 shrink-0" aria-hidden="true" />
                )}
                <span>{mode === 'dark' ? 'Dark' : 'Light'}</span>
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
              used across {downloads.length}{' '}
              {downloads.length === 1 ? 'book' : 'books'}
            </p>
          </div>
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
                    className="min-h-12 px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-red-400 hover:bg-red-500/10 flex items-center gap-1 cursor-pointer shrink-0"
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
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-semibold text-amber-400">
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
    </div>
  );
}
