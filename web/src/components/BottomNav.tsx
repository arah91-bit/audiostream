import {
  Compass,
  Headphones,
  Home,
  Settings,
} from 'lucide-react';

export type NavTab = 'home' | 'browse' | 'saved' | 'settings';

interface BottomNavProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  hasSession: boolean;
  persistentPlayerTab?: boolean;
  expanded?: boolean;
  onOpenNowPlaying: () => void;
}

export function BottomNav({
  activeTab,
  onSelectTab,
  hasSession,
  persistentPlayerTab = false,
  expanded = false,
  onOpenNowPlaying,
}: BottomNavProps) {
  return (
    <nav
      aria-label="Primary"
      className={`${expanded ? 'relative shrink-0 z-10' : 'fixed bottom-0 inset-x-0 z-30'} pb-[env(safe-area-inset-bottom)] border-t border-[var(--border-subtle)] bg-[var(--bg-nav)] backdrop-blur-xl`}
    >
      <div className={`mx-auto grid h-16 max-w-lg items-center px-2 ${hasSession && !persistentPlayerTab ? 'grid-cols-3' : 'grid-cols-4'}`}>
        <NavButton
          label="Home"
          active={!expanded && activeTab === 'home'}
          onClick={() => onSelectTab('home')}
          icon={<Home className="size-5" />}
        />
        <NavButton
          label="Browse"
          active={!expanded && activeTab === 'browse'}
          onClick={() => onSelectTab('browse')}
          icon={<Compass className="size-5" />}
        />
        {(!hasSession || persistentPlayerTab) && (
          <NavButton
            label="Now Playing"
            active={expanded}
            onClick={onOpenNowPlaying}
            icon={<Headphones className="size-5" />}
          />
        )}
        <NavButton
          label="Settings"
          active={!expanded && (activeTab === 'settings' || activeTab === 'saved')}
          onClick={() => onSelectTab('settings')}
          icon={<Settings className="size-5" />}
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
      className={`flex min-h-12 flex-col items-center justify-center gap-1 rounded-xl py-1.5 cursor-pointer transition-colors ${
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
