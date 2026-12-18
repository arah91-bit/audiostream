import { useId } from 'react';
import { ArrowUpDown, Check, LayoutGrid, List } from 'lucide-react';
import {
  COLLECTION_SORT_OPTIONS,
  LIBRARY_SORT_OPTIONS,
  LIBRARY_STATUS_FILTERS,
  type LibraryViewControls,
} from '../libraryControls';

interface LibraryControlsBarProps {
  controls: LibraryViewControls;
  onChange: (next: LibraryViewControls) => void;
  defaultSortLabel?: string;
}

/**
 * Shared sticky filter chips, sort + reverse controls, and Grid/List layout toggle
 * for SavedView and CatalogCollectionView.
 */
export function LibraryControlsBar({
  controls,
  onChange,
  defaultSortLabel,
}: LibraryControlsBarProps) {
  const sortSelectId = useId();

  return (
    <div className="space-y-2.5">
      <div
        role="group"
        aria-label="Filter by status"
        className="flex flex-wrap gap-1.5 pb-0.5"
      >
        {LIBRARY_STATUS_FILTERS.map((chip) => {
          const active = controls.statusFilter === chip.value;
          return (
            <button
              key={chip.value}
              type="button"
              aria-pressed={active}
              onClick={() => onChange({ ...controls, statusFilter: chip.value })}
              className={`min-h-[44px] rounded-full px-3 py-1 text-xs font-semibold border transition cursor-pointer ${
                active
                  ? 'bg-[var(--accent)] border-[var(--accent)] text-[var(--accent-contrast)]'
                  : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {active && <Check className="mr-1 inline size-4" aria-hidden="true" />}{chip.label}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap min-w-0 items-center gap-2">
          <label
            htmlFor={sortSelectId}
            className="text-xs font-medium text-[var(--text-secondary)]"
          >
            Sort
          </label>
          <select
            id={sortSelectId}
            name="sort"
            value={controls.sortBy}
            onChange={(e) =>
              onChange({
                ...controls,
                sortBy: e.target.value as LibraryViewControls['sortBy'],
              })
            }
            className="min-h-[44px] max-w-full rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-2.5 py-1.5 text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent)] cursor-pointer"
          >
            {defaultSortLabel && (
              <option value="featured">{defaultSortLabel}</option>
            )}
            {defaultSortLabel && COLLECTION_SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
            {LIBRARY_SORT_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {defaultSortLabel && opt.value === 'recently-added' ? 'Newest Release' : opt.label}
              </option>
            ))}
          </select>

          <button
            type="button"
            aria-label="Reverse sort order"
            title="Reverse sort order"
            aria-pressed={controls.sortReversed}
            onClick={() =>
              onChange({ ...controls, sortReversed: !controls.sortReversed })
            }
            className={`size-[44px] rounded-xl border flex items-center justify-center transition cursor-pointer ${
              controls.sortReversed
                ? 'bg-[var(--accent-soft)] border-[var(--accent)]/50 text-[var(--accent)]'
                : 'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ArrowUpDown className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>

        <div
          role="group"
          aria-label="Layout"
          className="inline-flex rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] p-0.5"
        >
          <button
            type="button"
            aria-label="Grid view"
            title="Grid view"
            aria-pressed={controls.layout === 'grid'}
            onClick={() => onChange({ ...controls, layout: 'grid' })}
            className={`size-[44px] rounded-lg flex items-center justify-center transition cursor-pointer ${
              controls.layout === 'grid'
                ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <LayoutGrid className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="List view"
            title="List view"
            aria-pressed={controls.layout === 'list'}
            onClick={() => onChange({ ...controls, layout: 'list' })}
            className={`size-[44px] rounded-lg flex items-center justify-center transition cursor-pointer ${
              controls.layout === 'list'
                ? 'bg-[var(--accent)] text-[var(--accent-contrast)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <List className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
