import { useState } from 'react';
import {
  ChartNoAxesColumnIncreasing,
  ChevronRight,
  Check,
  HardDrive,
  LogOut,
  Monitor,
  Moon,
  RefreshCw,
  Sun,
  Trash2,
  User,
  WifiOff,
} from 'lucide-react';
import {
  DEFAULT_AUTO_REWIND_PREFERENCES,
  DEFAULT_SLEEP_TIMER_PREFERENCES,
} from '@audiostream/shared';
import type {
  AuthUser,
  OfflineDownloadRecord,
  ThemeMode,
  UserPreferences,
  UserPreferencesPatch,
} from '@audiostream/shared';
import { formatBytes } from '../offline/downloadManager';
import { AuthSessions } from './AuthSessions';
import { AutoRewindSettings } from './AutoRewindSettings';
import { SleepTimerSettings } from './SleepTimerSettings';
import { StatsView } from './StatsView';

interface SettingsViewProps {
  user: AuthUser;
  preferences: UserPreferences;
  syncing: boolean;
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
  onSignedOut: () => void;
}

const THEME_OPTIONS = [
  { mode: 'dark', label: 'Dark', Icon: Moon },
  { mode: 'light', label: 'Light', Icon: Sun },
  { mode: 'system', label: 'System', Icon: Monitor },
] as const satisfies readonly { mode: ThemeMode; label: string; Icon: typeof Moon }[];

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const SKIP_BACK_OPTIONS = [10, 15, 30, 45];
const SKIP_FORWARD_OPTIONS = [15, 30, 45, 60];

export function SettingsView({
  user,
  preferences,
  syncing,
  downloads = [],
  storageUsage,
  isOnline = true,
  pendingSyncCount = 0,
  onUpdatePreferences,
  onSyncNow,
  onRemoveDownload,
  onLogout,
  onSignedOut,
}: SettingsViewProps) {
  const [showStats, setShowStats] = useState(false);
  if (showStats) {
    return <StatsView isOnline={isOnline} onBack={() => setShowStats(false)} />;
  }

  return (
    <div className="space-y-6 pb-8">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold tracking-tight text-[var(--text-primary)]">
          Settings
        </h1>
      </div>

      {/* Profile Card */}
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-full bg-[var(--accent-soft)] flex items-center justify-center shrink-0">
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
          className="px-3 py-2 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center gap-1.5 cursor-pointer shrink-0"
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

      <AuthSessions isOnline={isOnline} onSignedOut={onSignedOut} />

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

        <div className="grid grid-cols-3 gap-2" role="group" aria-label="Theme">
          {THEME_OPTIONS.map(({ mode, label, Icon }) => {
            const active = preferences.theme === mode;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => onUpdatePreferences({ theme: mode })}
                className={`rounded-xl px-1.5 py-3 text-sm font-semibold flex items-center justify-center gap-1.5 border cursor-pointer transition ${
                  active
                    ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] border-[var(--accent)]'
                    : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{label}</span>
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
          <label className="block text-xs font-medium text-[var(--text-secondary)]">
            Default Playback Speed
          </label>
          <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
            {SPEED_OPTIONS.map((spd) => {
              const active = preferences.defaultSpeed === spd;
              return (
                <button
                  key={spd}
                  type="button"
                  aria-pressed={active}
                  onClick={() => onUpdatePreferences({ defaultSpeed: spd })}
                  className={`rounded-xl py-2 text-xs font-semibold border cursor-pointer ${
                    active
                      ? 'bg-[var(--accent)] text-[var(--accent-contrast)] border-transparent'
                      : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                  }`}
                >
                  {spd}x
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-2">
            <label className="block text-xs font-medium text-[var(--text-secondary)]">
              Skip Back Interval
            </label>
            <div
              className="grid grid-cols-4 gap-1.5"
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
                    className={`rounded-xl py-2 text-xs font-semibold border cursor-pointer ${
                      active
                        ? 'bg-[var(--accent)] text-[var(--accent-contrast)] border-transparent'
                        : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                    }`}
                  >
                    {sec}s
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <label className="block text-xs font-medium text-[var(--text-secondary)]">
              Skip Forward Interval
            </label>
            <div
              className="grid grid-cols-4 gap-1.5"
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
                    className={`rounded-xl py-2 text-xs font-semibold border cursor-pointer ${
                      active
                        ? 'bg-[var(--accent)] text-[var(--accent-contrast)] border-transparent'
                        : 'bg-[var(--bg-surface-elevated)] text-[var(--text-primary)] border-[var(--border-subtle)]'
                    }`}
                  >
                    {sec}s
                  </button>
                );
              })}
            </div>
          </div>
        </div>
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
                className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[var(--text-primary)] truncate">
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
                    className="px-2.5 py-1.5 rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-xs font-medium text-red-400 hover:bg-red-500/10 flex items-center gap-1 cursor-pointer shrink-0"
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
      <section className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-4 flex items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
            Profile Sync
            {!isOnline && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[10px] font-semibold text-amber-400">
                <WifiOff className="w-3 h-3" />
                Offline
              </span>
            )}
          </h2>
          <p className="text-xs text-[var(--text-secondary)]">
            {pendingSyncCount > 0
              ? `${pendingSyncCount} pending ${pendingSyncCount === 1 ? 'change' : 'changes'} queued for reconnect`
              : preferences.updatedAt > 0
                ? `Last synced ${new Date(preferences.updatedAt).toLocaleTimeString()}`
                : 'Using default preferences'}
          </p>
        </div>
        <button
          type="button"
          onClick={onSyncNow}
          disabled={syncing}
          className="px-3.5 py-2 rounded-xl bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
          Sync Now
        </button>
      </section>
    </div>
  );
}
