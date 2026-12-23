export type SessionOrderMap = Record<string, string[]>;
export type SessionDropPosition = 'before' | 'after';

/**
 * Sort a host's sessions according to a persisted custom order.
 * Sessions listed in `savedOrder` appear first in that order; any new or
 * unlisted sessions are appended afterward preserving their original order.
 */
export function sortSessionsByOrder<T extends { sessionName: string }>(
  sessions: readonly T[],
  savedOrder?: readonly string[] | null,
): T[] {
  if (!savedOrder || savedOrder.length === 0 || sessions.length <= 1) {
    return [...sessions];
  }

  const rank = new Map<string, number>();
  for (let i = 0; i < savedOrder.length; i += 1) {
    const name = savedOrder[i];
    if (name && !rank.has(name)) {
      rank.set(name, i);
    }
  }

  if (rank.size === 0) {
    return [...sessions];
  }

  return sessions
    .map((session, originalIndex) => ({
      session,
      rank: rank.get(session.sessionName),
      originalIndex,
    }))
    .sort((a, b) => {
      if (a.rank !== undefined && b.rank !== undefined) {
        return a.rank - b.rank;
      }
      if (a.rank !== undefined) return -1;
      if (b.rank !== undefined) return 1;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.session);
}

/**
 * Return a new ordered list of session names with `draggedName` moved before
 * or after `targetName`. Unknown or identical names return a deduplicated copy.
 */
export function reorderSessionNames(
  orderedNames: readonly string[],
  draggedName: string,
  targetName: string,
  position: SessionDropPosition,
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const name of orderedNames) {
    if (name && !seen.has(name)) {
      seen.add(name);
      unique.push(name);
    }
  }

  if (!draggedName || !targetName || draggedName === targetName) {
    return unique;
  }
  if (!seen.has(draggedName) || !seen.has(targetName)) {
    return unique;
  }

  const withoutDragged = unique.filter((name) => name !== draggedName);
  const targetIdx = withoutDragged.indexOf(targetName);
  if (targetIdx === -1) {
    return unique;
  }

  const insertIdx = position === 'before' ? targetIdx : targetIdx + 1;
  withoutDragged.splice(insertIdx, 0, draggedName);
  return withoutDragged;
}

/**
 * Check whether dropping `draggedName` at `position` of `targetName` actually
 * changes the resulting session order (used to suppress redundant no-op drop indicators).
 */
export function wouldSessionReorderChange(
  orderedNames: readonly string[],
  draggedName: string,
  targetName: string,
  position: SessionDropPosition,
): boolean {
  if (!draggedName || !targetName || draggedName === targetName) {
    return false;
  }
  const next = reorderSessionNames(orderedNames, draggedName, targetName, position);
  if (next.length !== orderedNames.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    if (next[i] !== orderedNames[i]) return true;
  }
  return false;
}

/**
 * Preserve a renamed session's custom slot inside a persisted order list.
 */
export function renameSessionInOrder(
  savedOrder: readonly string[] | undefined,
  oldName: string,
  newName: string,
): string[] | undefined {
  if (!savedOrder) return undefined;
  if (!oldName || !newName || oldName === newName) {
    return [...savedOrder];
  }
  if (!savedOrder.includes(oldName)) {
    return [...savedOrder];
  }

  const next: string[] = [];
  const seen = new Set<string>();
  for (const name of savedOrder) {
    const mapped = name === oldName ? newName : name;
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      next.push(mapped);
    }
  }
  return next;
}
