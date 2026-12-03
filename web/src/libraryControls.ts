import type {
  LibraryLayoutMode,
  LibrarySortOption,
  LibraryStatusFilter,
} from '@audiostream/shared';

export interface LibraryViewControls {
  statusFilter: LibraryStatusFilter;
  sortBy: LibrarySortOption;
  sortReversed: boolean;
  layout: LibraryLayoutMode;
}

export const DEFAULT_SAVED_VIEW_CONTROLS: LibraryViewControls = {
  statusFilter: 'all',
  sortBy: 'recently-added',
  sortReversed: false,
  layout: 'list',
};

export const DEFAULT_COLLECTION_VIEW_CONTROLS: LibraryViewControls = {
  statusFilter: 'all',
  sortBy: 'featured',
  sortReversed: false,
  layout: 'grid',
};

export const LIBRARY_STATUS_FILTERS: readonly {
  value: LibraryStatusFilter;
  label: string;
}[] = [
  { value: 'all', label: 'All' },
  { value: 'in-progress', label: 'In Progress' },
  { value: 'unstarted', label: 'Unstarted' },
  { value: 'finished', label: 'Finished' },
  { value: 'downloaded', label: 'Downloaded' },
];

export const LIBRARY_SORT_OPTIONS: readonly {
  value: Exclude<LibrarySortOption, 'featured'>;
  label: string;
}[] = [
  { value: 'last-played', label: 'Last Played' },
  { value: 'recently-added', label: 'Recently Added' },
  { value: 'title', label: 'Title' },
  { value: 'author', label: 'Author' },
  { value: 'progress', label: 'Progress' },
  { value: 'duration', label: 'Duration' },
];

const VALID_FILTERS = new Set<string>(LIBRARY_STATUS_FILTERS.map((f) => f.value));
const VALID_SORTS = new Set<string>([
  'featured',
  ...LIBRARY_SORT_OPTIONS.map((s) => s.value),
]);

const STORAGE_PREFIX = 'audiostream:library-controls:';

export function readLibraryViewControls(
  viewKey: string,
  defaults: LibraryViewControls
): LibraryViewControls {
  if (typeof localStorage === 'undefined') return defaults;
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${viewKey}`);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<LibraryViewControls>;
    return {
      statusFilter:
        parsed.statusFilter && VALID_FILTERS.has(parsed.statusFilter)
          ? parsed.statusFilter
          : defaults.statusFilter,
      sortBy:
        parsed.sortBy && VALID_SORTS.has(parsed.sortBy)
          ? parsed.sortBy
          : defaults.sortBy,
      sortReversed:
        typeof parsed.sortReversed === 'boolean'
          ? parsed.sortReversed
          : defaults.sortReversed,
      layout:
        parsed.layout === 'grid' || parsed.layout === 'list'
          ? parsed.layout
          : defaults.layout,
    };
  } catch {
    return defaults;
  }
}

export function writeLibraryViewControls(
  viewKey: string,
  controls: LibraryViewControls
): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${viewKey}`, JSON.stringify(controls));
  } catch {
    // Ignore storage quota errors
  }
}
