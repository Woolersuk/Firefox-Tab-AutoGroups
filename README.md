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
- Optional group-scoped tab context-menu item: "Close other tabs in this group" (Preferences → Close other tabs scope)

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

## Close tabs scope

Firefox's built-in tab context-menu item "Close Other Tabs" cannot be changed by an extension, so it always acts on all tabs regardless of grouping. When Preferences → Close other tabs scope is set to "This tab group only" (the default), this extension adds its own "Close other tabs in this group" item to the tab right-click menu; use that instead of the built-in item to stay inside the current group. Pinned tabs are never closed. A tab that is not in a group is treated as part of the ungrouped set, so grouped tabs are preserved. Set the scope to "All tabs (Firefox default)" to hide the extra item and use only Firefox's built-in behaviour.

## Differences from the Edge version

- Uses `background.scripts` (event page) instead of a service worker; Firefox ignores `service_worker` when `scripts` is present, so both keys are kept for cross-browser compatibility.
- Uses `options_ui` instead of `options_page`.
- Adds `browser_specific_settings.gecko` for AMO packaging.

# Firefox-Tab-AutoGroups
