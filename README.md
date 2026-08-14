# Auto Tab Grouper for Firefox

A port of the Edge Auto Tab Grouper extension, rebuilt as a Firefox add-on.

Features:

- Group-based configuration
- Multiple URL patterns per group
- Automatic priority numbering
- Modern centred UI
- Colour previews
- Organise Current Window
- Organise All Windows
- Import / Export JSON
- Diagnostics log

Example:

Azure

- *.visualstudio.com
- *.azure.com
- portal.azure.com

GitHub

- github.com
- gist.github.com

## Requirements

- Firefox 140 or later (Tab Groups API support)

## Install / Test locally

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click "Load Temporary Add-on".
3. Select the `manifest.json` in this folder.

Or use `web-ext`:

```sh
web-ext run --firefox=nightly
```

## Differences from the Edge version

- Uses `background.scripts` (event page) instead of a service worker; Firefox ignores `service_worker` when `scripts` is present, so both keys are kept for cross-browser compatibility.
- Uses `options_ui` instead of `options_page`.
- Adds `browser_specific_settings.gecko` for AMO packaging.

# Firefox-Tab-AutoGroups
