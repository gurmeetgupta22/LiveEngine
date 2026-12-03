import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {RendererIpc} from './lib/ipc.js';
import {PowerMonitor} from './lib/power.js';
import {WindowMonitor} from './lib/windows.js';
import {Playlist} from './lib/playlist.js';
import {RendererProcess, BackgroundPatcher} from './lib/manager.js';
import {LiveEngineIndicator} from './lib/indicator.js';
import * as Log from './lib/logger.js';

export default class LiveEngineExtension extends Extension {
    enable() {
        this._gdmSkipped = false;
        if (Main.sessionMode.currentMode === 'gdm' || Main.sessionMode.isGreeter) {
            this._gdmSkipped = true;
            return;
        }

        this._enabled = true;
        this._started = false;
        this._startupId = 0;
        this._startupIdleId = 0;
        this._settings = this.getSettings();
        this._timeouts = [];
        this._settingIds = [];
        this._sleepId = 0;
        this._sessionId = 0;
        this._suspended = false;
        this._ipcReady = false;
        this._lastPauseAll = null;
        this._lastPausedMonitors = null;
        this._indicator = null;
        this._overviewShowingId = 0;
        this._overviewHidingId = 0;
        this._activityMode = 'desktop';

        this._ipc = new RendererIpc();
        this._process = new RendererProcess(this);
        this._power = new PowerMonitor();
        this._windows = new WindowMonitor();
        this._playlist = new Playlist(this._settings);
        this._bgPatcher = new BackgroundPatcher(this._settings);

        this._process.onCrashExhausted = () => {
            Main.notify(
                _('LiveEngine'),
                _('The wallpaper renderer crashed repeatedly and was stopped.')
            );
        };
        this._ipc.onReady = () => this._onRendererReady();
        this._ipc.onError = message => {
            Log.error(message);
            Main.notify(_('LiveEngine'), message);
        };
        this._ipc.onHasAudioChanged = () => this._syncPlayback();
        this._ipc.onNameVanished = () => {
            this._ipcReady = false;
            this._lastPauseAll = null;
            this._lastPausedMonitors = null;
        };
        this._power.onChanged = () => this._syncPlayback();
        this._windows.onChanged = () => this._syncPlayback();
        this._playlist.onChange = path => this._applySource(path);

        this._bindSettings();
        this._connectSleep();
        this._scheduleStart();
    }

    /**
     * unlock-dialog is required so the live wallpaper can stay mapped behind
     * GNOME's lock screen and unlock dialog. disable() still tears down every
     * signal, timeout, D-Bus watch, and the renderer subprocess.
     */
    disable() {
        if (this._gdmSkipped) {
            this._gdmSkipped = false;
            return;
        }

        this._enabled = false;
        this._started = false;
        this._cancelShellWait();
        this._clearTimeouts();
        this._disconnectSettings();

        if (this._sessionId) {
            Main.sessionMode.disconnect(this._sessionId);
            this._sessionId = 0;
        }
        this._disconnectShellActivity();

        if (this._sleepId) {
            Gio.DBus.system.signal_unsubscribe(this._sleepId);
            this._sleepId = 0;
        }

        this._indicator?.destroy();
        this._indicator = null;

        this._bgPatcher?.destroy();
        this._bgPatcher = null;

        this._playlist?.destroy();
        this._windows?.destroy();
        this._power?.destroy();
        this._playlist = null;
        this._windows = null;
        this._power = null;

        if (this._ipc?.ready)
            this._ipc.quit();
        this._ipc?.destroy();
        this._ipc = null;

        this._process?.destroy();
        this._process = null;
        this._settings = null;
        this._ipcReady = false;
    }

    _shellIsReady() {
        if (Main.layoutManager._startingUp)
            return false;
        if (!Main.layoutManager._backgroundGroup)
            return false;
        if (!Main.layoutManager.monitors?.length)
            return false;
        if (!Main.panel?.statusArea?.quickSettings)
            return false;
        return true;
    }

    _cancelShellWait() {
        if (this._startupId) {
            Main.layoutManager.disconnect(this._startupId);
            this._startupId = 0;
        }
        if (this._startupIdleId) {
            GLib.Source.remove(this._startupIdleId);
            this._startupIdleId = 0;
        }
    }

    _scheduleStart() {
        const afterShellReady = () => {
            if (!this._enabled)
                return;
            // Install the background hook before waiting for the renderer
            // startup delay. GNOME may create overview BackgroundActors during
            // that delay; the patcher records them and swaps in the live clone
            // as soon as the renderer actor becomes available.
            try {
                this._bgPatcher.enable();
            } catch (e) {
                Log.warn(`Could not install background patch early: ${e.message}`);
            }
            let idlePasses = 0;
            this._startupIdleId = GLib.idle_add(GLib.PRIORITY_LOW, () => {
                if (!this._enabled) {
                    this._startupIdleId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                // Let other extensions and the stock wallpaper finish first.
                idlePasses += 1;
                if (idlePasses < 3)
                    return GLib.SOURCE_CONTINUE;
                this._startupIdleId = 0;
                const delay = Math.max(0, this._settings.get_int('startup-delay-ms'));
                this._addTimeout(delay, () => this._start());
                return GLib.SOURCE_REMOVE;
            });
        };

        if (this._shellIsReady()) {
            afterShellReady();
            return;
        }

        Log.debug('Waiting for GNOME Shell startup-complete before starting LiveEngine');
        this._startupId = Main.layoutManager.connect('startup-complete', () => {
            if (this._startupId) {
                Main.layoutManager.disconnect(this._startupId);
                this._startupId = 0;
            }
            afterShellReady();
        });
    }

    _start() {
        if (!this._enabled || this._started)
            return;
        if (!this._shellIsReady()) {
            this._scheduleStart();
            return;
        }

        this._started = true;
        this._process.backgroundPatcher = this._bgPatcher;
        this._bgPatcher.enable();
        this._connectSession();

        this._indicator = new LiveEngineIndicator(this, this);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);

        this._ipc.watch();
        this._process.start();
        this._power.start();
        this._windows.start();
        this._playlist.start();
    }

    next() {
        this._playlist?.next();
    }

    _bindSettings() {
        const reload = key => this._settings.connect(`changed::${key}`, () => this._pushSettings());
        for (const key of [
            'mute', 'volume', 'scale-mode', 'max-fps',
            'crossfade', 'crossfade-ms', 'user-paused', 'play-on-lock-screen',
            'pause-on-fullscreen', 'pause-when-covered', 'pause-on-low-battery',
            'battery-threshold', 'battery-only-discharging', 'show-indicator',
        ])
            this._settingIds.push(reload(key));
        this._settingIds.push(this._settings.connect('changed::source-path', () => {
            this._applySource(this._settings.get_string('source-path'));
        }));
    }

    _disconnectSettings() {
        for (const id of this._settingIds)
            this._settings?.disconnect(id);
        this._settingIds = [];
    }

    _connectSession() {
        this._onSessionMode();
        this._sessionId = Main.sessionMode.connect('updated', () => this._onSessionMode());
        this._overviewShowingId = Main.overview.connect('showing', () => this._setActivityMode('overview'));
        this._overviewHidingId = Main.overview.connect('hidden', () => this._setActivityMode('desktop'));
        this._setActivityMode(Main.overview.visible ? 'overview' : 'desktop');
    }

    _disconnectShellActivity() {
        if (this._overviewShowingId) {
            Main.overview?.disconnect(this._overviewShowingId);
            this._overviewShowingId = 0;
        }
        if (this._overviewHidingId) {
            Main.overview?.disconnect(this._overviewHidingId);
            this._overviewHidingId = 0;
        }
    }

    _setActivityMode(mode) {
        if (this._activityMode === mode)
            return;
        this._activityMode = mode;
        this._ipc?.setActivityMode(mode);
    }

    _onSessionMode() {
        const locked = Main.sessionMode.currentMode === 'unlock-dialog' ||
            Main.sessionMode.isLocked;
        this._indicator?.setLocked(locked);
        this._syncPlayback();
    }

    _connectSleep() {
        this._sleepId = Gio.DBus.system.signal_subscribe(
            'org.freedesktop.login1',
            'org.freedesktop.login1.Manager',
            'PrepareForSleep',
            '/org/freedesktop/login1',
            null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                const [goingToSleep] = params.deep_unpack();
                this._suspended = Boolean(goingToSleep);
                if (goingToSleep) {
                    this._ipc?.pause();
                } else {
                    this._addTimeout(800, () => this._syncPlayback());
                }
            }
        );
    }

    _onRendererReady() {
        this._ipcReady = true;
        this._lastPauseAll = null;
        this._lastPausedMonitors = null;
        this._process.noteHealthy();
        this._pushSettings();
        const path = this._settings.get_string('source-path') || this._playlist.current();
        if (path)
            this._applySource(path);
        this._syncPlayback();
    }

    _pushSettings() {
        if (!this._ipc?.ready)
            return;
        this._ipc.setMute(this._settings.get_boolean('mute'));
        this._ipc.setVolume(this._settings.get_int('volume') / 100);
        this._ipc.setScaleMode(this._settings.get_string('scale-mode'));
        this._ipc.setFps(this._settings.get_int('max-fps'));
        this._ipc.setActivityMode(this._activityMode);
        this._ipc.setCrossfade(
            this._settings.get_boolean('crossfade'),
            this._settings.get_int('crossfade-ms')
        );
        this._windows.pauseOnFullscreen = this._settings.get_boolean('pause-on-fullscreen');
        this._windows.pauseWhenCovered = this._settings.get_boolean('pause-when-covered');
        this._syncPlayback();
    }

    _applySource(path) {
        if (!path || !this._ipc?.ready)
            return;
        this._ipc.setSource(path);
        this._syncPlayback();
    }

    _syncPlayback() {
        if (!this._ipc?.ready)
            return;

        this._windows.pauseOnFullscreen = this._settings.get_boolean('pause-on-fullscreen');
        this._windows.pauseWhenCovered = this._settings.get_boolean('pause-when-covered');

        const locked = Main.sessionMode.currentMode === 'unlock-dialog' ||
            Main.sessionMode.isLocked;
        const pauseOnLock = locked && !this._settings.get_boolean('play-on-lock-screen');
        const userPaused = this._settings.get_boolean('user-paused');
        const batteryPaused = this._power.shouldPause(
            this._settings.get_boolean('pause-on-low-battery'),
            this._settings.get_int('battery-threshold'),
            this._settings.get_boolean('battery-only-discharging')
        );
        const pauseAll = userPaused || batteryPaused || pauseOnLock || this._suspended;

        if (pauseAll !== this._lastPauseAll) {
            if (pauseAll)
                this._ipc.pause();
            else
                this._ipc.resume();
            this._lastPauseAll = pauseAll;
        }

        const pausedMonitors = this._windows.pausedMonitors();
        if (!this._lastPausedMonitors ||
            pausedMonitors.length !== this._lastPausedMonitors.length ||
            pausedMonitors.some((index, i) => index !== this._lastPausedMonitors[i])) {
            this._ipc.setPausedMonitors(pausedMonitors);
            this._lastPausedMonitors = pausedMonitors;
        }
    }

    _addTimeout(ms, cb) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timeouts = this._timeouts.filter(item => item !== id);
            cb();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.push(id);
        return id;
    }

    _clearTimeouts() {
        for (const id of this._timeouts)
            GLib.Source.remove(id);
        this._timeouts = [];
    }
}
