#!/usr/bin/env -S gjs -m
// A fake MPRIS player for testing Earful and recording demos.
//
// Usage: gjs -m tools/fake-player.js [name] [seconds-per-track] [art-dir]
//   name               bus name suffix and identity (default: FakePlayer)
//   seconds-per-track  auto-advance interval, 0 to disable (default: 8)
//   art-dir            optional folder with images used as cover art
//
// Set FAKE_PLAYER_NO_VOLUME=1 to leave out the MPRIS Volume property, like
// players whose volume Earful has to find in the sound mixer.
//
// Track length and seeking:
//   FAKE_PLAYER_LENGTH   track length in seconds; 0 leaves out mpris:length,
//                        like a live stream (default: seconds-per-track, or
//                        a few minutes per track when that is 0)
//   FAKE_PLAYER_NO_SEEK  set to 1 for CanSeek false; SetPosition and Seek
//                        are then ignored
//   FAKE_PLAYER_LOG      file that gets a line per SetPosition / Seek / Next
//                        call: "setposition <seconds>" / "seek <seconds>" /
//                        "next"
//   FAKE_PLAYER_SEEK_MODE how a seek is answered: "normal" (move, emit
//                        Seeked), "ignore" (stay put, like YouTube during an
//                        ad), "silent" (move without Seeked) or "announce"
//                        (move and announce Position instead of Seeked) or
//                        "slow" (move 3.5 s later, like a video buffering)
//
// For demos, these make it look like a real player:
//   FAKE_PLAYER_BUS       bus name suffix, e.g. earful_tab_7.instance42
//   FAKE_PLAYER_IDENTITY  e.g. "YouTube — Google Chrome"
//   FAKE_PLAYER_DESKTOP   desktop entry for the icon, e.g. google-chrome
//   FAKE_PLAYER_TRACKS    JSON file: [[title, artist, album, cover path], ...]

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import {programArgs} from 'system';

const [name = 'FakePlayer', secondsArg = '8', artDir = ''] = programArgs;
const seconds = Number(secondsArg);
const hasVolume = !GLib.getenv('FAKE_PLAYER_NO_VOLUME');
const canSeek = !GLib.getenv('FAKE_PLAYER_NO_SEEK');
const logFile = GLib.getenv('FAKE_PLAYER_LOG');
const lengthEnv = GLib.getenv('FAKE_PLAYER_LENGTH');
const seekMode = GLib.getenv('FAKE_PLAYER_SEEK_MODE') ?? 'normal';
// Lengths in seconds when tracks don't auto-advance, so demos look real.
const LENGTHS = [214, 187, 243, 198, 165];

let TRACKS = [
    ['Midnight Compiler', 'The Semicolons', 'Build Passing'],
    ['Merge Conflict Blues', 'Rebase & The Heads', 'Detached'],
    ['Stack Overflow', 'Null Pointer', 'Segfault Sessions'],
    ['Infinite Loop', 'Recursion', 'Base Case'],
    ['Hello, World', 'The Printlns', 'First Commit'],
];

let covers = [];
const tracksFile = GLib.getenv('FAKE_PLAYER_TRACKS');
if (tracksFile) {
    const [, contents] = GLib.file_get_contents(tracksFile);
    const tracks = JSON.parse(new TextDecoder().decode(contents));
    TRACKS = tracks.map(([title, artist, album]) => [title, artist, album]);
    covers = tracks.map(t => (t[3] ? Gio.File.new_for_path(t[3]).get_uri() : ''));
} else if (artDir) {
    const dir = Gio.File.new_for_path(artDir);
    const files = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    let info;
    while ((info = files.next_file(null)))
        covers.push(dir.get_child(info.get_name()).get_uri());
    covers.sort();
}

const ROOT_IFACE = `
<node>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <method name="Quit"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="CanQuit" type="b" access="read"/>
    <property name="HasTrackList" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
    <property name="SupportedUriSchemes" type="as" access="read"/>
    <property name="SupportedMimeTypes" type="as" access="read"/>
  </interface>
</node>`;

const PLAYER_IFACE = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="PlayPause"/>
    <method name="Play"/>
    <method name="Pause"/>
    <method name="Stop"/>
    <method name="Next"/>
    <method name="Previous"/>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanControl" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="Rate" type="d" access="read"/>
    <method name="SetPosition">
      <arg name="TrackId" type="o" direction="in"/>
      <arg name="Position" type="x" direction="in"/>
    </method>
    <method name="Seek">
      <arg name="Offset" type="x" direction="in"/>
    </method>
    <signal name="Seeked">
      <arg name="Position" type="x"/>
    </signal>
    ${hasVolume ? '<property name="Volume" type="d" access="readwrite"/>' : ''}
  </interface>
</node>`;

let index = 0;
let status = 'Playing';
let volume = 1.0;
// Position in microseconds: where it was at positionTime (monotonic µs),
// moving on from there while playing.
let positionBase = 0;
let positionTime = GLib.get_monotonic_time();

/** The current track's length in microseconds, 0 if unknown. */
function trackLength() {
    let length;
    if (lengthEnv !== null)
        length = Number(lengthEnv);
    else
        length = seconds > 0 ? seconds : LENGTHS[index % LENGTHS.length];
    return Math.max(0, Math.round(length * 1e6)) || 0;
}

function trackId() {
    return `/org/earful/fake/track${index}`;
}

function position() {
    let value = positionBase;
    if (status === 'Playing')
        value += GLib.get_monotonic_time() - positionTime;
    const length = trackLength();
    return length > 0 ? Math.min(value, length) : value;
}

function setPositionValue(value) {
    positionBase = Math.max(0, value);
    positionTime = GLib.get_monotonic_time();
}

function logCall(line) {
    if (!logFile)
        return;
    const stream = Gio.File.new_for_path(logFile)
        .append_to(Gio.FileCreateFlags.NONE, null);
    stream.write_all(new TextEncoder().encode(`${line}\n`), null);
    stream.close(null);
}

/** Tells about a jump the way FAKE_PLAYER_SEEK_MODE says. */
function seeked() {
    if (seekMode === 'silent')
        return;
    if (seekMode === 'announce')
        exportedPlayer.emit_property_changed('Position', new GLib.Variant('x', position()));
    else
        exportedPlayer.emit_signal('Seeked', new GLib.Variant('(x)', [position()]));
    exportedPlayer.flush();
}

const player = {
    CanRaise: true,
    CanQuit: true,
    HasTrackList: false,
    Identity: GLib.getenv('FAKE_PLAYER_IDENTITY') ?? name,
    DesktopEntry: GLib.getenv('FAKE_PLAYER_DESKTOP') ?? '',
    SupportedUriSchemes: [],
    SupportedMimeTypes: [],
    CanGoNext: true,
    CanGoPrevious: true,
    CanPlay: true,
    CanPause: true,
    CanControl: true,
    CanSeek: canSeek,
    Rate: 1.0,

    get Position() {
        return position();
    },

    get Volume() {
        return volume;
    },

    set Volume(value) {
        volume = Math.min(Math.max(value, 0), 1);
        print(`${name}: volume ${volume.toFixed(2)}`);
        notify(['Volume']);
    },

    get PlaybackStatus() {
        return status;
    },

    get Metadata() {
        const [title, artist, album] = TRACKS[index % TRACKS.length];
        const metadata = {
            'mpris:trackid': new GLib.Variant('o', trackId()),
            'xesam:title': new GLib.Variant('s', title),
            'xesam:artist': new GLib.Variant('as', [artist]),
            'xesam:album': new GLib.Variant('s', album),
        };
        const cover = covers.length ? covers[index % covers.length] : '';
        if (cover)
            metadata['mpris:artUrl'] = new GLib.Variant('s', cover);
        const length = trackLength();
        if (length > 0)
            metadata['mpris:length'] = new GLib.Variant('x', length);
        return metadata;
    },

    Raise() {
        print(`${name}: Raise`);
    },
    Quit() {
        loop.quit();
    },
    PlayPause() {
        setStatus(status === 'Playing' ? 'Paused' : 'Playing');
    },
    Play() {
        setStatus('Playing');
    },
    Pause() {
        setStatus('Paused');
    },
    Stop() {
        setStatus('Stopped');
    },
    Next() {
        logCall('next');
        changeTrack(1);
    },
    Previous() {
        changeTrack(-1);
    },
    SetPosition(id, value) {
        logCall(`setposition ${value / 1e6}`);
        // A stale track id means the request was for an earlier track.
        if (!canSeek || id !== trackId() || seekMode === 'ignore')
            return;
        if (seekMode === 'slow') {
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3500, () => {
                // The track may have changed while it "buffered".
                if (id === trackId()) {
                    setPositionValue(value);
                    seeked();
                }
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        const length = trackLength();
        setPositionValue(length > 0 ? Math.min(value, length) : value);
        print(`${name}: position ${(position() / 1e6).toFixed(1)}`);
        seeked();
    },
    Seek(offset) {
        logCall(`seek ${offset / 1e6}`);
        if (!canSeek || seekMode === 'ignore')
            return;
        const target = position() + offset;
        const length = trackLength();
        // Past the end goes to the next track, as the MPRIS spec says.
        if (length > 0 && target > length) {
            changeTrack(1);
            return;
        }
        setPositionValue(target);
        print(`${name}: position ${(position() / 1e6).toFixed(1)}`);
        seeked();
    },
};

const exportedRoot = Gio.DBusExportedObject.wrapJSObject(ROOT_IFACE, player);
const exportedPlayer = Gio.DBusExportedObject.wrapJSObject(PLAYER_IFACE, player);

function notify(props) {
    for (const prop of props) {
        let value;
        if (prop === 'Metadata')
            value = new GLib.Variant('a{sv}', player.Metadata);
        else if (prop === 'Volume')
            value = new GLib.Variant('d', volume);
        else
            value = new GLib.Variant('s', player[prop]);
        exportedPlayer.emit_property_changed(prop, value);
    }
    exportedPlayer.flush();
}

function setStatus(newStatus) {
    // Keep the position where it is when playback pauses or resumes.
    setPositionValue(newStatus === 'Stopped' ? 0 : position());
    status = newStatus;
    print(`${name}: ${status}`);
    notify(['PlaybackStatus']);
}

function changeTrack(delta) {
    index = (index + delta + TRACKS.length) % TRACKS.length;
    setPositionValue(0);
    print(`${name}: ${TRACKS[index][0]}`);
    notify(['Metadata']);
}

const loop = new GLib.MainLoop(null, false);

Gio.bus_own_name(Gio.BusType.SESSION,
    `org.mpris.MediaPlayer2.${GLib.getenv('FAKE_PLAYER_BUS') ?? name.replace(/[^A-Za-z0-9_]/g, '_')}`,
    Gio.BusNameOwnerFlags.NONE,
    connection => {
        exportedRoot.export(connection, '/org/mpris/MediaPlayer2');
        exportedPlayer.export(connection, '/org/mpris/MediaPlayer2');
    },
    () => print(`${name}: ready`),
    () => {
        printerr(`${name}: could not own bus name`);
        loop.quit();
    });

if (seconds > 0) {
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
        if (status === 'Playing')
            changeTrack(1);
        return GLib.SOURCE_CONTINUE;
    });
}

loop.run();
