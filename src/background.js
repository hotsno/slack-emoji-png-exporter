import { inferEmojiNameFromUrl } from './emoji-utils.js';
import { blobToBase64DataUrl, fetchImageAsPngBlob } from './png-converter.js';

const CONTEXT_MENU_ID = 'export-slack-emoji-png';

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: 'Export Slack Emoji as PNG',
      contexts: ['image'],
      documentUrlPatterns: ['https://*.slack.com/*'],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID || !info.srcUrl) {
    return;
  }

  try {
    // Try to read the emoji alt/data-stringify-emoji attribute from the page if possible
    let hintName = '';
    if (tab?.id) {
      try {
        const res = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          args: [info.srcUrl],
          func: (src) => {
            const imgs = Array.from(document.querySelectorAll('img'));
            const match = imgs.find((img) => img.src === src || img.getAttribute('src') === src);
            if (!match) return '';
            return (
              match.getAttribute('data-stringify-emoji') ||
              match.closest('[data-stringify-emoji]')?.getAttribute('data-stringify-emoji') ||
              match.getAttribute('alt') ||
              ''
            );
          },
        });
        hintName = res?.[0]?.result || '';
      } catch {
        // Fallback to URL-based name
      }
    }

    const baseName = inferEmojiNameFromUrl(info.srcUrl, hintName);
    const { blob } = await fetchImageAsPngBlob(info.srcUrl, { size: 0 });
    const dataUrl = await blobToBase64DataUrl(blob);

    await chrome.downloads.download({
      url: dataUrl,
      filename: `${baseName}.png`,
      saveAs: false,
    });
  } catch (err) {
    console.error('[Slack Emoji PNG Exporter] Context menu export failed:', err);
  }
});
