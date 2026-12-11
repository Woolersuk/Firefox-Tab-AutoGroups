import { CLOSE_TABS_SCOPE_ALL } from "./constants.js";

export function isInTabGroup(tab) {
  return Number.isInteger(tab?.groupId) && tab.groupId >= 0;
}

/**
 * Pure helper computing which other tabs a group-scoped "close other
 * tabs" should remove.
 *
 * scope "group" (default): only tabs in the same tab group as the source.
 *   A source tab that is not in a group is treated as belonging to the
 *   ungrouped set, so grouped tabs are preserved.
 * scope "all": no group filtering (Firefox's built-in behaviour).
 *
 * Pinned tabs and the source tab itself are never returned.
 */
export function getCloseTargetTabIds(tabs, sourceTab, scope = "group") {
  if (!Array.isArray(tabs) || sourceTab?.id == null) {
    return [];
  }

  const restrictToGroup = scope !== CLOSE_TABS_SCOPE_ALL;
  const sourceInGroup = isInTabGroup(sourceTab);

  return tabs
    .filter((tab) => {
      if (tab?.id == null || tab.id === sourceTab.id || tab.pinned) {
        return false;
      }

      if (sourceTab.windowId != null && tab.windowId != null && tab.windowId !== sourceTab.windowId) {
        return false;
      }

      if (restrictToGroup) {
        if (sourceInGroup) {
          if (tab.groupId !== sourceTab.groupId) {
            return false;
          }
        } else if (isInTabGroup(tab)) {
          return false;
        }
      }

      return true;
    })
    .map((tab) => tab.id);
}
