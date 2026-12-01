import {
  Bookmark,
  Compass,
  Headphones,
  Home,
  Pause,
  Play,
  Settings,
} from 'lucide-react';
import type { PlaybackSession } from '@audiostream/shared';

export type NavTab = 'home' | 'browse' | 'saved' | 'settings';

export interface ActivePlaybackState {
  playing: boolean;
  globalTime: number;
  duration: number;
}

interface BottomNavProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  session: PlaybackSession | null;
  playback: ActivePlaybackState;
  onOpenNowPlaying: () => void;
}

const RING_RADIUS = 22;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function BottomNav({
  activeTab,
  onSelectTab,
  session,
  playback,
  onOpenNowPlaying,
}: BottomNavProps) {
  const ratio =
    session && playback.duration > 0
      ? Math.max(0, Math.min(1, playback.globalTime / playback.duration))
      : 0;
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - ratio);

  return (
    <nav
      aria-label="Primary"
      className="fixed bottom-0 inset-x-0 z-30 pb-[env(safe-area-inset-bottom)] border-t border-[var(--border-subtle)] bg-[var(--bg-nav)] backdrop-blur-xl"
    >
      <div className="max-w-lg mx-auto grid grid-cols-5 items-center h-16 px-2">
        <NavButton
          label="Home"
          active={activeTab === 'home'}
          onClick={() => onSelectTab('home')}
          icon={<Home className="w-5 h-5" />}
        />

        <NavButton
          label="Browse"
          active={activeTab === 'browse'}
          onClick={() => onSelectTab('browse')}
          icon={<Compass className="w-5 h-5" />}
        />

        {/* Center Now Playing launcher with cover thumbnail & live progress ring */}
        <div className="flex justify-center">
          <button
            type="button"
            onClick={onOpenNowPlaying}
            aria-label={
              session
                ? `Now Playing: ${session.title} (${playback.playing ? 'Playing' : 'Paused'})`
                : 'Now Playing'
            }
            className="relative -mt-4 w-14 h-14 rounded-full flex items-center justify-center bg-[var(--bg-surface-elevated)] border border-[var(--border-subtle)] shadow-lg cursor-pointer transition-transform active:scale-95"
          >
            <svg
              className="absolute inset-0 w-full h-full -rotate-90 pointer-events-none"
              viewBox="0 0 52 52"
              aria-hidden="true"
            >
              <circle
                cx="26"
                cy="26"
                r={RING_RADIUS}
                fill="none"
                stroke="var(--border-subtle)"
                strokeWidth="3"
              />
              {session && (
                <circle
                  cx="26"
                  cy="26"
                  r={RING_RADIUS}
                  fill="none"
                  stroke="var(--ambient-accent, var(--accent))"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={strokeDashoffset}
                  data-testid="now-playing-progress-ring"
                />
              )}
            </svg>

            {session ? (
              <div className="relative w-10 h-10 rounded-full overflow-hidden bg-[var(--bg-surface)]">
                <img
                  src={session.coverUrl}
                  alt={session.title}
                  className="w-full h-full object-cover"
                />
                <span
                  className="absolute inset-0 bg-black/35 flex items-center justify-center text-white"
                  data-testid="now-playing-state-badge"
                >
                  {playback.playing ? (
                    <Pause className="w-3.5 h-3.5 fill-current" />
                  ) : (
                    <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                  )}
                </span>
              </div>
            ) : (
              <Headphones className="w-5 h-5 text-[var(--text-secondary)]" />
            )}
          </button>
        </div>

        <NavButton
          label="Saved"
          active={activeTab === 'saved'}
          onClick={() => onSelectTab('saved')}
          icon={<Bookmark className="w-5 h-5" />}
        />

        <NavButton
          label="Settings"
          active={activeTab === 'settings'}
          onClick={() => onSelectTab('settings')}
          icon={<Settings className="w-5 h-5" />}
        />
      </div>
    </nav>
  );
}

function NavButton({
  label,
  active,
  onClick,
  icon,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      className={`flex flex-col items-center justify-center gap-1 py-1.5 cursor-pointer transition-colors ${
        active
          ? 'text-[var(--accent)] font-semibold'
          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
      }`}
    >
      {icon}
      <span className="text-[11px] leading-none">{label}</span>
    </button>
  );
}
