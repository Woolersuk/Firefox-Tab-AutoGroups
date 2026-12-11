import { CLOSE_TABS_SCOPE_GROUP, DEFAULT_GROUP_COLOUR } from "../shared/constants.js";
import { getCloseTargetTabIds } from "../shared/closeTabs.js";
import { findMatchingGroup } from "../shared/matching.js";
import {
  getGroups,
  getSettings,
  migrateStorage,
  recordStats
} from "../shared/storage.js";

const AUTO_ORGANISE_ALARM_PREFIX = "auto-organise-window-";
const TAB_SYNC_ALARM_PREFIX = "tab-sync-";
const TAB_SYNC_RETRY_DELAYS_MS = [0, 150, 400, 900];
const CLOSE_OTHER_TABS_IN_GROUP_MENU_ID = "close-other-tabs-in-group";

function isTabInSplitView(tab) {
  const splitViewNoneId = Number.isInteger(chrome.tabs?.SPLIT_VIEW_ID_NONE)
    ? chrome.tabs.SPLIT_VIEW_ID_NONE
    : -1;

  return Number.isInteger(tab?.splitViewId) && tab.splitViewId !== splitViewNoneId;
}

function getAutoOrganiseAlarmName(windowId) {
  return `${AUTO_ORGANISE_ALARM_PREFIX}${windowId}`;
}

function getTabSyncAlarmName(tabId, attempt) {
  return `${TAB_SYNC_ALARM_PREFIX}${tabId}-${attempt}`;
}

function shouldResyncTabOnUpdate(changeInfo) {
  return (
    changeInfo.url != null ||
    changeInfo.status === "complete" ||
    changeInfo.splitViewId != null
  );
}

const namedGroupLocks = new Map();

function withNamedGroupLock(windowId, groupName, task) {
  const key = `${windowId}:${groupName}`;
  const previous = namedGroupLocks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(() => task());
  const tracked = run
    .catch(() => {})
    .finally(() => {
      if (namedGroupLocks.get(key) === tracked) {
        namedGroupLocks.delete(key);
      }
    });
  namedGroupLocks.set(key, tracked);
  return run;
}

async function removeTabGroupIfEmpty(groupId) {
  // Firefox's tabGroups API has no remove() (only get/move/query/update),
  // and closed groups are not addressable via the API at all, so this is a
  // best-effort cleanup where the host supports it. In Firefox it is a
  // no-op and an emptied group becomes a reopenable closed group.
  if (groupId == null || typeof chrome.tabGroups?.remove !== "function") {
    return false;
  }

  try {
    const tabs = await chrome.tabs.query({ groupId });
    if (tabs.length > 0) {
      return false;
    }

    await chrome.tabGroups.remove(groupId);
    return true;
  } catch {
    return false;
  }
}

async function filterTabIdsPresentInWindow(windowId, tabIds) {
  // Tab snapshots taken at the start of organiseWindow can go stale while
  // it runs (e.g. the user drags a tab to another window mid-organise).
  // Moving/grouping such a tab by its old window's ID would pull it back
  // across windows, so always re-check presence immediately before acting.
  const currentTabs = await chrome.tabs.query({ windowId });
  const presentTabIds = new Set(currentTabs.map((tab) => tab.id));
  return tabIds.filter((tabId) => presentTabIds.has(tabId));
}

async function consolidateNamedGroups(windowId, groupName, colour) {
  const existingGroups = await chrome.tabGroups.query({ windowId });
  const namedGroups = existingGroups
    .filter((group) => group.title === groupName)
    .sort((left, right) => left.id - right.id);

  if (namedGroups.length === 0) {
    return null;
  }

  const primary = namedGroups[0];

  for (const duplicate of namedGroups.slice(1)) {
    const duplicateTabs = await chrome.tabs.query({
      windowId,
      groupId: duplicate.id
    });

    if (duplicateTabs.length > 0) {
      await chrome.tabs.group({
        groupId: primary.id,
        tabIds: duplicateTabs.map((tab) => tab.id)
      });
    }

    await removeTabGroupIfEmpty(duplicate.id);
  }

  await chrome.tabGroups.update(primary.id, {
    title: groupName,
    color: colour || DEFAULT_GROUP_COLOUR
  });
  return primary.id;
}

async function findOrCreateNamedGroupUnlocked(windowId, groupName, colour, tabId) {
  const existingGroups = await chrome.tabGroups.query({ windowId });
  const matchedGroup = existingGroups.find((group) => group.title === groupName) || null;

  if (matchedGroup?.id != null) {
    await chrome.tabGroups.update(matchedGroup.id, {
      title: groupName,
      color: colour || DEFAULT_GROUP_COLOUR
    });
    return (await consolidateNamedGroups(windowId, groupName, colour)) || matchedGroup.id;
  }

  const groupId = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(groupId, {
    title: groupName,
    color: colour || DEFAULT_GROUP_COLOUR
  });
  return (await consolidateNamedGroups(windowId, groupName, colour)) || groupId;
}

async function findOrCreateNamedGroup(windowId, groupName, colour, tabId) {
  return withNamedGroupLock(windowId, groupName, () =>
    findOrCreateNamedGroupUnlocked(windowId, groupName, colour, tabId)
  );
}

async function syncTabGroupForTab(tabId) {
  if (tabId == null) {
    return;
  }

  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return;
  }

  if (!tab?.id || !tab.url || tab.pinned || tab.windowId === chrome.windows.WINDOW_ID_NONE) {
    return;
  }

  if (isTabInSplitView(tab)) {
    return;
  }

  const groups = await getGroups();
  const matchedRuleGroup = findMatchingGroup(tab.url, groups);

  if (!matchedRuleGroup) {
    if (tab.groupId != null && tab.groupId >= 0) {
      const previousGroupId = tab.groupId;
      await chrome.tabs.ungroup(tab.id);
      await removeTabGroupIfEmpty(previousGroupId);
    }
    return;
  }

  const targetGroupId = await findOrCreateNamedGroup(
    tab.windowId,
    matchedRuleGroup.name,
    matchedRuleGroup.color,
    tab.id
  );

  if (tab.groupId !== targetGroupId) {
    const previousGroupId = tab.groupId;
    await chrome.tabs.group({
      groupId: targetGroupId,
      tabIds: [tab.id]
    });
    if (previousGroupId != null && previousGroupId >= 0) {
      await removeTabGroupIfEmpty(previousGroupId);
    }
  }

  await chrome.tabGroups.update(targetGroupId, {
    title: matchedRuleGroup.name,
    color: matchedRuleGroup.color || DEFAULT_GROUP_COLOUR
  });
}

async function scheduleTabGroupSync(tabId, delays = TAB_SYNC_RETRY_DELAYS_MS) {
  if (tabId == null) {
    return;
  }

  const alarmNames = delays.map((delayMs, index) => getTabSyncAlarmName(tabId, index));
  await Promise.all(alarmNames.map((alarmName) => chrome.alarms.clear(alarmName)));

  for (const [index, delayMs] of delays.entries()) {
    chrome.alarms.create(getTabSyncAlarmName(tabId, index), {
      when: Date.now() + delayMs
    });
  }
}

async function mergeDuplicateGroups(windowId, groupsByName) {
  const existingGroups = await chrome.tabGroups.query({ windowId });
  let duplicateGroupsResolved = 0;

  for (const [name, desiredGroup] of groupsByName.entries()) {
    const namedGroups = existingGroups
      .filter((group) => group.title === name)
      .sort((left, right) => left.id - right.id);

    if (namedGroups.length === 0) {
      continue;
    }

    const primary = namedGroups[0];
    const duplicates = namedGroups.slice(1);
    const duplicateIds = duplicates.map((group) => group.id);

    for (const duplicate of duplicates) {
      const tabs = await chrome.tabs.query({
        windowId,
        groupId: duplicate.id
      });

      if (tabs.length > 0) {
        await chrome.tabs.group({
          groupId: primary.id,
          tabIds: tabs.map((tab) => tab.id)
        });
      }

      await removeTabGroupIfEmpty(duplicate.id);
    }

    await chrome.tabGroups.update(primary.id, {
      title: name,
      color: desiredGroup.group?.color || DEFAULT_GROUP_COLOUR
    });

    if (duplicateIds.length > 0) {
      duplicateGroupsResolved += duplicateIds.length;
    }
  }

  return duplicateGroupsResolved;
}

async function organiseWindow(windowId, mode = "manual", scope = "current") {
  const groups = await getGroups();
  const tabs = await chrome.tabs.query({ windowId });
  const groupedTabs = new Map();
  const unmatchedGroupedTabIds = [];
  const tabIndexById = new Map(
    tabs
      .filter((tab) => tab.id != null)
      .map((tab) => [tab.id, tab.index])
  );

  for (const tab of tabs) {
    if (!tab.id || !tab.url || tab.pinned || isTabInSplitView(tab)) {
      continue;
    }

    const group = findMatchingGroup(tab.url, groups);
    if (!group) {
      if (tab.groupId != null && tab.groupId >= 0) {
        unmatchedGroupedTabIds.push(tab.id);
      }
      continue;
    }

    if (!groupedTabs.has(group.name)) {
      groupedTabs.set(group.name, {
        group,
        tabIds: []
      });
    }

    groupedTabs.get(group.name).tabIds.push(tab.id);
  }

  if (unmatchedGroupedTabIds.length > 0) {
    const presentUnmatchedTabIds = await filterTabIdsPresentInWindow(
      windowId,
      unmatchedGroupedTabIds
    );

    if (presentUnmatchedTabIds.length > 0) {
      const groupIdByTabId = new Map(
        tabs.filter((tab) => tab.id != null).map((tab) => [tab.id, tab.groupId])
      );
      const previousGroupIds = [
        ...new Set(
          presentUnmatchedTabIds
            .map((tabId) => groupIdByTabId.get(tabId))
            .filter((groupId) => groupId != null && groupId >= 0)
        )
      ];
      await chrome.tabs.ungroup(presentUnmatchedTabIds);
      for (const previousGroupId of previousGroupIds) {
        await removeTabGroupIfEmpty(previousGroupId);
      }
    }
  }

  const duplicateGroupsResolved = await mergeDuplicateGroups(windowId, groupedTabs);
  const orderedEntries = [...groupedTabs.entries()].sort((left, right) => {
    const orderDifference = (left[1].group.order || 0) - (right[1].group.order || 0);
    if (orderDifference !== 0) {
      return orderDifference;
    }

    return left[1].group.name.localeCompare(right[1].group.name);
  });

  const orderedTabIds = orderedEntries.flatMap(([, entry]) => entry.tabIds);
  if (orderedTabIds.length > 0) {
    const anchorIndex = Math.min(
      ...orderedTabIds
        .map((tabId) => tabIndexById.get(tabId))
        .filter((index) => Number.isInteger(index))
    );

    if (Number.isInteger(anchorIndex)) {
      let targetIndex = anchorIndex;
      for (const [, entry] of orderedEntries) {
        const presentTabIds = await filterTabIdsPresentInWindow(windowId, entry.tabIds);
        if (presentTabIds.length === 0) {
          continue;
        }

        await chrome.tabs.move(presentTabIds, {
          windowId,
          index: targetIndex
        });
        targetIndex += presentTabIds.length;
      }
    }
  }

  const existingGroups = await chrome.tabGroups.query({ windowId });
  let tabsGrouped = 0;

  for (const [name, entry] of orderedEntries) {
    const presentTabIds = await filterTabIdsPresentInWindow(windowId, entry.tabIds);
    if (presentTabIds.length === 0) {
      continue;
    }

    const matchedGroup =
      existingGroups.find((tabGroup) => tabGroup.title === name) || null;

    let groupId = matchedGroup?.id;
    if (groupId == null) {
      groupId = await chrome.tabs.group({
        tabIds: [presentTabIds[0]]
      });
    }

    await chrome.tabGroups.update(groupId, {
      title: name,
      color: entry.group.color || DEFAULT_GROUP_COLOUR
    });

    await chrome.tabs.group({
      groupId,
      tabIds: presentTabIds
    });

    await chrome.tabGroups.update(groupId, {
      title: name,
      color: entry.group.color || DEFAULT_GROUP_COLOUR
    });

    groupId = (await consolidateNamedGroups(windowId, name, entry.group.color)) || groupId;

    tabsGrouped += presentTabIds.length;
  }

  await recordStats({
    mode,
    scope,
    tabsGrouped,
    duplicateGroupsResolved
  });
}

async function organiseAllWindows(mode = "manual") {
  const windows = await chrome.windows.getAll({});
  for (const windowInfo of windows) {
    await organiseWindow(windowInfo.id, mode, "all");
  }
}

async function scheduleAutoOrganise(windowId) {
  if (windowId == null || windowId === chrome.windows.WINDOW_ID_NONE) {
    return;
  }

  const settings = await getSettings();
  if (!settings.autoOrganise) {
    return;
  }

  const alarmName = getAutoOrganiseAlarmName(windowId);
  await chrome.alarms.clear(alarmName);
  if (settings.autoOrganiseDelayMs <= 0) {
    organiseWindow(windowId, "auto", "current").catch(() => {});
    return;
  }

  chrome.alarms.create(alarmName, {
    when: Date.now() + settings.autoOrganiseDelayMs
  });
}

async function clearAutoOrganiseAlarms() {
  const alarms = await chrome.alarms.getAll();
  await Promise.all(
    alarms
      .filter((alarm) => alarm.name.startsWith(AUTO_ORGANISE_ALARM_PREFIX))
      .map((alarm) => chrome.alarms.clear(alarm.name))
  );
}

async function refreshAutoOrganiseSchedules() {
  const settings = await getSettings();

  if (!settings.autoOrganise) {
    await clearAutoOrganiseAlarms();
    return;
  }

  const windows = await chrome.windows.getAll({});
  await Promise.all(windows.map((windowInfo) => scheduleAutoOrganise(windowInfo.id)));
}

function getMenusApi() {
  return (
    globalThis.browser?.menus ??
    globalThis.chrome?.contextMenus ??
    globalThis.chrome?.menus ??
    null
  );
}

let closeTabsMenusRefreshPromise = null;

function refreshCloseTabsMenus() {
  if (!closeTabsMenusRefreshPromise) {
    closeTabsMenusRefreshPromise = rebuildCloseTabsMenus().finally(() => {
      closeTabsMenusRefreshPromise = null;
    });
  }

  return closeTabsMenusRefreshPromise;
}

async function rebuildCloseTabsMenus() {
  const menusApi = getMenusApi();
  if (!menusApi?.create || !menusApi?.removeAll) {
    return;
  }

  const settings = await getSettings();
  await menusApi.removeAll();

  if (settings.closeTabsScope !== CLOSE_TABS_SCOPE_GROUP) {
    return;
  }

  await menusApi.create({
    id: CLOSE_OTHER_TABS_IN_GROUP_MENU_ID,
    title: "Close other tabs in this group",
    contexts: ["tab"]
  });
}

async function handleCloseTabsMenuClick(info, tab) {
  if (info?.menuItemId !== CLOSE_OTHER_TABS_IN_GROUP_MENU_ID) {
    return;
  }

  let sourceTab = tab ?? info.tab ?? null;

  if (sourceTab?.id == null) {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    sourceTab = activeTab || null;
  }

  if (sourceTab?.id == null || sourceTab?.windowId == null) {
    return;
  }

  const settings = await getSettings();
  const tabs = await chrome.tabs.query({ windowId: sourceTab.windowId });
  const freshSourceTab = tabs.find((candidate) => candidate.id === sourceTab.id) || sourceTab;
  const tabIdsToClose = getCloseTargetTabIds(tabs, freshSourceTab, settings.closeTabsScope);

  if (tabIdsToClose.length > 0) {
    await chrome.tabs.remove(tabIdsToClose);
  }
}

function addCloseTabsMenuListener() {
  const menusApi = getMenusApi();
  if (!menusApi?.onClicked?.addListener) {
    return;
  }

  menusApi.onClicked.addListener((info, tab) => {
    handleCloseTabsMenuClick(info, tab).catch(() => {});
  });
}

function addAutoListeners() {
  chrome.tabs.onCreated.addListener((tab) => {
    scheduleAutoOrganise(tab.windowId);
    scheduleTabGroupSync(tab.id).catch(() => {});
  });
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (shouldResyncTabOnUpdate(changeInfo)) {
      scheduleTabGroupSync(tabId).catch(() => {});
      scheduleAutoOrganise(tab.windowId);
    }
  });
  chrome.tabs.onMoved.addListener((tabId, moveInfo) => scheduleAutoOrganise(moveInfo.windowId));
  chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
    if (!removeInfo.isWindowClosing) {
      scheduleAutoOrganise(removeInfo.windowId);
    }
  });
  chrome.tabs.onAttached.addListener((tabId, attachInfo) => {
    scheduleTabGroupSync(tabId).catch(() => {});
    scheduleAutoOrganise(attachInfo.newWindowId);
  });

  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name.startsWith(TAB_SYNC_ALARM_PREFIX)) {
      const suffix = alarm.name.slice(TAB_SYNC_ALARM_PREFIX.length);
      const separatorIndex = suffix.indexOf("-");
      const tabId = Number(separatorIndex >= 0 ? suffix.slice(0, separatorIndex) : suffix);
      if (!Number.isNaN(tabId)) {
        syncTabGroupForTab(tabId).catch(() => {});
      }
      return;
    }

    if (!alarm.name.startsWith(AUTO_ORGANISE_ALARM_PREFIX)) {
      return;
    }

    const windowId = Number(alarm.name.slice(AUTO_ORGANISE_ALARM_PREFIX.length));
    if (Number.isNaN(windowId)) {
      return;
    }

    organiseWindow(windowId, "auto", "current").catch(() => {});
  });
}

chrome.runtime.onInstalled.addListener(() => {
  migrateStorage()
    .then(() => Promise.all([refreshAutoOrganiseSchedules(), refreshCloseTabsMenus()]))
    .catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  migrateStorage()
    .then(() => Promise.all([refreshAutoOrganiseSchedules(), refreshCloseTabsMenus()]))
    .catch(() => {});
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync" || !changes.settings) {
    return;
  }

  refreshAutoOrganiseSchedules().catch(() => {});
  refreshCloseTabsMenus().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "organiseCurrent") {
    chrome.windows.getCurrent({}, async (windowInfo) => {
      await organiseWindow(windowInfo.id, "manual", "current");
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.action === "organiseAll") {
    organiseAllWindows("manual").then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.action === "getTabGroupDiagnostics") {
    chrome.windows.getCurrent({}, async (windowInfo) => {
      const tabGroups = await chrome.tabGroups.query({ windowId: windowInfo.id });
      const diagnostics = tabGroups
        .sort((left, right) => left.id - right.id)
        .map((group) => ({
          id: group.id,
          title: group.title || "",
          color: group.color,
          collapsed: Boolean(group.collapsed)
        }));

      sendResponse({ ok: true, windowId: windowInfo.id, groups: diagnostics });
    });
    return true;
  }

  if (message.action === "refreshAutoOrganise") {
    refreshAutoOrganiseSchedules().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.action === "refreshCloseTabsMenus") {
    refreshCloseTabsMenus()
      .catch(() => {})
      .then(() => sendResponse({ ok: true }));
    return true;
  }

  return false;
});

addAutoListeners();
addCloseTabsMenuListener();
refreshAutoOrganiseSchedules().catch(() => {});
refreshCloseTabsMenus().catch(() => {});
