import {
  isPlayerToolbarAction,
  PLAYER_TOOLBAR_ACTIONS,
  type PlayerToolbarAction,
} from '@audiostream/shared';

export function parsePlayerToolbarActions(value: unknown): PlayerToolbarAction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.length < 1 || value.length > PLAYER_TOOLBAR_ACTIONS.length) return undefined;
  const seen = new Set<PlayerToolbarAction>();
  const result: PlayerToolbarAction[] = [];
  for (const item of value) {
    if (!isPlayerToolbarAction(item) || seen.has(item)) {
      return undefined;
    }
    seen.add(item);
    result.push(item);
  }
  return result;
}
