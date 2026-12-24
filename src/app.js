import { allocateUniquePngFilename, sanitizeFilename } from './emoji-utils.js';
import { fetchImageAsPngBlob } from './png-converter.js';
import { discoverSlackWorkspaces, fetchWorkspaceEmojis } from './slack-client.js';
import { buildZipBlob } from './zip-builder.js';

const PAGE_SIZE = 120;
const EXPORT_CONCURRENCY = 8;

const state = {
  workspaces: [],
  activeWorkspaceId: null,
  domFallbackEmojis: {},
  allEmojis: [],
  filteredEmojis: [],
  renderedCount: 0,
  selectedNames: new Set(),
  searchQuery: '',
  typeFilter: 'all', // 'all' | 'static' | 'animated'
  hideAliases: true,
  outputSize: 0, // 0 = original, 128 | 256 | 512
  isExporting: false,
  exportAbortController: null,
};

const els = {
  workspaceMeta: document.getElementById('workspaceMeta'),
  workspaceSelect: document.getElementById('workspaceSelect'),
  refreshBtn: document.getElementById('refreshBtn'),
  openTabBtn: document.getElementById('openTabBtn'),
  controlsBar: document.getElementById('controlsBar'),
  searchInput: document.getElementById('searchInput'),
  sizeSelect: document.getElementById('sizeSelect'),
  segBtns: Array.from(document.querySelectorAll('.seg-btn')),
  hideAliasesCheckbox: document.getElementById('hideAliasesCheckbox'),
  countSummary: document.getElementById('countSummary'),
  selectVisibleBtn: document.getElementById('selectVisibleBtn'),
  clearSelectionBtn: document.getElementById('clearSelectionBtn'),
  loadingState: document.getElementById('loadingState'),
  loadingText: document.getElementById('loadingText'),
  emptyState: document.getElementById('emptyState'),
  emptyTitle: document.getElementById('emptyTitle'),
  emptyMessage: document.getElementById('emptyMessage'),
  openSlackBtn: document.getElementById('openSlackBtn'),
  retryBtn: document.getElementById('retryBtn'),
  emojiGrid: document.getElementById('emojiGrid'),
  loadMoreWrap: document.getElementById('loadMoreWrap'),
  loadMoreBtn: document.getElementById('loadMoreBtn'),
  exportFooter: document.getElementById('exportFooter'),
  progressArea: document.getElementById('progressArea'),
  progressLabel: document.getElementById('progressLabel'),
  progressFill: document.getElementById('progressFill'),
  cancelExportBtn: document.getElementById('cancelExportBtn'),
  statusBanner: document.getElementById('statusBanner'),
  exportBtn: document.getElementById('exportBtn'),
};

function isFullMode() {
  return new URLSearchParams(location.search).get('mode') === 'full';
}

function showStatus(message, type = 'success') {
  els.statusBanner.textContent = message;
  els.statusBanner.className = `status-banner ${type}`;
  els.statusBanner.classList.remove('hidden');
}

function clearStatus() {
  els.statusBanner.classList.add('hidden');
  els.statusBanner.textContent = '';
}

function setLoading(text) {
  els.loadingText.textContent = text;
  els.loadingState.classList.remove('hidden');
  els.emptyState.classList.add('hidden');
  els.emojiGrid.classList.add('hidden');
  els.loadMoreWrap.classList.add('hidden');
  els.controlsBar.classList.add('hidden');
  els.exportFooter.classList.add('hidden');
}

function showEmpty(title, message) {
  els.emptyTitle.textContent = title;
  els.emptyMessage.textContent = message;
  els.loadingState.classList.add('hidden');
  els.emptyState.classList.remove('hidden');
  els.emojiGrid.classList.add('hidden');
  els.loadMoreWrap.classList.add('hidden');
  els.controlsBar.classList.add('hidden');
  els.exportFooter.classList.add('hidden');
}

function getActiveWorkspace() {
  return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || null;
}

function triggerBlobDownload(blob, filename) {
  const objectUrl = URL.createObjectURL(blob);
  const cleanup = () => {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  };

  if (chrome.downloads && chrome.downloads.download) {
    chrome.downloads.download(
      {
        url: objectUrl,
        filename,
        saveAs: false,
      },
      () => {
        if (chrome.runtime.lastError) {
          // Fallback to anchor download if downloads API reports an error
          const a = document.createElement('a');
          a.href = objectUrl;
          a.download = filename;
          a.click();
        }
        cleanup();
      }
    );
  } else {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    a.click();
    cleanup();
  }
}

function applyFilters() {
  const query = state.searchQuery.trim().toLowerCase();

  state.filteredEmojis = state.allEmojis.filter((emoji) => {
    if (state.hideAliases && emoji.isAlias) return false;
    if (state.typeFilter === 'static' && emoji.isAnimated) return false;
    if (state.typeFilter === 'animated' && !emoji.isAnimated) return false;
    if (query && !emoji.name.toLowerCase().includes(query)) return false;
    return true;
  });

  state.renderedCount = 0;
  els.emojiGrid.innerHTML = '';
  renderNextBatch();
  updateSummariesAndButtons();
}

function createEmojiCard(emoji) {
  const card = document.createElement('div');
  const isSelected = state.selectedNames.has(emoji.name);
  card.className = `emoji-card${isSelected ? ' selected' : ''}`;
  card.dataset.name = emoji.name;
  card.setAttribute('role', 'listitem');
  card.title = emoji.isAlias
    ? `:${emoji.name}: (alias for :${emoji.aliasTarget}:)`
    : `:${emoji.name}: (${emoji.ext.toUpperCase() || 'IMG'})`;

  const check = document.createElement('span');
  check.className = 'card-check';
  check.textContent = isSelected ? '✓' : '';
  card.appendChild(check);

  if (emoji.isAnimated || emoji.isAlias) {
    const badge = document.createElement('span');
    badge.className = `card-badge${emoji.isAnimated ? ' gif' : ''}`;
    badge.textContent = emoji.isAnimated ? 'GIF' : 'ALIAS';
    card.appendChild(badge);
  }

  const preview = document.createElement('div');
  preview.className = 'emoji-preview';
  const img = document.createElement('img');
  img.src = emoji.url;
  img.alt = `:${emoji.name}:`;
  img.loading = 'lazy';
  img.decoding = 'async';
  preview.appendChild(img);
  card.appendChild(preview);

  const label = document.createElement('div');
  label.className = 'emoji-name';
  label.textContent = `:${emoji.name}:`;
  card.appendChild(label);

  const dlBtn = document.createElement('button');
  dlBtn.type = 'button';
  dlBtn.className = 'card-dl-btn';
  dlBtn.textContent = 'Export PNG';
  dlBtn.addEventListener('click', async (event) => {
    event.stopPropagation();
    await exportSingleEmoji(emoji, dlBtn);
  });
  card.appendChild(dlBtn);

  card.addEventListener('click', () => {
    if (state.selectedNames.has(emoji.name)) {
      state.selectedNames.delete(emoji.name);
      card.classList.remove('selected');
      check.textContent = '';
    } else {
      state.selectedNames.add(emoji.name);
      card.classList.add('selected');
      check.textContent = '✓';
    }
    updateSummariesAndButtons();
  });

  return card;
}

function renderNextBatch() {
  const total = state.filteredEmojis.length;
  const end = Math.min(total, state.renderedCount + PAGE_SIZE);
  const fragment = document.createDocumentFragment();

  for (let i = state.renderedCount; i < end; i += 1) {
    fragment.appendChild(createEmojiCard(state.filteredEmojis[i]));
  }

  els.emojiGrid.appendChild(fragment);
  state.renderedCount = end;

  if (state.renderedCount < total) {
    els.loadMoreWrap.classList.remove('hidden');
    els.loadMoreBtn.textContent = `Load more (${total - state.renderedCount} remaining)`;
  } else {
    els.loadMoreWrap.classList.add('hidden');
  }
}

function getExportTargets() {
  if (state.selectedNames.size > 0) {
    return state.allEmojis.filter((e) => state.selectedNames.has(e.name));
  }
  return state.filteredEmojis;
}

function updateSummariesAndButtons() {
  const visibleCount = state.filteredEmojis.length;
  const totalCount = state.allEmojis.length;
  const selectedCount = state.selectedNames.size;

  const selectedPart = selectedCount > 0 ? ` · ${selectedCount} selected` : '';
  els.countSummary.textContent = `Showing ${visibleCount} of ${totalCount}${selectedPart}`;

  if (state.isExporting) {
    els.exportBtn.disabled = true;
    return;
  }

  const targets = getExportTargets();
  els.exportBtn.disabled = targets.length === 0;

  if (selectedCount === 1) {
    els.exportBtn.textContent = `Export ":${targets[0].name}:" as PNG`;
  } else if (selectedCount > 1) {
    els.exportBtn.textContent = `Export ${selectedCount} Selected as PNG ZIP`;
  } else if (visibleCount === 1) {
    els.exportBtn.textContent = `Export ":${targets[0].name}:" as PNG`;
  } else {
    els.exportBtn.textContent = `Export All Visible (${visibleCount}) as PNG ZIP`;
  }
}

async function exportSingleEmoji(emoji, buttonEl = null) {
  clearStatus();
  const originalLabel = buttonEl ? buttonEl.textContent : '';
  if (buttonEl) {
    buttonEl.disabled = true;
    buttonEl.textContent = 'Saving...';
  }

  try {
    const { blob } = await fetchImageAsPngBlob(emoji.url, { size: state.outputSize });
    const filename = `${sanitizeFilename(emoji.name)}.png`;
    triggerBlobDownload(blob, filename);
    showStatus(`Saved ${filename}`, 'success');
  } catch (err) {
    showStatus(`Failed to export :${emoji.name}: — ${err.message}`, 'error');
  } finally {
    if (buttonEl) {
      buttonEl.disabled = false;
      buttonEl.textContent = originalLabel;
    }
  }
}

async function exportBulk(targets) {
  if (!targets.length || state.isExporting) return;

  if (targets.length === 1) {
    await exportSingleEmoji(targets[0]);
    return;
  }

  clearStatus();
  state.isExporting = true;
  state.exportAbortController = new AbortController();
  const { signal } = state.exportAbortController;

  els.progressArea.classList.remove('hidden');
  els.progressFill.style.width = '0%';
  els.progressLabel.textContent = `Converting 0 / ${targets.length} emojis...`;
  updateSummariesAndButtons();

  const usedNames = new Set();
  const zipEntries = [];
  let completed = 0;
  let convertedCount = 0;
  let failedCount = 0;
  let cursor = 0;

  const updateProgress = () => {
    const pct = Math.round((completed / targets.length) * 100);
    els.progressFill.style.width = `${pct}%`;
    els.progressLabel.textContent = `Converting ${completed} / ${targets.length} (${pct}%)...`;
  };

  const worker = async () => {
    while (cursor < targets.length && !signal.aborted) {
      const idx = cursor;
      cursor += 1;
      const emoji = targets[idx];
      try {
        const { bytes, wasConverted } = await fetchImageAsPngBlob(emoji.url, {
          size: state.outputSize,
          signal,
        });
        if (wasConverted) convertedCount += 1;
        const filename = allocateUniquePngFilename(emoji.name, usedNames);
        zipEntries.push({ name: filename, data: bytes });
      } catch (err) {
        if (signal.aborted) break;
        failedCount += 1;
        console.warn(`[Slack Emoji PNG Exporter] Skipped :${emoji.name}:`, err);
      } finally {
        if (!signal.aborted) {
          completed += 1;
          updateProgress();
        }
      }
    }
  };

  const workers = [];
  const poolSize = Math.min(EXPORT_CONCURRENCY, targets.length);
  for (let i = 0; i < poolSize; i += 1) {
    workers.push(worker());
  }

  try {
    await Promise.all(workers);

    if (signal.aborted) {
      showStatus('Export cancelled.', 'error');
      return;
    }

    if (zipEntries.length === 0) {
      showStatus('Could not download any of the selected emojis.', 'error');
      return;
    }

    els.progressLabel.textContent = `Bundling ${zipEntries.length} PNG files into ZIP...`;
    zipEntries.sort((a, b) => a.name.localeCompare(b.name));
    const zipBlob = buildZipBlob(zipEntries);

    const ws = getActiveWorkspace();
    const wsSlug = sanitizeFilename(ws?.domain || ws?.name || 'slack');
    const sizeSuffix = state.outputSize > 0 ? `-${state.outputSize}px` : '';
    const zipFilename = `${wsSlug}-emojis-png${sizeSuffix}.zip`;

    triggerBlobDownload(zipBlob, zipFilename);

    const failNote = failedCount > 0 ? ` (${failedCount} failed)` : '';
    const convNote = convertedCount > 0 ? `, ${convertedCount} converted to PNG` : '';
    showStatus(
      `Exported ${zipEntries.length} PNGs to ${zipFilename}${convNote}${failNote}.`,
      failedCount > 0 ? 'error' : 'success'
    );
  } catch (err) {
    showStatus(`Export failed: ${err.message}`, 'error');
  } finally {
    state.isExporting = false;
    state.exportAbortController = null;
    els.progressArea.classList.add('hidden');
    updateSummariesAndButtons();
  }
}

async function loadActiveWorkspaceEmojis() {
  clearStatus();
  const ws = getActiveWorkspace();
  if (!ws) {
    showEmpty(
      'No signed-in Slack workspace found',
      'Make sure you are signed in on app.slack.com or your-team.slack.com, then click Retry.'
    );
    return;
  }

  setLoading(`Loading custom emojis from ${ws.name}...`);
  els.workspaceMeta.textContent = `Loading ${ws.name}...`;

  try {
    const { emojis, source } = await fetchWorkspaceEmojis(ws, state.domFallbackEmojis);
    state.allEmojis = emojis;
    state.selectedNames.clear();

    if (emojis.length === 0) {
      els.workspaceMeta.textContent = ws.name;
      showEmpty(
        'No custom emojis found',
        `Connected to ${ws.name}, but no custom emojis were returned.`
      );
      return;
    }

    els.workspaceMeta.textContent = `${ws.name} · ${emojis.length} custom emojis (${source})`;
    els.loadingState.classList.add('hidden');
    els.emptyState.classList.add('hidden');
    els.controlsBar.classList.remove('hidden');
    els.emojiGrid.classList.remove('hidden');
    els.exportFooter.classList.remove('hidden');

    applyFilters();
  } catch (err) {
    els.workspaceMeta.textContent = 'Connection error';
    showEmpty(
      'Could not fetch emojis from Slack',
      `${err.message}. Try reloading your Slack tab and clicking Retry.`
    );
  }
}

async function init() {
  if (isFullMode()) {
    document.body.classList.add('full-mode');
    els.openTabBtn.classList.add('hidden');
  }

  setLoading('Looking for an open Slack tab...');
  els.workspaceMeta.textContent = 'Scanning open Slack tabs...';

  try {
    const discovery = await discoverSlackWorkspaces();
    state.workspaces = discovery.workspaces;
    state.activeWorkspaceId = discovery.activeWorkspaceId;
    state.domFallbackEmojis = discovery.domFallbackEmojis;

    if (discovery.tabs.length === 0) {
      els.workspaceMeta.textContent = 'No Slack tab open';
      els.workspaceSelect.classList.add('hidden');
      showEmpty(
        'No Slack tab detected',
        'Open your Slack workspace in Chrome (e.g. app.slack.com or your-team.slack.com/customize/emoji), then click Retry.'
      );
      return;
    }

    if (state.workspaces.length === 0) {
      // Fallback: if DOM emojis exist even without API token, build a synthetic workspace entry
      if (Object.keys(state.domFallbackEmojis).length > 0) {
        state.workspaces = [
          {
            id: 'dom-fallback',
            name: 'Open Slack Tab',
            domain: 'slack',
            url: 'https://app.slack.com/',
            token: '',
            tabId: discovery.tabs[0].id,
          },
        ];
        state.activeWorkspaceId = 'dom-fallback';
      } else {
        els.workspaceMeta.textContent = 'Sign in required';
        els.workspaceSelect.classList.add('hidden');
        showEmpty(
          'Sign in to Slack first',
          'A Slack tab is open, but no active workspace session was found. Sign in to Slack and click Retry.'
        );
        return;
      }
    }

    // Populate workspace switcher if multiple workspaces are available
    els.workspaceSelect.innerHTML = '';
    for (const ws of state.workspaces) {
      const opt = document.createElement('option');
      opt.value = ws.id;
      opt.textContent = ws.name;
      opt.selected = ws.id === state.activeWorkspaceId;
      els.workspaceSelect.appendChild(opt);
    }
    els.workspaceSelect.classList.toggle('hidden', state.workspaces.length <= 1);

    await loadActiveWorkspaceEmojis();
  } catch (err) {
    els.workspaceMeta.textContent = 'Error';
    showEmpty('Something went wrong', err.message || 'Unable to inspect Slack tabs.');
  }
}

// Event bindings
els.workspaceSelect.addEventListener('change', async () => {
  state.activeWorkspaceId = els.workspaceSelect.value;
  await loadActiveWorkspaceEmojis();
});

els.refreshBtn.addEventListener('click', () => init());
els.retryBtn.addEventListener('click', () => init());

els.openTabBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('popup.html?mode=full') });
});

els.openSlackBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: 'https://app.slack.com/client' });
});

els.searchInput.addEventListener('input', () => {
  state.searchQuery = els.searchInput.value;
  applyFilters();
});

els.sizeSelect.addEventListener('change', () => {
  state.outputSize = Number(els.sizeSelect.value || 0);
});

for (const btn of els.segBtns) {
  btn.addEventListener('click', () => {
    for (const b of els.segBtns) b.classList.remove('active');
    btn.classList.add('active');
    state.typeFilter = btn.dataset.filter || 'all';
    applyFilters();
  });
}

els.hideAliasesCheckbox.addEventListener('change', () => {
  state.hideAliases = els.hideAliasesCheckbox.checked;
  applyFilters();
});

els.selectVisibleBtn.addEventListener('click', () => {
  for (const emoji of state.filteredEmojis) {
    state.selectedNames.add(emoji.name);
  }
  for (const card of els.emojiGrid.querySelectorAll('.emoji-card')) {
    card.classList.add('selected');
    const check = card.querySelector('.card-check');
    if (check) check.textContent = '✓';
  }
  updateSummariesAndButtons();
});

els.clearSelectionBtn.addEventListener('click', () => {
  state.selectedNames.clear();
  for (const card of els.emojiGrid.querySelectorAll('.emoji-card')) {
    card.classList.remove('selected');
    const check = card.querySelector('.card-check');
    if (check) check.textContent = '';
  }
  updateSummariesAndButtons();
});

els.loadMoreBtn.addEventListener('click', () => renderNextBatch());

els.exportBtn.addEventListener('click', () => {
  exportBulk(getExportTargets());
});

els.cancelExportBtn.addEventListener('click', () => {
  if (state.exportAbortController) {
    state.exportAbortController.abort();
  }
});

init();
