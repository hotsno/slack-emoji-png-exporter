import {
  normalizeAdminEmojiList,
  normalizeEmojiList,
  parseLocalConfigWorkspaces,
} from './emoji-utils.js';

/**
 * Find open Slack tabs, prioritizing the active tab in the current window.
 * @returns {Promise<chrome.tabs.Tab[]>}
 */
export async function findSlackTabs() {
  const tabs = await chrome.tabs.query({ url: ['https://*.slack.com/*'] });
  return tabs.sort((a, b) => {
    if (a.active && !b.active) return -1;
    if (!a.active && b.active) return 1;
    return (b.lastAccessed || 0) - (a.lastAccessed || 0);
  });
}

/**
 * Script injected into the Slack tab's MAIN world to collect workspace tokens,
 * active team ID, and (as fallback) any visible custom emojis in the DOM.
 */
function inspectSlackPageMainWorld() {
  const result = {
    href: location.href,
    origin: location.origin,
    activeTeamId: null,
    localConfigRaw: null,
    bootWorkspace: null,
    domEmojis: [],
  };

  // Match /client/TXXXXXX or /ssb/redirect?team=TXXXXXX
  const teamMatch = location.pathname.match(/\/client\/(T[A-Z0-9]+)/i);
  if (teamMatch) {
    result.activeTeamId = teamMatch[1];
  }

  try {
    result.localConfigRaw = window.localStorage.getItem('localConfig_v2');
  } catch {
    // Ignore storage access errors
  }

  try {
    const boot = window.boot_data || (window.TS && window.TS.boot_data) || null;
    if (boot && typeof boot.api_token === 'string' && boot.api_token) {
      result.bootWorkspace = {
        id: boot.team_id || 'current',
        name: boot.team_name || location.hostname.replace(/\.slack\.com$/i, ''),
        domain: boot.team_domain || location.hostname.replace(/\.slack\.com$/i, ''),
        url: `${location.origin}/`,
        token: boot.api_token,
      };
    }
  } catch {
    // Ignore boot_data read errors
  }

  // Fallback: collect visible custom emoji images already rendered in the DOM
  try {
    const seen = new Map();
    const imgs = document.querySelectorAll(
      'img[src*="emoji.slack-edge.com"], img.c-emoji__image, [data-stringify-emoji] img'
    );
    for (const img of imgs) {
      const src = img.getAttribute('src') || '';
      if (!src || !/^https?:\/\//i.test(src)) continue;

      let name =
        img.getAttribute('data-stringify-emoji') ||
        img.closest('[data-stringify-emoji]')?.getAttribute('data-stringify-emoji') ||
        img.getAttribute('alt') ||
        '';
      name = name.trim().replace(/^:+|:+$/g, '');

      if (!name) {
        const parts = src.split('/');
        if (parts.length >= 2) {
          name = decodeURIComponent(parts[parts.length - 2] || '');
        }
      }

      if (name && !seen.has(name)) {
        seen.set(name, src);
      }
    }

    for (const [name, url] of seen.entries()) {
      result.domEmojis.push({ name, url });
    }
  } catch {
    // Ignore DOM scan errors
  }

  return result;
}

/**
 * Inspect all open Slack tabs and merge discovered workspaces + fallback DOM emojis.
 *
 * @returns {Promise<{
 *   tabs: chrome.tabs.Tab[],
 *   workspaces: Array<{ id: string, name: string, domain: string, url: string, token: string, tabId: number }>,
 *   activeWorkspaceId: string | null,
 *   domFallbackEmojis: Record<string, string>
 * }>}
 */
export async function discoverSlackWorkspaces() {
  const tabs = await findSlackTabs();
  const workspaceById = new Map();
  const domFallbackEmojis = Object.create(null);
  let activeWorkspaceId = null;

  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      const injections = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: inspectSlackPageMainWorld,
      });

      const payload = injections?.[0]?.result;
      if (!payload) continue;

      const parsedWorkspaces = parseLocalConfigWorkspaces(payload.localConfigRaw);
      for (const ws of parsedWorkspaces) {
        if (!workspaceById.has(ws.id)) {
          workspaceById.set(ws.id, { ...ws, tabId: tab.id });
        }
      }

      if (payload.bootWorkspace && payload.bootWorkspace.token) {
        const bws = payload.bootWorkspace;
        if (!workspaceById.has(bws.id)) {
          workspaceById.set(bws.id, { ...bws, tabId: tab.id });
        }
      }

      if (!activeWorkspaceId) {
        if (payload.activeTeamId && workspaceById.has(payload.activeTeamId)) {
          activeWorkspaceId = payload.activeTeamId;
        } else if (payload.bootWorkspace && workspaceById.has(payload.bootWorkspace.id)) {
          activeWorkspaceId = payload.bootWorkspace.id;
        }
      }

      for (const item of payload.domEmojis || []) {
        if (item.name && item.url && !domFallbackEmojis[item.name]) {
          domFallbackEmojis[item.name] = item.url;
        }
      }
    } catch {
      // Tab may be discarded or restricted; continue to remaining Slack tabs
    }
  }

  const workspaces = Array.from(workspaceById.values());
  if (!activeWorkspaceId && workspaces.length > 0) {
    activeWorkspaceId = workspaces[0].id;
  }

  return {
    tabs,
    workspaces,
    activeWorkspaceId,
    domFallbackEmojis,
  };
}

/**
 * Call Slack's `emoji.list` endpoint directly from the extension context (with Slack cookies).
 *
 * @param {string} baseUrl
 * @param {string} token
 * @returns {Promise<Record<string, string>>}
 */
async function callEmojiListApi(baseUrl, token) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/api/emoji.list`;
  const form = new FormData();
  form.append('token', token);
  form.append('include_categories', 'false');

  const response = await fetch(endpoint, {
    method: 'POST',
    body: form,
    credentials: 'include',
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${endpoint}`);
  }

  const data = await response.json();
  if (!data || !data.ok) {
    throw new Error(data?.error || 'Slack API returned an error');
  }

  return data.emoji || {};
}

/**
 * Fallback: call Slack's paginated `emoji.adminList` endpoint.
 *
 * @param {string} baseUrl
 * @param {string} token
 * @returns {Promise<Array>}
 */
async function callEmojiAdminListApi(baseUrl, token) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/api/emoji.adminList`;
  const allItems = [];
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages && page <= 100) {
    const form = new FormData();
    form.append('token', token);
    form.append('page', String(page));
    form.append('count', '200');

    const response = await fetch(endpoint, {
      method: 'POST',
      body: form,
      credentials: 'include',
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${endpoint}`);
    }

    const data = await response.json();
    if (!data || !data.ok) {
      throw new Error(data?.error || 'Slack adminList API returned an error');
    }

    if (Array.isArray(data.emoji)) {
      allItems.push(...data.emoji);
    }

    totalPages = Number(data.paging?.pages || 1);
    page += 1;
  }

  return allItems;
}

/**
 * Fallback: execute `emoji.list` inside the open Slack tab itself (same-origin cookie guarantee).
 *
 * @param {number} tabId
 * @param {string} token
 * @returns {Promise<Record<string, string>>}
 */
async function callEmojiListInTab(tabId, token) {
  const injections = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [token],
    func: async (apiToken) => {
      const form = new FormData();
      form.append('token', apiToken);
      const res = await fetch(`${location.origin}/api/emoji.list`, {
        method: 'POST',
        body: form,
        credentials: 'include',
      });
      const json = await res.json();
      if (!json || !json.ok) {
        return { ok: false, error: json?.error || `HTTP ${res.status}` };
      }
      return { ok: true, emoji: json.emoji || {} };
    },
  });

  const result = injections?.[0]?.result;
  if (!result || !result.ok) {
    throw new Error(result?.error || 'In-tab emoji.list request failed');
  }
  return result.emoji;
}

/**
 * Fetch all custom emojis for a discovered Slack workspace, trying the fastest
 * endpoint first and gracefully falling back if needed.
 *
 * @param {{ id: string, name: string, url: string, token: string, tabId?: number }} workspace
 * @param {Record<string, string>} [domFallbackEmojis]
 * @returns {Promise<{ emojis: ReturnType<typeof normalizeEmojiList>, source: string }>}
 */
export async function fetchWorkspaceEmojis(workspace, domFallbackEmojis = {}) {
  const errors = [];

  if (!workspace.token) {
    const fallbackList = normalizeEmojiList(domFallbackEmojis);
    if (fallbackList.length > 0) {
      return {
        emojis: fallbackList,
        source: 'page DOM fallback',
      };
    }
    throw new Error('No Slack API token found in the open Slack tab');
  }

  // 1. Direct extension fetch to workspace origin (`emoji.list`)
  try {
    const emojiMap = await callEmojiListApi(workspace.url, workspace.token);
    return {
      emojis: normalizeEmojiList(emojiMap),
      source: 'emoji.list',
    };
  } catch (err) {
    errors.push(`workspace emoji.list: ${err.message}`);
  }

  // 2. Direct extension fetch to app.slack.com (`emoji.list`)
  if (!workspace.url.startsWith('https://app.slack.com')) {
    try {
      const emojiMap = await callEmojiListApi('https://app.slack.com/', workspace.token);
      return {
        emojis: normalizeEmojiList(emojiMap),
        source: 'app.slack.com emoji.list',
      };
    } catch (err) {
      errors.push(`app.slack.com emoji.list: ${err.message}`);
    }
  }

  // 3. In-tab same-origin fetch (`emoji.list`)
  if (workspace.tabId) {
    try {
      const emojiMap = await callEmojiListInTab(workspace.tabId, workspace.token);
      return {
        emojis: normalizeEmojiList(emojiMap),
        source: 'in-tab emoji.list',
      };
    } catch (err) {
      errors.push(`in-tab emoji.list: ${err.message}`);
    }
  }

  // 4. Paginated `emoji.adminList`
  try {
    const adminItems = await callEmojiAdminListApi(workspace.url, workspace.token);
    return {
      emojis: normalizeAdminEmojiList(adminItems),
      source: 'emoji.adminList',
    };
  } catch (err) {
    errors.push(`emoji.adminList: ${err.message}`);
  }

  // 5. DOM fallback if any custom emojis were visible on the open Slack page
  const fallbackList = normalizeEmojiList(domFallbackEmojis);
  if (fallbackList.length > 0) {
    return {
      emojis: fallbackList,
      source: 'page DOM fallback',
    };
  }

  throw new Error(`Could not load Slack emojis (${errors.join(' | ')})`);
}
