/**
 * Pure utility functions for parsing Slack emoji payloads, resolving aliases,
 * extracting workspace tokens, and sanitizing output filenames.
 */

const IMAGE_EXT_REGEX = /\.([a-zA-Z0-9]+)(?:[?#].*)?$/;

/**
 * Extract the lowercase file extension from a URL, if present.
 * @param {string} url
 * @returns {string}
 */
export function getUrlExtension(url) {
  if (!url || typeof url !== 'string') return '';
  const match = url.match(IMAGE_EXT_REGEX);
  return match ? match[1].toLowerCase() : '';
}

/**
 * Resolve Slack's `emoji.list` dictionary into a sorted array of normalized emoji records.
 * Resolves alias chains (e.g. `a -> alias:b -> alias:c -> https://...`) with cycle detection.
 *
 * @param {Record<string, string>} emojiMap
 * @returns {Array<{
 *   name: string,
 *   url: string,
 *   isAlias: boolean,
 *   aliasTarget: string | null,
 *   ext: string,
 *   isAnimated: boolean
 * }>}
 */
export function normalizeEmojiList(emojiMap) {
  if (!emojiMap || typeof emojiMap !== 'object') {
    return [];
  }

  const resolveUrl = (name) => {
    const visited = new Set([name]);
    let currentValue = emojiMap[name];
    let firstTarget = null;

    while (typeof currentValue === 'string' && currentValue.startsWith('alias:')) {
      const targetName = currentValue.slice('alias:'.length).trim();
      if (!firstTarget) {
        firstTarget = targetName;
      }
      if (!targetName || visited.has(targetName)) {
        return { url: null, aliasTarget: firstTarget };
      }
      visited.add(targetName);
      currentValue = emojiMap[targetName];
    }

    if (typeof currentValue === 'string' && /^https?:\/\//i.test(currentValue)) {
      return { url: currentValue, aliasTarget: firstTarget };
    }
    return { url: null, aliasTarget: firstTarget };
  };

  const results = [];
  for (const [rawName, rawValue] of Object.entries(emojiMap)) {
    if (!rawName || typeof rawValue !== 'string') continue;

    const isAlias = rawValue.startsWith('alias:');
    const { url, aliasTarget } = resolveUrl(rawName);

    // Skip aliases pointing to built-in Unicode emojis or broken targets without an image URL
    if (!url) continue;

    const ext = getUrlExtension(url);
    results.push({
      name: rawName,
      url,
      isAlias,
      aliasTarget: isAlias ? aliasTarget : null,
      ext,
      isAnimated: ext === 'gif',
    });
  }

  results.sort((a, b) => a.name.localeCompare(b.name));
  return results;
}

/**
 * Normalize Slack's `emoji.adminList` array items into the same record format.
 *
 * @param {Array<{ name?: string, url?: string, is_alias?: number | boolean, alias_for?: string }>} items
 * @returns {Array<{
 *   name: string,
 *   url: string,
 *   isAlias: boolean,
 *   aliasTarget: string | null,
 *   ext: string,
 *   isAnimated: boolean
 * }>}
 */
export function normalizeAdminEmojiList(items) {
  if (!Array.isArray(items)) return [];

  const map = Object.create(null);
  for (const item of items) {
    if (!item || !item.name) continue;
    if (item.is_alias && item.alias_for) {
      map[item.name] = `alias:${item.alias_for}`;
    } else if (item.url && /^https?:\/\//i.test(item.url)) {
      map[item.name] = item.url;
    }
  }

  return normalizeEmojiList(map);
}

/**
 * Parse Slack's `localConfig_v2` JSON string into workspace descriptors.
 *
 * @param {string | object | null | undefined} localConfigRaw
 * @returns {Array<{ id: string, name: string, domain: string, url: string, token: string }>}
 */
export function parseLocalConfigWorkspaces(localConfigRaw) {
  if (!localConfigRaw) return [];

  let parsed = localConfigRaw;
  if (typeof localConfigRaw === 'string') {
    try {
      parsed = JSON.parse(localConfigRaw);
    } catch {
      return [];
    }
  }

  const teams = parsed && typeof parsed === 'object' ? parsed.teams : null;
  if (!teams || typeof teams !== 'object') return [];

  const workspaces = [];
  for (const [key, team] of Object.entries(teams)) {
    if (!team || typeof team !== 'object') continue;
    const token = typeof team.token === 'string' ? team.token.trim() : '';
    if (!token) continue;

    const id = String(team.id || key);
    const domain = typeof team.domain === 'string' ? team.domain.trim() : '';
    let url = typeof team.url === 'string' ? team.url.trim() : '';
    if (!url && domain) {
      url = `https://${domain}.slack.com/`;
    }
    if (url && !url.endsWith('/')) {
      url += '/';
    }

    workspaces.push({
      id,
      name: String(team.name || domain || id),
      domain,
      url: url || 'https://app.slack.com/',
      token,
    });
  }

  return workspaces;
}

/**
 * Sanitize an emoji name into a safe cross-platform filename (without extension).
 *
 * @param {string} name
 * @returns {string}
 */
export function sanitizeFilename(name) {
  const cleaned = String(name || '')
    .trim()
    .replace(/^:+|:+$/g, '')
    // Replace path separators and Windows/macOS forbidden characters
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    // Collapse whitespace to underscores
    .replace(/\s+/g, '_')
    // Avoid leading/trailing dots which can hide files or break Windows
    .replace(/^\.+|\.+$/g, '');

  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
  if (!cleaned) return 'emoji';
  if (reserved.test(cleaned)) return `${cleaned}_emoji`;
  return cleaned;
}

/**
 * Create a unique `.png` filename given a Set of already-used lowercase filenames.
 * Mutates `usedLowercaseNames` by adding the chosen lowercase filename.
 *
 * @param {string} emojiName
 * @param {Set<string>} usedLowercaseNames
 * @returns {string}
 */
export function allocateUniquePngFilename(emojiName, usedLowercaseNames) {
  const base = sanitizeFilename(emojiName);
  let candidate = `${base}.png`;
  let counter = 2;

  while (usedLowercaseNames.has(candidate.toLowerCase())) {
    candidate = `${base}_${counter}.png`;
    counter += 1;
  }

  usedLowercaseNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Infer a clean emoji name from an image URL or alt text (for context menu single exports).
 *
 * @param {string} imageUrl
 * @param {string} [hintName]
 * @returns {string}
 */
export function inferEmojiNameFromUrl(imageUrl, hintName = '') {
  if (hintName && hintName.trim()) {
    return sanitizeFilename(hintName);
  }
  try {
    const parsed = new URL(imageUrl);
    // Slack emoji URLs look like:
    // https://emoji.slack-edge.com/T01234567/party_parrot/1a2b3c4d5e6f.gif
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length >= 2 && parsed.hostname.includes('slack-edge.com')) {
      return sanitizeFilename(decodeURIComponent(segments[segments.length - 2]));
    }
    const last = segments[segments.length - 1] || 'slack_emoji';
    return sanitizeFilename(decodeURIComponent(last.replace(IMAGE_EXT_REGEX, '')));
  } catch {
    return 'slack_emoji';
  }
}
