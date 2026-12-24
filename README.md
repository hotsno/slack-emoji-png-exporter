# Slack Emoji PNG Exporter

A lightweight, zero-dependency Chrome extension (Manifest V3) that exports custom Slack workspace emojis as individual `.png` files or a bulk `.zip` archive.

## Features

- **Automatic Slack workspace detection**: Finds any open `*.slack.com` tab (`app.slack.com` or `<workspace>.slack.com/customize/emoji`) and loads your custom emojis with support for multiple workspaces.
- **True PNG conversion**: Converts `GIF` (first frame with transparency), `JPG`, `WebP`, and `PNG` emojis cleanly to `.png` files. Losslessly preserves original PNG bytes when using Original size.
- **Optional output sizing**: Export at **Original** dimensions, or neatly fit into transparent **128×128**, **256×256**, or **512×512** PNG squares.
- **Single & bulk ZIP export**: Export any individual emoji in 1 click, or bundle selected / all visible emojis into a standard `.zip` archive with live progress and cancellation.
- **Full-tab exporter mode**: Click `⤢` in the popup header to open a full browser tab so large exports won't be interrupted if you click away.
- **Right-click quick export**: Right-click any emoji image directly inside Slack and choose **Export Slack Emoji as PNG**.

## Installation (Load Unpacked)

1. Open Chrome and navigate to `chrome://extensions`.
2. Toggle **Developer mode** on (top-right corner).
3. Click **Load unpacked** and select this folder.
4. Open your Slack workspace in Chrome (`https://app.slack.com` or `https://<your-team>.slack.com/customize/emoji`).
5. Click the **Slack Emoji PNG Exporter** icon in the Chrome toolbar.

## Running Tests

```bash
node --test tests/extension.test.mjs
```
