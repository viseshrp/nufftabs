// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LIST_PAGE_PATH, STORAGE_KEYS, savedGroupMetadataStorageKey } from '../../entrypoints/shared/storage';
import { createMockChrome, setMockChrome } from '../helpers/mock_chrome';

const listHtml = readFileSync(join(process.cwd(), 'entrypoints', 'nufftabs', 'index.html'), 'utf-8');

async function waitForCondition(predicate: () => boolean, cycles = 80): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('Condition did not become true in expected microtask cycles.');
}

async function setupListPage(groups: Record<string, unknown[]>, groupMetadata: Record<string, unknown> = {}) {
  vi.resetModules();
  document.documentElement.innerHTML = listHtml;

  const savedTabsIndex = Object.keys(groups);
  const storagePayload: Record<string, unknown> = {
    [STORAGE_KEYS.savedTabsIndex]: savedTabsIndex,
    [STORAGE_KEYS.savedTabGroupMetadata]: groupMetadata,
  };
  for (const [key, tabs] of Object.entries(groups)) {
    storagePayload[`savedTabs:${key}`] = tabs;
  }

  const mock = createMockChrome({ initialStorage: storagePayload });
  setMockChrome(mock.chrome);

  const listUrl = mock.chrome.runtime.getURL(LIST_PAGE_PATH);
  const listWindow = mock.createWindow([listUrl]);
  mock.setCurrentTab(listWindow.tabs?.[0]?.id as number);

  globalThis.URL.createObjectURL = vi.fn(() => 'blob:mock');
  globalThis.URL.revokeObjectURL = vi.fn();
  HTMLAnchorElement.prototype.click = vi.fn();

  await import('../../entrypoints/nufftabs/index');
  await new Promise((resolve) => setTimeout(resolve, 0));

  return { mock, listUrl };
}

describe('list page actions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('renders the merge duplicates navbar button and reports no duplicates when already unique', async () => {
    await setupListPage({
      '1-1700000000000-a': [{ id: 'a', url: 'https://a.com', title: 'A', savedAt: 1 }],
      '1-1700000001000-b': [{ id: 'b', url: 'https://b.com', title: 'B', savedAt: 2 }],
    });

    const mergeDuplicates = document.querySelector<HTMLButtonElement>('#mergeDuplicates');
    expect(mergeDuplicates).not.toBeNull();
    mergeDuplicates?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('No duplicates found.');
  });

  it('merges global duplicates and keeps newest entries after confirmation', async () => {
    const { mock } = await setupListPage({
      '1-1700000000000-old': [{ id: 'old', url: 'https://dup.com', title: 'Old Duplicate', savedAt: 1 }],
      '1-1800000000000-new': [
        { id: 'new', url: 'https://dup.com', title: 'New Duplicate', savedAt: 2 },
        { id: 'new-2', url: 'https://unique.com', title: 'Unique', savedAt: 2 },
      ],
    });
    vi.stubGlobal('confirm', vi.fn(() => true));

    const mergeDuplicates = document.querySelector<HTMLButtonElement>('#mergeDuplicates');
    mergeDuplicates?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const savedIndex = mock.storageData[STORAGE_KEYS.savedTabsIndex];
    expect(savedIndex).toEqual(['1-1800000000000-new']);
    const remainingGroup = mock.storageData['savedTabs:1-1800000000000-new'] as Array<{ title: string; url: string }>;
    expect(remainingGroup).toHaveLength(2);
    expect(remainingGroup.find((tab) => tab.url === 'https://dup.com')?.title).toBe('New Duplicate');

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Removed 1 duplicate tab.');
  });

  it('cancels merge duplicates when confirmation is declined', async () => {
    const { mock } = await setupListPage({
      '1-1700000000000-old': [{ id: 'old', url: 'https://dup.com', title: 'Old Duplicate', savedAt: 1 }],
      '1-1800000000000-new': [{ id: 'new', url: 'https://dup.com', title: 'New Duplicate', savedAt: 2 }],
    });
    const originalSnapshot = JSON.parse(JSON.stringify(mock.storageData));
    vi.stubGlobal('confirm', vi.fn(() => false));

    const mergeDuplicates = document.querySelector<HTMLButtonElement>('#mergeDuplicates');
    mergeDuplicates?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mock.storageData).toEqual(originalSnapshot);
    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Merge duplicates canceled.');
  });

  it('pins a group, persists metadata, and sorts it above newer unpinned groups', async () => {
    const older = '1-1000-older';
    const newer = '1-2000-newer';
    const { mock } = await setupListPage({
      [older]: [{ id: 'old', url: 'https://old.example', title: 'Old', savedAt: 10 }],
      [newer]: [{ id: 'new', url: 'https://new.example', title: 'New', savedAt: 20 }],
    });
    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      callback(1);
      return 1;
    };

    expect(document.querySelector<HTMLElement>('.group-card')?.dataset.groupKey).toBe(newer);

    const olderPin = document.querySelector<HTMLButtonElement>(`[data-group-key="${older}"] button[data-action="toggle-pin"]`);
    olderPin?.click();

    await waitForCondition(() => {
      const metadata = mock.storageData[savedGroupMetadataStorageKey(older)] as { pinned?: boolean } | undefined;
      return metadata?.pinned === true && document.querySelector<HTMLElement>('.group-card')?.dataset.groupKey === older;
    });

    const metadata = mock.storageData[savedGroupMetadataStorageKey(older)] as { pinned?: boolean };
    expect(metadata.pinned).toBe(true);
    expect(document.querySelector<HTMLElement>(`[data-group-key="${older}"]`)?.classList.contains('is-pinned')).toBe(true);

    const pinnedButton = document.querySelector<HTMLButtonElement>(`[data-group-key="${older}"] button[data-action="toggle-pin"]`);
    expect(pinnedButton?.getAttribute('aria-pressed')).toBe('true');
    expect(pinnedButton?.getAttribute('aria-label')).toBe('Unpin group');
  });

  it('handles merge duplicate write failures safely', async () => {
    const { mock } = await setupListPage({
      '1-1700000000000-old': [{ id: 'old', url: 'https://dup.com', title: 'Old Duplicate', savedAt: 1 }],
      '1-1800000000000-new': [{ id: 'new', url: 'https://dup.com', title: 'New Duplicate', savedAt: 2 }],
    });
    vi.stubGlobal('confirm', vi.fn(() => true));
    mock.chrome.storage.local.set = async () => {
      throw new Error('boom');
    };

    const mergeDuplicates = document.querySelector<HTMLButtonElement>('#mergeDuplicates');
    mergeDuplicates?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Failed to merge duplicates.');
  });

  it('supports collapse, load more, delete single, delete group', async () => {
    const bigGroup = Array.from({ length: 210 }, (_, index) => ({
      id: `tab-${index}`,
      url: `https://example.com/${index}`,
      title: `Tab ${index}`,
      savedAt: 10 + index,
    }));

    await setupListPage({ '1': bigGroup, '2': [{ id: 'x', url: 'https://x.com', title: 'X', savedAt: 1 }] });

    const collapse = document.querySelector<HTMLButtonElement>('button[data-action="toggle-collapse"]');
    collapse?.click();
    const card = document.querySelector<HTMLElement>('.group-card');
    expect(card?.classList.contains('is-collapsed')).toBe(true);

    const loadMore = document.querySelector<HTMLButtonElement>('button[data-action="load-more"]');
    loadMore?.click();
    const items = document.querySelectorAll('li.item');
    expect(items.length).toBeGreaterThan(200);

    const deleteSingle = document.querySelector<HTMLButtonElement>('button[data-action="delete-single"]');
    deleteSingle?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Deleted 1 tab.');

    const deleteGroup = document.querySelector<HTMLButtonElement>('button[data-action="delete-group"]');
    deleteGroup?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const cards = document.querySelectorAll('.group-card');
    expect(cards.length).toBe(1);
  });

  it('supports export/import JSON and OneTab import', async () => {
    await setupListPage({
      '1': [{ id: 'a', url: 'https://example.com', title: 'Example', savedAt: 1 }],
    });

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();

    const exportJson = document.querySelector<HTMLButtonElement>('#exportJson');
    exportJson?.click();
    const jsonArea = document.querySelector<HTMLTextAreaElement>('#jsonArea');
    await waitForCondition(() => jsonArea?.value.includes('savedTabs') === true);
    expect(jsonArea?.value).toContain('savedTabs');

    if (jsonArea) {
      jsonArea.value = JSON.stringify([{ url: 'https://imported.com' }]);
    }
    const importJson = document.querySelector<HTMLButtonElement>('button#importJson');
    importJson?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const importJsonReplace = document.querySelector<HTMLButtonElement>('button#importJsonReplace');
    importJsonReplace?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    if (jsonArea) {
      jsonArea.value = 'https://valid.com | Valid\ninvalid';
    }
    const importOneTab = document.querySelector<HTMLButtonElement>('button#importOneTab');
    importOneTab?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('skipped');
  });

  it('exports and imports pinned group metadata with JSON backups', async () => {
    const exported = '1-1000-exported';
    const imported = '1-2000-imported';
    const { mock } = await setupListPage(
      {
        [exported]: [{ id: 'a', url: 'https://exported.example', title: 'Exported', savedAt: 1 }],
      },
      { [exported]: { pinned: true } },
    );

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();

    const exportJson = document.querySelector<HTMLButtonElement>('#exportJson');
    exportJson?.click();
    const jsonArea = document.querySelector<HTMLTextAreaElement>('#jsonArea');
    await waitForCondition(() => jsonArea?.value.includes('"groupMetadata"') === true);
    expect(jsonArea?.value).toContain('"groupMetadata"');
    expect(jsonArea?.value).toContain(exported);

    if (jsonArea) {
      jsonArea.value = JSON.stringify({
        savedTabs: {
          [imported]: [{ id: 'imp', url: 'https://imported.example', title: 'Imported', savedAt: 2 }],
        },
        groupMetadata: {
          [imported]: { pinned: true },
        },
      });
    }
    const importJson = document.querySelector<HTMLButtonElement>('button#importJson');
    importJson?.click();

    await waitForCondition(() => {
      const metadata = mock.storageData[savedGroupMetadataStorageKey(imported)] as { pinned?: boolean } | undefined;
      return metadata?.pinned === true;
    });

    const exportedMetadata = mock.storageData[savedGroupMetadataStorageKey(exported)] as { pinned?: boolean };
    const importedMetadata = mock.storageData[savedGroupMetadataStorageKey(imported)] as { pinned?: boolean };
    expect(exportedMetadata.pinned).toBe(true);
    expect(importedMetadata.pinned).toBe(true);
  });

  it('preserves existing collapse states and expands new groups on append import', async () => {
    const older = '1-1000-older';
    const newer = '1-2000-newer';
    const imported = '1-3000-imported';
    await setupListPage({
      [older]: [{ id: 'old', url: 'https://old.example', title: 'Old', savedAt: 10 }],
      [newer]: [{ id: 'new', url: 'https://new.example', title: 'New', savedAt: 20 }],
    });

    // Baseline for this test: initial render keeps newest open and collapses older groups.
    const olderCardBefore = document.querySelector<HTMLElement>(`[data-group-key="${older}"]`);
    const newerCardBefore = document.querySelector<HTMLElement>(`[data-group-key="${newer}"]`);
    expect(olderCardBefore?.classList.contains('is-collapsed')).toBe(true);
    expect(newerCardBefore?.classList.contains('is-collapsed')).toBe(false);

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();
    const jsonArea = document.querySelector<HTMLTextAreaElement>('#jsonArea');
    if (jsonArea) {
      jsonArea.value = JSON.stringify({
        savedTabs: {
          [imported]: [{ id: 'imp', url: 'https://imported.example', title: 'Imported', savedAt: 30 }],
        },
      });
    }
    const importJson = document.querySelector<HTMLButtonElement>('button#importJson');
    importJson?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const olderCardAfter = document.querySelector<HTMLElement>(`[data-group-key="${older}"]`);
    const newerCardAfter = document.querySelector<HTMLElement>(`[data-group-key="${newer}"]`);
    const importedCard = document.querySelector<HTMLElement>(`[data-group-key="${imported}"]`);
    expect(olderCardAfter?.classList.contains('is-collapsed')).toBe(true);
    expect(newerCardAfter?.classList.contains('is-collapsed')).toBe(false);
    expect(importedCard?.classList.contains('is-collapsed')).toBe(false);
  });

  it('keeps newly imported groups collapsed when collapse-all is active', async () => {
    const older = '1-1000-older';
    const newer = '1-2000-newer';
    const imported = '1-3000-imported';
    await setupListPage({
      [older]: [{ id: 'old', url: 'https://old.example', title: 'Old', savedAt: 10 }],
      [newer]: [{ id: 'new', url: 'https://new.example', title: 'New', savedAt: 20 }],
    });

    // Activate collapse-all first, then append-import another group.
    const collapseAll = document.querySelector<HTMLButtonElement>('#toggleCollapseAll');
    collapseAll?.click();

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();
    const jsonArea = document.querySelector<HTMLTextAreaElement>('#jsonArea');
    if (jsonArea) {
      jsonArea.value = JSON.stringify({
        savedTabs: {
          [imported]: [{ id: 'imp', url: 'https://imported.example', title: 'Imported', savedAt: 30 }],
        },
      });
    }
    const importJson = document.querySelector<HTMLButtonElement>('button#importJson');
    importJson?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const importedCard = document.querySelector<HTMLElement>(`[data-group-key="${imported}"]`);
    expect(importedCard?.classList.contains('is-collapsed')).toBe(true);
    expect(collapseAll?.getAttribute('aria-label')).toBe('Expand all groups');
  });

  it('silently rejects duplicates during JSON and OneTab imports when configured', async () => {
    const { mock } = await setupListPage({
      '1': [{ id: 'a', url: 'https://existing.com', title: 'Existing', savedAt: 1 }],
    });
    mock.storageData[STORAGE_KEYS.settings] = { excludePinned: true, duplicateTabsPolicy: 'reject' };

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();

    const jsonArea = document.querySelector<HTMLTextAreaElement>('#jsonArea');
    if (jsonArea) {
      jsonArea.value = JSON.stringify([{ url: 'https://existing.com' }, { url: 'https://new-json.com' }]);
    }
    const importJson = document.querySelector<HTMLButtonElement>('button#importJson');
    importJson?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    if (jsonArea) {
      jsonArea.value = 'https://existing.com | Existing Duplicate\nhttps://new-onetab.com | New OneTab';
    }
    const importOneTab = document.querySelector<HTMLButtonElement>('button#importOneTab');
    importOneTab?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const savedIndex = mock.storageData[STORAGE_KEYS.savedTabsIndex];
    if (!Array.isArray(savedIndex)) {
      throw new Error('Missing saved tabs index');
    }
    const urls = savedIndex.flatMap((groupKey) => {
      const group = mock.storageData[`savedTabs:${groupKey}`];
      if (!Array.isArray(group)) return [];
      return group.map((tab) => (tab && typeof tab === 'object' ? (tab as { url?: unknown }).url : undefined));
    });
    const existingUrls = urls.filter((url): url is string => typeof url === 'string' && url === 'https://existing.com');
    expect(existingUrls).toHaveLength(1);
    expect(urls).toContain('https://new-json.com');
    expect(urls).toContain('https://new-onetab.com');
  });

  it('shows error on invalid JSON import', async () => {
    await setupListPage({});

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();

    const jsonArea = document.querySelector<HTMLTextAreaElement>('#jsonArea');
    if (jsonArea) jsonArea.value = '{bad json';
    const importJson = document.querySelector<HTMLButtonElement>('button#importJson');
    importJson?.click();

    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Invalid JSON');
  });

  it('restores only the file import after a no-op OneTab import', async () => {
    await setupListPage({
      '1': [{ id: 'a', url: 'https://example.com', title: 'Example', savedAt: 1 }],
    });

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();

    const jsonArea = document.querySelector<HTMLTextAreaElement>('#jsonArea');
    if (jsonArea) {
      jsonArea.value = JSON.stringify({ savedTabs: 'bad' });
    }
    const importJson = document.querySelector<HTMLButtonElement>('button#importJson');
    importJson?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const fileInput = document.querySelector<HTMLInputElement>('#importFileInput');
    const fileButton = document.querySelector<HTMLButtonElement>('#importFile');
    const payload = new File([JSON.stringify([{ url: 'https://file.com' }])], 'tabs.json', {
      type: 'application/json',
    });
    if (fileInput) {
      Object.defineProperty(fileInput, 'files', { value: [payload] });
    }
    fileButton?.click();
    fileInput?.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.querySelectorAll('.group-card')).toHaveLength(2));

    if (jsonArea) {
      jsonArea.value = 'not-a-url';
    }
    const importOneTab = document.querySelector<HTMLButtonElement>('button#importOneTab');
    importOneTab?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('OneTab import: no valid links found.');

    const restoreGroup = document.querySelector<HTMLButtonElement>(
      '.group-card:not([data-group-key="1"]) button[data-action="restore-group"]',
    );
    restoreGroup?.click();
    await vi.waitFor(() => expect(document.querySelectorAll('.group-card')).toHaveLength(1));
    expect(status?.textContent).toContain('Restored all');
    expect(document.querySelector<HTMLElement>('.group-card')?.dataset.groupKey).toBe('1');
  });

  it('restores a large group (20+ tabs) from the UI in one action', async () => {
    const largeGroup = Array.from({ length: 25 }, (_, index) => ({
      id: `bulk-${index}`,
      url: `https://bulk-restore.example/${index}`,
      title: `Bulk ${index}`,
      savedAt: 100 + index,
    }));
    const { mock } = await setupListPage({ '1-bulk': largeGroup });

    const restoreGroup = document.querySelector<HTMLButtonElement>('button[data-action="restore-group"]');
    restoreGroup?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Restored all tabs.');

    const remainingGroups = document.querySelectorAll('.group-card');
    expect(remainingGroups.length).toBe(0);

    // Count only the restored bulk URLs so this remains stable even if other tabs exist.
    const restoredTabs = (await mock.chrome.tabs.query({})).filter((tab: chrome.tabs.Tab) =>
      typeof tab.url === 'string' && tab.url.startsWith('https://bulk-restore.example/'),
    );
    expect(restoredTabs).toHaveLength(25);
  });

  it('restores a very large group (50 tabs) from the UI in one action', async () => {
    const veryLargeGroup = Array.from({ length: 50 }, (_, index) => ({
      id: `bulk-50-${index}`,
      url: `https://bulk-restore-50.example/${index}`,
      title: `Bulk 50 ${index}`,
      savedAt: 200 + index,
    }));
    const { mock } = await setupListPage({ '1-bulk-50': veryLargeGroup });

    const restoreGroup = document.querySelector<HTMLButtonElement>('button[data-action="restore-group"]');
    restoreGroup?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Restored all tabs.');

    const remainingGroups = document.querySelectorAll('.group-card');
    expect(remainingGroups.length).toBe(0);

    // Count only the restored bulk URLs for this test case.
    const restoredTabs = (await mock.chrome.tabs.query({})).filter((tab: chrome.tabs.Tab) =>
      typeof tab.url === 'string' && tab.url.startsWith('https://bulk-restore-50.example/'),
    );
    expect(restoredTabs).toHaveLength(50);
  });

  it('restores a single tab into the current window', async () => {
    const { mock, listUrl } = await setupListPage({
      '1': [{ id: 'a', url: 'https://single-restore.example', title: 'Single', savedAt: 1 }],
    });

    const listTab = (await mock.chrome.tabs.query({ url: listUrl }))[0];
    expect(typeof listTab?.windowId).toBe('number');

    const restoreSingle = document.querySelector<HTMLButtonElement>('button[data-action="restore-single"]');
    restoreSingle?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const restoredTab = (await mock.chrome.tabs.query({ url: 'https://single-restore.example' }))[0];
    expect(typeof restoredTab?.windowId).toBe('number');
    expect(restoredTab?.windowId).toBe(listTab?.windowId);
  });

  it('keeps a single tab in storage when restore cannot be verified', async () => {
    const { mock, listUrl } = await setupListPage({
      '1': [{ id: 'a', url: 'https://single-restore-verify.example', title: 'Single', savedAt: 1 }],
    });
    const listTab = (await mock.chrome.tabs.query({ url: listUrl }))[0];
    const listWindowId = typeof listTab?.windowId === 'number' ? listTab.windowId : 1;

    mock.chrome.tabs.create = async () =>
      ({ id: 777, windowId: listWindowId, url: 'about:blank', title: 'about:blank' }) as chrome.tabs.Tab;

    const restoreSingle = document.querySelector<HTMLButtonElement>('button[data-action="restore-single"]');
    restoreSingle?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Restore could not be verified');

    const tabCount = document.querySelector<HTMLSpanElement>('#tabCount');
    expect(tabCount?.textContent).toBe('1');
    expect(mock.storageData['savedTabs:1']).toEqual([
      { id: 'a', url: 'https://single-restore-verify.example', title: 'Single', savedAt: 1 },
    ]);
  });

  it('keeps a group in storage when restore-all fails', async () => {
    const { mock } = await setupListPage({
      '1': [{ id: 'a', url: 'https://group-restore-fail.example', title: 'Group', savedAt: 1 }],
    });

    mock.chrome.windows.create = async () => {
      throw new Error('boom');
    };

    const restoreGroup = document.querySelector<HTMLButtonElement>('button[data-action="restore-group"]');
    restoreGroup?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Failed to restore tabs.');
    expect(document.querySelectorAll('.group-card')).toHaveLength(1);
    expect(mock.storageData['savedTabs:1']).toEqual([
      { id: 'a', url: 'https://group-restore-fail.example', title: 'Group', savedAt: 1 },
    ]);
  });

  it('updates scroll controls and handles missing tab ids', async () => {
    await setupListPage({
      '1': [{ id: 'a', url: 'https://example.com', title: 'Example', savedAt: 1 }],
    });

    Object.defineProperty(document.documentElement, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 400, configurable: true });
    Object.defineProperty(window, 'scrollY', { value: 100, configurable: true });
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(1);
      return 1;
    };

    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('resize'));

    const restoreButton = document.querySelector<HTMLButtonElement>('button[data-action="restore-single"]');
    if (restoreButton) restoreButton.dataset.tabId = 'missing';
    restoreButton?.click();

    const deleteButton = document.querySelector<HTMLButtonElement>('button[data-action="delete-single"]');
    if (deleteButton) deleteButton.dataset.tabId = 'missing';
    deleteButton?.click();

    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain('Tab not found');
  });

  it('handles file import read errors', async () => {
    await setupListPage({});

    const toggleIo = document.querySelector<HTMLButtonElement>('#toggleIo');
    toggleIo?.click();

    const fileInput = document.querySelector<HTMLInputElement>('#importFileInput');
    const fileButton = document.querySelector<HTMLButtonElement>('#importFile');
    const badFile = new File(['bad'], 'bad.json', { type: 'application/json' });
    Object.defineProperty(badFile, 'text', {
      value: async () => {
        throw new Error('bad');
      },
    });
    if (fileInput) {
      Object.defineProperty(fileInput, 'files', { value: [badFile] });
    }
    fileButton?.click();
    fileInput?.dispatchEvent(new Event('change'));

    await new Promise((resolve) => setTimeout(resolve, 0));
    const status = document.querySelector<HTMLDivElement>('#snackbar');
    expect(status?.textContent).toContain("Import failed. Couldn't read the selected file.");
  });
});
