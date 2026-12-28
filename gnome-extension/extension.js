// SPDX-License-Identifier: GPL-3.0-or-later
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {clearCache as clearArtCache} from './lib/art.js';
import {AudioManager} from './lib/audio.js';
import {BridgeSync} from './lib/bridgeSetup.js';
import {MediaKeys} from './lib/mediaKeys.js';
import {PlayerManager} from './lib/mpris.js';
import {EarfulIndicator} from './lib/panel.js';
import {PauseOthers} from './lib/pauseOthers.js';
import {ToastManager} from './lib/toasts.js';

// 0.3.0 gave popups a design of their own: start it from the shared one,
// so an update changes nothing on screen.
// It also put popups anywhere: the old corner becomes a place across and
// down the screen.
// Settings can be opened before the shell runs the new version: what was
// already set there stays.
function migrateSettings(settings) {
    const version = settings.get_int('settings-version');
    if (version >= 2)
        return;
    if (version < 1) {
        for (const key of ['design', 'design-color', 'design-opacity']) {
            const value = settings.get_user_value(key);
            if (value && !settings.get_user_value(`popup-${key}`))
                settings.set_value(`popup-${key}`, value);
        }
    }
    const placed = settings.get_user_value('toast-x') || settings.get_user_value('toast-y');
    if (settings.get_user_value('toast-position') && !placed) {
        const [vertical, side] = settings.get_string('toast-position').split('-');
        settings.set_int('toast-x', {left: 0, center: 50, right: 100}[side] ?? 100);
        settings.set_int('toast-y', vertical === 'bottom' ? 100 : 0);
    }
    settings.reset('toast-position');
    settings.set_int('settings-version', 2);
}

export default class EarfulExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        migrateSettings(this._settings);
        this._manager = new PlayerManager();
        this._audio = new AudioManager(this._manager);
        this._toasts = new ToastManager(this._settings, this._manager, this.dir);
        this._pauseOthers = new PauseOthers(this._settings, this._manager);
        this._mediaKeys = new MediaKeys(this._settings, this._manager);

        this._indicator = new EarfulIndicator(this, this._settings, this._manager, this._audio);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');

        Main.wm.addKeybinding('toggle-focus-mode', this._settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
            () => this._toggleFocusMode());

        this._bridge = new BridgeSync(this._settings,
            GLib.build_filenamev([this.path, 'bridge', 'earful-host.js']));
    }

    disable() {
        this._bridge.destroy();
        this._bridge = null;
        Main.wm.removeKeybinding('toggle-focus-mode');

        this._indicator.destroy();
        this._indicator = null;
        this._mediaKeys.destroy();
        this._mediaKeys = null;
        this._pauseOthers.destroy();
        this._pauseOthers = null;
        this._toasts.destroy();
        this._toasts = null;
        this._audio.destroy();
        this._audio = null;
        this._manager.destroy();
        this._manager = null;
        this._settings = null;
        clearArtCache();
    }

    _toggleFocusMode() {
        const focus = !this._settings.get_boolean('focus-mode');
        this._settings.set_boolean('focus-mode', focus);
        const label = focus ? _('Focus mode on') : _('Focus mode off');
        const osd = Main.osdWindowManager;
        // GNOME 49 replaced show(monitor, icon, label) with showAll(icon, label).
        if (osd.showAll)
            osd.showAll(this._indicator.earfulIcon, label);
        else
            osd.show(-1, this._indicator.earfulIcon, label);
    }
}
