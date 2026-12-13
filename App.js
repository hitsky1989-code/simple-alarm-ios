import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  SafeAreaView,
  StyleSheet,
  Text,
  View,
  FlatList,
  Switch,
  TouchableOpacity,
  Modal,
  TextInput,
  ActivityIndicator,
  Platform,
  Vibration,
  KeyboardAvoidingView,
  Keyboard,
  ScrollView,
  Share,
} from 'react-native';
import * as Notifications from 'expo-notifications';
import {
  AudioModule,
  RecordingPresets,
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
} from 'expo-audio';
import * as Linking from 'expo-linking';
import * as Location from 'expo-location';
import * as Speech from 'expo-speech';
import { File, Paths } from 'expo-file-system';
import { StatusBar } from 'expo-status-bar';
import { WebView } from 'react-native-webview';
import { GoogleGenAI } from '@google/genai';
import { AlarmKitBridge } from './modules/simple-alarmkit';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

const STORAGE_FILE = new File(Paths.document, 'simple_alarm_state_v3.json');
const LEGACY_STORAGE_FILE = new File(Paths.document, 'simple_alarm_state_v2.json');
const ALARM_WAV_FILE = new File(Paths.cache, 'alarm_chime_v1.wav');

// Synthesizes a clear, musical C5-E5-G5-C6 harmonic bell chime WAV (16-bit 22.05kHz PCM)
function buildAlarmChimeWav() {
  const sampleRate = 22050;
  const durationSec = 2.4;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  const notes = [
    { start: 0.0, dur: 0.24, freq: 523.25 },
    { start: 0.22, dur: 0.24, freq: 659.25 },
    { start: 0.44, dur: 0.24, freq: 783.99 },
    { start: 0.66, dur: 0.52, freq: 1046.5 },
    { start: 1.32, dur: 0.24, freq: 783.99 },
    { start: 1.56, dur: 0.62, freq: 1046.5 },
  ];

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    let sample = 0;
    for (const n of notes) {
      if (t >= n.start && t < n.start + n.dur) {
        const lt = t - n.start;
        const env = Math.min(1, lt / 0.01) * Math.exp(-lt * 4.2);
        sample +=
          env *
          (0.65 * Math.sin(2 * Math.PI * n.freq * lt) +
            0.25 * Math.sin(2 * Math.PI * n.freq * 2 * lt) +
            0.1 * Math.sin(2 * Math.PI * n.freq * 3 * lt));
      }
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + i * 2, Math.round(clamped * 30000), true);
  }
  return new Uint8Array(buffer);
}

// Injected into YouTube Liked Music / Liked Videos WebView to harvest user's liked songs
const EXTRACT_YT_LIKES_JS = `
(function() {
  function scanLikes() {
    try {
      var found = [];
      var seen = {};
      function addTrack(id, title) {
        if (!id || id.length !== 11 || seen[id]) return;
        var clean = (title || '').replace(/\\s+/g, ' ').trim();
        if (!clean || clean.length < 2 || clean.toLowerCase() === 'watch') return;
        seen[id] = true;
        found.push({ videoId: id, title: clean.slice(0, 90) });
      }

      // 1. Scan DOM links on m.youtube.com playlist
      var anchors = document.querySelectorAll('a[href*="watch?v="]');
      for (var i = 0; i < anchors.length; i++) {
        var a = anchors[i];
        var href = a.getAttribute('href') || '';
        var m = href.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
        if (m) {
          var txt = a.getAttribute('aria-label') || a.innerText || a.textContent || '';
          if (!txt && a.parentElement) {
            txt = a.parentElement.innerText || '';
          }
          var firstLine = (txt.split('\\n')[0] || '').trim();
          if (firstLine && !/^[0-9]+:[0-9]{2}$/.test(firstLine)) {
            addTrack(m[1], firstLine);
          }
        }
      }

      // 2. Also scan ytInitialData JSON if present
      if (window.ytInitialData) {
        var raw = JSON.stringify(window.ytInitialData);
        var re = /"playlistVideoRenderer":\\{"videoId":"([a-zA-Z0-9_-]{11})".*?"title":\\{(?:"runs":\\[\\{"text":"([^"]+)"|"simpleText":"([^"]+)")/g;
        var match;
        while ((match = re.exec(raw)) !== null) {
          addTrack(match[1], match[2] || match[3] || 'Liked Track');
        }
      }

      if (found.length > 0 && window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'YT_LIKES', tracks: found }));
      }
    } catch (e) {}
  }
  scanLikes();
  setInterval(scanLikes, 2200);
})();
true;
`;

// Auto-unmutes and auto-plays YouTube mobile track inside the Ringing Alarm Modal
const AUTOPLAY_YT_PLAYER_JS = `
(function() {
  var notified = false;
  function forcePlay() {
    try {
      var v = document.querySelector('video');
      if (v) {
        v.muted = false;
        v.volume = 1.0;
        if (v.paused) {
          var p = v.play();
          if (p && p.catch) p.catch(function(){});
        }
        if (!v.paused && v.currentTime > 0.1 && !notified && window.ReactNativeWebView) {
          notified = true;
          window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'YT_PLAYING' }));
        }
      }
      var unmuteBtn = document.querySelector('.ytp-unmute, button[aria-label*="Unmute"], button[aria-label*="unmute"]');
      if (unmuteBtn) unmuteBtn.click();
    } catch (e) {}
  }
  setInterval(forcePlay, 700);
})();
true;
`;

function parseYouTubeVideoId(input) {
  if (!input) return null;
  const trimmed = input.trim();
  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) return trimmed;
  const m =
    trimmed.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
    trimmed.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/) ||
    trimmed.match(/shorts\/([a-zA-Z0-9_-]{11})/) ||
    trimmed.match(/embed\/([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

const GEMINI_ALARM_SCHEMA = {
  type: 'object',
  properties: {
    transcript: {
      type: 'string',
      description: 'What the user said (when audio is provided).',
    },
    operations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['add', 'update', 'toggle', 'delete', 'delete_all'],
          },
          targetId: { type: 'string' },
          hour: { type: 'integer' },
          minute: { type: 'integer' },
          label: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['type'],
      },
    },
    reply: { type: 'string' },
  },
  required: ['operations', 'reply'],
};

const QUICK_PROMPTS = [
  'Set alarm 1 min from now',
  'Wake me up at 7:00 AM',
  'Turn off all alarms',
];

const pad2 = (n) => String(n).padStart(2, '0');

function formatDisplayTime(hour24, minute, use24h) {
  if (use24h) {
    return { main: `${pad2(hour24)}:${pad2(minute)}`, period: '' };
  }
  const period = hour24 >= 12 ? 'PM' : 'AM';
  const h12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return { main: `${h12}:${pad2(minute)}`, period };
}

function getMinutesUntil(hour, minute, now) {
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (target <= now) {
    target.setDate(target.getDate() + 1);
  }
  return Math.max(1, Math.ceil((target - now) / 60000));
}

function formatCountdown(totalMinutes) {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `in ${m}m`;
  if (m === 0) return `in ${h}h`;
  return `in ${h}h ${m}m`;
}

function formatAddressFromGeocode(place, coords) {
  if (place) {
    const parts = [
      place.name && place.name !== place.city && !/^\d+$/.test(place.name) ? place.name : place.street,
      place.district || place.subregion,
      place.city,
      place.region,
    ].filter(Boolean);
    const unique = [...new Set(parts)];
    if (unique.length > 0) return unique.slice(0, 3).join(', ');
  }
  if (coords) {
    return `${coords.latitude.toFixed(4)}, ${coords.longitude.toFixed(4)}`;
  }
  return 'Location unavailable';
}

function tryInstantParse(rawText, use24h) {
  const text = rawText.trim();
  const lower = text.toLowerCase();

  if (/\b(and|also|then|change|move|edit|update|instead|except|other than)\b/.test(lower)) {
    return null;
  }

  if (/^(?:please\s+)?(?:delete|remove|clear)\s+all(?:\s+alarms?)?[.!]*$/i.test(lower)) {
    return {
      operations: [{ type: 'delete_all' }],
      reply: 'Deleted all alarms.',
    };
  }

  const toggleAllMatch = lower.match(/^(?:please\s+)?turn\s+(off|on)\s+all(?:\s+alarms?)?[.!]*$/i);
  if (toggleAllMatch) {
    const enabled = toggleAllMatch[1].toLowerCase() === 'on';
    return {
      operations: [{ type: 'toggle_all', enabled }],
      reply: enabled ? 'Turned on all alarms.' : 'Turned off all alarms.',
    };
  }

  if (!/\b(off|delete|remove|cancel|disable)\b/.test(lower)) {
    const relMatch = lower.match(
      /^(?:please\s+)?(?:set\s+(?:an?\s+)?alarm(?:\s+for)?|wake\s+me(?:\s+up)?|alarm)?\s*(?:in\s+)?(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?:\s+from\s+now)?(?:\s+(?:called|named|for)\s+(.+))?[.!]*$/i
    );
    if (relMatch) {
      const amount = parseInt(relMatch[1], 10);
      const unit = relMatch[2].toLowerCase();
      const labelText = (relMatch[3] || 'Alarm').trim();
      if (amount > 0 && amount <= 1440) {
        const ms = unit.startsWith('h') ? amount * 3600000 : amount * 60000;
        const target = new Date(Date.now() + ms);
        const h = target.getHours();
        const m = target.getMinutes();
        const disp = formatDisplayTime(h, m, use24h);
        return {
          operations: [{ type: 'add', hour: h, minute: m, label: labelText, enabled: true }],
          reply: `Alarm set for ${disp.main}${disp.period ? ' ' + disp.period : ''}.`,
        };
      }
    }

    const absMatch = text.match(
      /^(?:please\s+)?(?:set\s+(?:an?\s+)?alarm(?:\s+for|\s+at)?|wake\s+me(?:\s+up)?(?:\s+at)?|alarm(?:\s+for|\s+at)?)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:\s+(?:called|named|for)\s+(.+))?[.!]*$/i
    );
    if (absMatch && (absMatch[2] !== undefined || absMatch[3] !== undefined)) {
      let h = parseInt(absMatch[1], 10);
      const m = absMatch[2] ? parseInt(absMatch[2], 10) : 0;
      const mer = absMatch[3] ? absMatch[3].replace(/\./g, '').toLowerCase() : null;
      const labelText = (absMatch[4] || 'Alarm').trim();

      if (m >= 0 && m <= 59) {
        if (mer) {
          if (h >= 1 && h <= 12) {
            h = h % 12;
            if (mer === 'pm') h += 12;
            const disp = formatDisplayTime(h, m, use24h);
            return {
              operations: [{ type: 'add', hour: h, minute: m, label: labelText, enabled: true }],
              reply: `Alarm set for ${disp.main}${disp.period ? ' ' + disp.period : ''}.`,
            };
          }
        } else if (h >= 0 && h <= 23) {
          const disp = formatDisplayTime(h, m, use24h);
          return {
            operations: [{ type: 'add', hour: h, minute: m, label: labelText, enabled: true }],
            reply: `Alarm set for ${disp.main}${disp.period ? ' ' + disp.period : ''}.`,
          };
        }
      }
    }
  }

  return null;
}

export default function App() {
  const [now, setNow] = useState(new Date());
  const [use24h, setUse24h] = useState(false);
  const [alarms, setAlarms] = useState([]);
  const alarmsRef = useRef([]);
  const hydratedRef = useRef(false);
  const permGrantedRef = useRef(false);
  const aiClientRef = useRef({ key: '', client: null });
  const playerRef = useRef(null);
  const recorderRef = useRef(null);
  const ytSyncWebViewRef = useRef(null);
  const handledUrlRef = useRef('');
  const runCommandRef = useRef(null);

  // In-app Voice Mic Recording state
  const [isRecording, setIsRecording] = useState(false);
  const [recordSecs, setRecordSecs] = useState(0);

  // Location state
  const [currentPlace, setCurrentPlace] = useState('');
  const currentPlaceRef = useRef('');
  const [locGranted, setLocGranted] = useState(false);

  // YouTube Liked Music library state
  const [likedTracks, setLikedTracks] = useState([]);
  const likedTracksRef = useRef([]);
  const [useYouTubeSound, setUseYouTubeSound] = useState(true);
  const useYouTubeSoundRef = useRef(true);
  const [ytModalVisible, setYtModalVisible] = useState(false);
  const [ytPlaylistUrl, setYtPlaylistUrl] = useState('https://m.youtube.com/playlist?list=LM');
  const [manualYtInput, setManualYtInput] = useState('');
  const [activeRingTrack, setActiveRingTrack] = useState(null);
  const [ytPlayingConfirmed, setYtPlayingConfirmed] = useState(false);

  // Manual add/edit modal state
  const [modalVisible, setModalVisible] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [pickerHour12, setPickerHour12] = useState(7);
  const [pickerMinute, setPickerMinute] = useState(0);
  const [pickerPeriod, setPickerPeriod] = useState('AM');
  const [label, setLabel] = useState('Alarm');

  // Ringing state
  const [ringingAlarm, setRingingAlarm] = useState(null);
  const [ringLocationText, setRingLocationText] = useState('Locating you…');
  const lastTriggeredRef = useRef('');

  // Gemini & external Gemini App bridge state
  const [apiKey, setApiKey] = useState(process.env.EXPO_PUBLIC_GEMINI_API_KEY || '');
  const [keyModalVisible, setKeyModalVisible] = useState(false);
  const [bridgeModalVisible, setBridgeModalVisible] = useState(false);
  const [alarmKitModalVisible, setAlarmKitModalVisible] = useState(false);
  const [alarmKitActive, setAlarmKitActive] = useState(AlarmKitBridge.isNativeAvailable);
  const [command, setCommand] = useState('');
  const [geminiReply, setGeminiReply] = useState('');
  const [geminiError, setGeminiError] = useState(false);
  const [loading, setLoading] = useState(false);

  const syncAlarms = (nextAlarms) => {
    const sorted = [...nextAlarms].sort((a, b) => a.hour * 60 + a.minute - (b.hour * 60 + b.minute));
    alarmsRef.current = sorted;
    setAlarms(sorted);
  };

  const syncLikedTracks = (nextTracks) => {
    likedTracksRef.current = nextTracks;
    setLikedTracks(nextTracks);
  };

  // Refresh live iPhone GPS + street/city address
  const refreshLiveLocation = async (requestIfNeeded = false) => {
    try {
      let perm = await Location.getForegroundPermissionsAsync();
      if (perm.status !== 'granted' && requestIfNeeded) {
        perm = await Location.requestForegroundPermissionsAsync();
      }
      if (perm.status !== 'granted') {
        setLocGranted(false);
        return null;
      }
      setLocGranted(true);

      let pos = await Location.getLastKnownPositionAsync();
      try {
        const fresh = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        if (fresh) pos = fresh;
      } catch {
        // Keep lastKnown if indoor GPS times out
      }
      if (!pos?.coords) return null;

      let geocode = null;
      try {
        const places = await Location.reverseGeocodeAsync({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
        });
        if (places && places.length > 0) geocode = places[0];
      } catch {
        // Fallback to lat/lng formatting
      }

      const formatted = formatAddressFromGeocode(geocode, pos.coords);
      currentPlaceRef.current = formatted;
      setCurrentPlace(formatted);
      return formatted;
    } catch {
      return currentPlaceRef.current || null;
    }
  };

  // Initialize alarm audio player (plays chime even when iPhone Silent Mode is ON)
  const ensureAudioPlayer = async () => {
    try {
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
        shouldPlayInBackground: true,
      });
      if (!ALARM_WAV_FILE.exists) {
        await ALARM_WAV_FILE.write(buildAlarmChimeWav());
      }
      if (!playerRef.current) {
        const player = createAudioPlayer({ uri: ALARM_WAV_FILE.uri });
        player.loop = true;
        player.volume = 1.0;
        playerRef.current = player;
      }
      return playerRef.current;
    } catch {
      return null;
    }
  };

  const pauseBackupChime = () => {
    if (playerRef.current) {
      try {
        playerRef.current.pause();
        playerRef.current.seekTo(0).catch(() => {});
      } catch {
        // Ignore
      }
    }
  };

  const pickRandomLikedTrack = (excludeId = null) => {
    const tracks = likedTracksRef.current;
    if (!tracks || tracks.length === 0) return null;
    const pool = tracks.length > 1 && excludeId ? tracks.filter((t) => t.videoId !== excludeId) : tracks;
    return pool[Math.floor(Math.random() * pool.length)];
  };

  // Rings alarm with Vibration + Voice Location Announcement + YouTube Liked Music (with Chime backup!)
  const triggerRinging = async (alarmObj) => {
    setRingingAlarm(alarmObj);
    setYtPlayingConfirmed(false);
    Vibration.vibrate([0, 700, 400, 700], true);

    const chosenTrack =
      useYouTubeSoundRef.current && likedTracksRef.current.length > 0
        ? pickRandomLikedTrack()
        : null;
    setActiveRingTrack(chosenTrack);

    // Start backup harmonic chime right away (pauses automatically as soon as YouTube audio starts!)
    const player = await ensureAudioPlayer();
    if (player) {
      try {
        player.loop = true;
        player.volume = chosenTrack ? 0.55 : 1.0;
        await player.seekTo(0).catch(() => {});
        player.play();
      } catch {
        // Ignore
      }
    }

    // Fetch fresh iPhone location and announce where the user is out loud!
    const initialPlace = currentPlaceRef.current;
    setRingLocationText(initialPlace || 'Checking your iPhone location…');

    const freshPlace = await refreshLiveLocation(true);
    const finalPlace = freshPlace || initialPlace || 'your current location';
    setRingLocationText(finalPlace);

    try {
      const disp = formatDisplayTime(alarmObj.hour, alarmObj.minute, use24h);
      const timeSpoken = `${disp.main}${disp.period ? ' ' + disp.period : ''}`;
      Speech.stop();
      Speech.speak(
        `${alarmObj.label || 'Alarm'}. It is ${timeSpoken}. You are currently at ${finalPlace}.`,
        { rate: 0.98, pitch: 1.0 }
      );
    } catch {
      // Ignore speech error
    }
  };

  const stopRinging = () => {
    Vibration.cancel();
    Speech.stop().catch(() => {});
    pauseBackupChime();
    setActiveRingTrack(null);
    setYtPlayingConfirmed(false);
    setRingingAlarm(null);
  };

  // Request all necessary iPhone permissions (Notifications, Location, Microphone) & load storage
  useEffect(() => {
    (async () => {
      try {
        if (STORAGE_FILE.exists || LEGACY_STORAGE_FILE.exists) {
          const targetFile = STORAGE_FILE.exists ? STORAGE_FILE : LEGACY_STORAGE_FILE;
          const raw = await targetFile.text();
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed.alarms)) {
            alarmsRef.current = parsed.alarms;
            setAlarms(parsed.alarms);
          }
          if (parsed.apiKey && !apiKey) {
            setApiKey(parsed.apiKey);
          }
          if (typeof parsed.use24h === 'boolean') {
            setUse24h(parsed.use24h);
          }
          if (Array.isArray(parsed.likedTracks)) {
            likedTracksRef.current = parsed.likedTracks;
            setLikedTracks(parsed.likedTracks);
          }
          if (typeof parsed.useYouTubeSound === 'boolean') {
            useYouTubeSoundRef.current = parsed.useYouTubeSound;
            setUseYouTubeSound(parsed.useYouTubeSound);
          }
        }
      } catch {
        // Ignore corrupt storage
      } finally {
        hydratedRef.current = true;
      }

      // Request native iOS 26+ AlarmKit authorization when compiled into a standalone/dev build
      if (AlarmKitBridge.isNativeAvailable) {
        const akGranted = await AlarmKitBridge.requestAuthorizationAsync();
        setAlarmKitActive(akGranted);
      }

      // Request all phone permissions sequentially so iOS presents all prompts cleanly
      try {
        const notifRes = await Notifications.requestPermissionsAsync();
        permGrantedRef.current = notifRes.status === 'granted';
      } catch {}

      await refreshLiveLocation(true);

      try {
        await requestRecordingPermissionsAsync();
      } catch {}

      await ensureAudioPlayer();
    })();

    const recvSub = Notifications.addNotificationReceivedListener((notif) => {
      const title = notif?.request?.content?.title || 'Alarm';
      const nowTime = new Date();
      triggerRinging({
        hour: nowTime.getHours(),
        minute: nowTime.getMinutes(),
        label: title,
      });
    });

    const respSub = Notifications.addNotificationResponseReceivedListener((resp) => {
      const title = resp?.notification?.request?.content?.title || 'Alarm';
      const nowTime = new Date();
      triggerRinging({
        hour: nowTime.getHours(),
        minute: nowTime.getMinutes(),
        label: title,
      });
    });

    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => {
      clearInterval(timer);
      recvSub.remove();
      respSub.remove();
      if (playerRef.current) {
        try {
          playerRef.current.remove();
          playerRef.current = null;
        } catch {}
      }
    };
  }, []);

  // Recording duration ticker
  useEffect(() => {
    if (!isRecording) {
      setRecordSecs(0);
      return;
    }
    const id = setInterval(() => setRecordSecs((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [isRecording]);

  // Persist state to iPhone storage
  useEffect(() => {
    if (!hydratedRef.current) return;
    useYouTubeSoundRef.current = useYouTubeSound;
    STORAGE_FILE.write(
      JSON.stringify({
        alarms,
        apiKey,
        use24h,
        likedTracks,
        useYouTubeSound,
      })
    ).catch(() => {});
  }, [alarms, apiKey, use24h, likedTracks, useYouTubeSound]);

  // Foreground exact-second alarm detector
  useEffect(() => {
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}:${now.getMinutes()}`;
    if (now.getSeconds() <= 2 && lastTriggeredRef.current !== key) {
      const due = alarms.find(
        (a) => a.enabled && a.hour === now.getHours() && a.minute === now.getMinutes()
      );
      if (due) {
        lastTriggeredRef.current = key;
        triggerRinging(due);
      }
    }
  }, [now, alarms]);

  // Dedicated In-App Voice Mic Recorder -> Gemini 3.5 Flash-Lite Multimodal Audio
  const toggleVoiceRecording = async () => {
    if (loading) return;

    if (!apiKey.trim()) {
      setKeyModalVisible(true);
      return;
    }

    if (isRecording) {
      // Stop & send audio directly to Gemini
      setIsRecording(false);
      setLoading(true);
      setGeminiError(false);
      setGeminiReply('Listening with Gemini…');

      try {
        const recorder = recorderRef.current;
        if (!recorder) throw new Error('Recorder not active');
        await recorder.stop();
        const uri = recorder.uri;

        // Restore loudspeaker mode immediately after stopping microphone!
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
          shouldPlayInBackground: true,
        }).catch(() => {});

        if (!uri) throw new Error('No audio recorded');
        const audioFile = new File(uri);
        const base64Audio = await audioFile.base64();

        const ai = getAIClient(apiKey.trim());
        const snapshotNow = new Date();
        const current24 = `${pad2(snapshotNow.getHours())}:${pad2(snapshotNow.getMinutes())}`;
        const currentAlarms = alarmsRef.current.map((a) => ({
          id: a.id,
          h: a.hour,
          m: a.minute,
          label: a.label,
          on: a.enabled,
        }));

        const interaction = await ai.interactions.create({
          model: 'gemini-3.5-flash-lite',
          store: false,
          generation_config: {
            thinking_level: 'minimal',
          },
          system_instruction:
            'Listen to the spoken command for an iPhone alarm app. Fill `transcript` with what the user said, map the command to `operations` (`add`, `update`, `toggle`, `delete`, `delete_all`) using 24h `hour` (0-23) and `minute` (0-59), and keep `reply` under 12 words.',
          input: [
            {
              type: 'text',
              text: `Now(24h):${current24}\nalarms:${JSON.stringify(currentAlarms)}\nExecute the spoken alarm command in this audio.`,
            },
            {
              type: 'audio',
              data: base64Audio,
              mime_type: 'audio/mp4',
            },
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: GEMINI_ALARM_SCHEMA,
          },
        });

        const rawText = (interaction.output_text || '{}')
          .replace(/^```json\s*/i, '')
          .replace(/```$/i, '')
          .trim();
        const parsed = JSON.parse(rawText);
        const ops = Array.isArray(parsed.operations) ? parsed.operations : [];

        applyOperations(ops);
        const heardPrefix = parsed.transcript ? `"${parsed.transcript}" → ` : '';
        setGeminiReply(`${heardPrefix}${parsed.reply || 'Alarm updated.'}`);
      } catch (err) {
        setGeminiError(true);
        setGeminiReply(`Voice error: ${err?.message ? err.message.slice(0, 85) : 'Please try speaking again.'}`);
      } finally {
        setLoading(false);
      }
      return;
    }

    // Start recording
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        setGeminiError(true);
        setGeminiReply('Microphone access denied. Enable Microphone for Expo Go in iPhone Settings.');
        return;
      }

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
      });

      const recorder = new AudioModule.AudioRecorder(RecordingPresets.HIGH_QUALITY);
      await recorder.prepareToRecordAsync();
      recorder.record();
      recorderRef.current = recorder;
      setGeminiError(false);
      setGeminiReply('Speak now (e.g. "Set an alarm for 6:30 AM"), then tap Stop…');
      setIsRecording(true);
    } catch (err) {
      setIsRecording(false);
      setGeminiError(true);
      setGeminiReply(`Could not start mic: ${err?.message || 'Unknown error'}`);
    }
  };

  // Merge newly discovered YouTube Liked Music tracks from WebView
  const handleYtWebViewMessage = (event) => {
    try {
      const msg = JSON.parse(event?.nativeEvent?.data || '{}');
      if (msg.type === 'YT_LIKES' && Array.isArray(msg.tracks) && msg.tracks.length > 0) {
        const map = new Map(likedTracksRef.current.map((t) => [t.videoId, t]));
        for (const t of msg.tracks) {
          if (t.videoId && !map.has(t.videoId)) {
            map.set(t.videoId, { videoId: t.videoId, title: t.title || 'Liked Music' });
          }
        }
        syncLikedTracks(Array.from(map.values()));
      }
    } catch {}
  };

  const addManualYouTubeSong = () => {
    const vid = parseYouTubeVideoId(manualYtInput);
    if (!vid) return;
    const exists = likedTracksRef.current.some((t) => t.videoId === vid);
    if (!exists) {
      syncLikedTracks([
        { videoId: vid, title: `YouTube Track (${vid})` },
        ...likedTracksRef.current,
      ]);
    }
    setManualYtInput('');
  };

  const snoozeRinging = () => {
    const current = ringingAlarm;
    stopRinging();
    if (!current) return;
    const snoozeTime = new Date(Date.now() + 5 * 60000);
    addOrReplaceAlarm({
      hour: snoozeTime.getHours(),
      minute: snoozeTime.getMinutes(),
      alarmLabel: `${current.label || 'Alarm'} (Snooze)`,
    });
    setGeminiError(false);
    setGeminiReply('Snoozed for 5 minutes.');
  };

  const scheduleOSNotification = async (h, m, alarmLabel) => {
    try {
      // 1. Prefer native Apple iOS 26+ AlarmKit (Lock Screen, Dynamic Island, Silent & Focus breakthrough)
      if (AlarmKitBridge.isNativeAvailable) {
        const akId = await AlarmKitBridge.scheduleDailyAlarmAsync({
          hour: h,
          minute: m,
          title: alarmLabel || 'Alarm',
        });
        if (akId) return `alarmkit:${akId}`;
      }

      // 2. Fallback inside Expo Go: local iOS calendar notification
      if (!permGrantedRef.current) {
        const perm = await Notifications.requestPermissionsAsync();
        permGrantedRef.current = perm.status === 'granted';
      }
      const trigger =
        Platform.OS === 'ios'
          ? {
              type: Notifications.SchedulableTriggerInputTypes?.CALENDAR || 'calendar',
              hour: h,
              minute: m,
              repeats: true,
            }
          : {
              type: Notifications.SchedulableTriggerInputTypes?.DAILY || 'daily',
              hour: h,
              minute: m,
            };

      const disp = formatDisplayTime(h, m, use24h);
      const locNote = currentPlaceRef.current ? ` · 📍 ${currentPlaceRef.current}` : '';
      return await Notifications.scheduleNotificationAsync({
        content: {
          title: alarmLabel || 'Alarm',
          body: `It's ${disp.main}${disp.period ? ' ' + disp.period : ''}${locNote}`,
          sound: 'default',
        },
        trigger,
      });
    } catch {
      return null;
    }
  };

  const cancelOSNotification = (notificationId) => {
    if (!notificationId) return;
    if (String(notificationId).startsWith('alarmkit:')) {
      AlarmKitBridge.cancelAlarmAsync(String(notificationId).slice(9));
      return;
    }
    Notifications.cancelScheduledNotificationAsync(notificationId).catch(() => {});
  };

  const addOrReplaceAlarm = ({ id = null, hour, minute, alarmLabel = 'Alarm', enabled = true }) => {
    const safeH = ((Math.round(Number(hour)) % 24) + 24) % 24;
    const safeM = Math.min(59, Math.max(0, Math.round(Number(minute) || 0)));
    const cleanLabel = (alarmLabel || 'Alarm').trim() || 'Alarm';

    const current = [...alarmsRef.current];
    const existingIdx = id
      ? current.findIndex((a) => a.id === id)
      : current.findIndex((a) => a.hour === safeH && a.minute === safeM);

    let targetId;
    if (existingIdx >= 0) {
      cancelOSNotification(current[existingIdx].notificationId);
      targetId = current[existingIdx].id;
      current[existingIdx] = {
        ...current[existingIdx],
        hour: safeH,
        minute: safeM,
        label: cleanLabel,
        enabled,
        notificationId: null,
      };
    } else {
      targetId = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      current.push({
        id: targetId,
        hour: safeH,
        minute: safeM,
        label: cleanLabel,
        enabled,
        notificationId: null,
      });
    }

    syncAlarms(current);

    if (enabled) {
      scheduleOSNotification(safeH, safeM, cleanLabel).then((notificationId) => {
        if (!notificationId) return;
        const latest = [...alarmsRef.current];
        const idx = latest.findIndex((a) => a.id === targetId && a.enabled);
        if (idx >= 0) {
          latest[idx] = { ...latest[idx], notificationId };
          alarmsRef.current = latest;
          setAlarms(latest);
        }
      });
    }
  };

  const toggleAlarmById = (id, forceEnabled = null) => {
    const current = [...alarmsRef.current];
    const idx = current.findIndex((a) => a.id === id);
    if (idx < 0) return;

    const target = current[idx];
    const nextEnabled = typeof forceEnabled === 'boolean' ? forceEnabled : !target.enabled;
    cancelOSNotification(target.notificationId);

    current[idx] = { ...target, enabled: nextEnabled, notificationId: null };
    syncAlarms(current);

    if (nextEnabled) {
      scheduleOSNotification(target.hour, target.minute, target.label).then((notificationId) => {
        if (!notificationId) return;
        const latest = [...alarmsRef.current];
        const i = latest.findIndex((a) => a.id === id && a.enabled);
        if (i >= 0) {
          latest[i] = { ...latest[i], notificationId };
          alarmsRef.current = latest;
          setAlarms(latest);
        }
      });
    }
  };

  const toggleAllAlarms = (enabled) => {
    for (const a of alarmsRef.current) {
      toggleAlarmById(a.id, enabled);
    }
  };

  const deleteAlarmById = (id) => {
    const current = [...alarmsRef.current];
    const target = current.find((a) => a.id === id);
    if (target) cancelOSNotification(target.notificationId);
    syncAlarms(current.filter((a) => a.id !== id));
  };

  const deleteAllAlarms = () => {
    Notifications.cancelAllScheduledNotificationsAsync().catch(() => {});
    syncAlarms([]);
  };

  const openAddModal = () => {
    const nextHour = (now.getHours() + 1) % 24;
    setEditingId(null);
    setPickerPeriod(nextHour >= 12 ? 'PM' : 'AM');
    setPickerHour12(nextHour % 12 === 0 ? 12 : nextHour % 12);
    setPickerMinute(0);
    setLabel('Alarm');
    setModalVisible(true);
  };

  const openEditModal = (item) => {
    setEditingId(item.id);
    setPickerPeriod(item.hour >= 12 ? 'PM' : 'AM');
    setPickerHour12(item.hour % 12 === 0 ? 12 : item.hour % 12);
    setPickerMinute(item.minute);
    setLabel(item.label);
    setModalVisible(true);
  };

  const saveFromModal = () => {
    let h24 = pickerHour12 % 12;
    if (pickerPeriod === 'PM') h24 += 12;
    setModalVisible(false);
    addOrReplaceAlarm({
      id: editingId,
      hour: h24,
      minute: pickerMinute,
      alarmLabel: label,
      enabled: true,
    });
  };

  const findMatchingAlarm = (op) => {
    const list = alarmsRef.current;
    if (op.targetId) {
      const byId = list.find((a) => a.id === op.targetId);
      if (byId) return byId;
    }
    if (typeof op.hour === 'number' && !Number.isNaN(op.hour)) {
      const byTime = list.find(
        (a) => a.hour === Number(op.hour) && (typeof op.minute !== 'number' || a.minute === Number(op.minute))
      );
      if (byTime) return byTime;
    }
    if (op.label) {
      const q = op.label.toLowerCase();
      const byLabel = list.find((a) => a.label.toLowerCase().includes(q));
      if (byLabel) return byLabel;
    }
    if (list.length === 1) return list[0];
    return null;
  };

  const applyOperations = (ops) => {
    for (const op of ops) {
      if (op.type === 'add' && op.hour !== undefined && op.hour !== null) {
        addOrReplaceAlarm({
          hour: Number(op.hour),
          minute: Number(op.minute || 0),
          alarmLabel: op.label || 'Alarm',
          enabled: op.enabled !== false,
        });
      } else if (op.type === 'update') {
        const match = findMatchingAlarm(op);
        addOrReplaceAlarm({
          id: match?.id || null,
          hour: op.hour !== undefined ? Number(op.hour) : match?.hour ?? 7,
          minute: op.minute !== undefined ? Number(op.minute) : match?.minute ?? 0,
          alarmLabel: op.label || match?.label || 'Alarm',
          enabled: typeof op.enabled === 'boolean' ? op.enabled : true,
        });
      } else if (op.type === 'toggle') {
        const match = findMatchingAlarm(op);
        if (match) {
          toggleAlarmById(match.id, typeof op.enabled === 'boolean' ? op.enabled : null);
        }
      } else if (op.type === 'toggle_all') {
        toggleAllAlarms(Boolean(op.enabled));
      } else if (op.type === 'delete') {
        const match = findMatchingAlarm(op);
        if (match) deleteAlarmById(match.id);
      } else if (op.type === 'delete_all') {
        deleteAllAlarms();
      }
    }
  };

  const getAIClient = (trimmedKey) => {
    if (aiClientRef.current.key !== trimmedKey || !aiClientRef.current.client) {
      aiClientRef.current = {
        key: trimmedKey,
        client: new GoogleGenAI({ apiKey: trimmedKey }),
      };
    }
    return aiClientRef.current.client;
  };

  const runGeminiCommand = async (overrideText) => {
    const promptText = (typeof overrideText === 'string' ? overrideText : command).trim();
    if (!promptText) return;

    Keyboard.dismiss();
    setGeminiError(false);

    const instant = tryInstantParse(promptText, use24h);
    if (instant) {
      applyOperations(instant.operations);
      setGeminiReply(instant.reply);
      if (typeof overrideText !== 'string') setCommand('');
      return;
    }

    if (!apiKey.trim()) {
      setKeyModalVisible(true);
      return;
    }

    setLoading(true);
    try {
      const ai = getAIClient(apiKey.trim());
      const snapshotNow = new Date();
      const current24 = `${pad2(snapshotNow.getHours())}:${pad2(snapshotNow.getMinutes())}`;
      const currentAlarms = alarmsRef.current.map((a) => ({
        id: a.id,
        h: a.hour,
        m: a.minute,
        label: a.label,
        on: a.enabled,
      }));

      const interaction = await ai.interactions.create({
        model: 'gemini-3.5-flash-lite',
        store: false,
        generation_config: {
          thinking_level: 'minimal',
        },
        system_instruction:
          'Control an iPhone alarm app. Map requests to `operations` (`add`, `update`, `toggle`, `delete`, `delete_all`) using 24h `hour` (0-23) and `minute` (0-59). Use `targetId` from `alarms` when editing/toggling/deleting. Keep `reply` under 10 words.',
        input: `Now(24h):${current24}\nalarms:${JSON.stringify(currentAlarms)}\ncmd:${promptText}`,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: GEMINI_ALARM_SCHEMA,
        },
      });

      const rawText = (interaction.output_text || '{}')
        .replace(/^```json\s*/i, '')
        .replace(/```$/i, '')
        .trim();
      const parsed = JSON.parse(rawText);
      const ops = Array.isArray(parsed.operations) ? parsed.operations : [];

      applyOperations(ops);
      setGeminiReply(parsed.reply || (ops.length ? 'Alarm updated.' : 'Done.'));
      if (typeof overrideText !== 'string') setCommand('');
    } catch (err) {
      setGeminiError(true);
      setGeminiReply(`Gemini error: ${err?.message ? err.message.slice(0, 90) : 'Check your API key & connection.'}`);
    } finally {
      setLoading(false);
    }
  };

  runCommandRef.current = runGeminiCommand;

  // Handle incoming deep links from the official Google Gemini App / Siri Shortcuts
  useEffect(() => {
    const handleIncomingUrl = (incomingUrl) => {
      if (!incomingUrl || handledUrlRef.current === incomingUrl) return;
      try {
        const parsed = Linking.parse(incomingUrl);
        const cmdParam = parsed?.queryParams?.cmd;
        if (typeof cmdParam === 'string' && cmdParam.trim()) {
          handledUrlRef.current = incomingUrl;
          const decoded = decodeURIComponent(cmdParam).trim();
          setTimeout(() => {
            if (runCommandRef.current) {
              runCommandRef.current(decoded);
            }
          }, 250);
        }
      } catch {}
    };

    Linking.getInitialURL().then((initial) => {
      if (initial) handleIncomingUrl(initial);
    });

    const sub = Linking.addEventListener('url', (event) => {
      if (event?.url) handleIncomingUrl(event.url);
    });

    return () => sub.remove();
  }, []);

  const { appDeepLink, httpsBridgeUrl, geminiAppPrompt } = useMemo(() => {
    const rawDeepLink = Linking.createURL('alarm');
    const hostMatch = rawDeepLink.match(/^exp:\/\/([^/]+)/i);
    const host = hostMatch ? hostMatch[1] : null;
    const bridge = host && host.includes('.exp.direct') ? `https://${host}/go` : null;

    const targetBase = bridge || rawDeepLink;
    const prompt = [
      'You are connected to my Simple Alarm app on my iPhone.',
      'Whenever I ask you to set, change, turn off, or delete an alarm, reply with a clickable link in this exact format (URL-encode my alarm command after ?cmd=):',
      `[⏰ Tap to Apply in Simple Alarm](${targetBase}?cmd=URL_ENCODED_COMMAND)`,
      `Example: [⏰ Tap to Apply in Simple Alarm](${targetBase}?cmd=Set%20alarm%20for%207%3A00%20AM)`,
    ].join('\n');

    return {
      appDeepLink: rawDeepLink,
      httpsBridgeUrl: bridge,
      geminiAppPrompt: prompt,
    };
  }, []);

  const shareGeminiAppSetup = async () => {
    try {
      await Share.share({ message: geminiAppPrompt });
    } catch {}
  };

  const nextAlarmBanner = useMemo(() => {
    const active = alarms.filter((a) => a.enabled);
    if (!active.length) return 'No active alarms';
    let minDiff = Infinity;
    let soonest = active[0];
    for (const a of active) {
      const diff = getMinutesUntil(a.hour, a.minute, now);
      if (diff < minDiff) {
        minDiff = diff;
        soonest = a;
      }
    }
    const disp = formatDisplayTime(soonest.hour, soonest.minute, use24h);
    return `Next ${disp.main}${disp.period ? ' ' + disp.period : ''} · ${formatCountdown(minDiff)}`;
  }, [alarms, now, use24h]);

  const clockDisplay = formatDisplayTime(now.getHours(), now.getMinutes(), use24h);

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        {/* Top Live Clock + Location Hero */}
        <View style={styles.heroCard}>
          <View style={styles.heroTopRow}>
            <View style={styles.nextBadge}>
              <View style={[styles.dot, { backgroundColor: alarms.some((a) => a.enabled) ? '#34D399' : '#64748B' }]} />
              <Text style={styles.nextBadgeText} numberOfLines={1}>{nextAlarmBanner}</Text>
            </View>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <TouchableOpacity
                style={styles.formatPill}
                onPress={() => setAlarmKitModalVisible(true)}
              >
                <Text
                  style={[
                    styles.formatPillText,
                    { color: alarmKitActive ? '#34D399' : '#FBBF24' },
                  ]}
                >
                  {alarmKitActive ? ' AlarmKit ON' : ' AlarmKit'}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.formatPill}
                onPress={() =>
                  triggerRinging({
                    hour: now.getHours(),
                    minute: now.getMinutes(),
                    label: 'Test Alarm',
                  })
                }
              >
                <Text style={[styles.formatPillText, { color: '#A5B4FC' }]}>🔔 Test</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.formatPill} onPress={() => setUse24h((v) => !v)}>
                <Text style={styles.formatPillText}>{use24h ? '24H' : '12H'}</Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={styles.clockRow}>
            <Text style={styles.clockMain}>{clockDisplay.main}</Text>
            <View style={styles.clockSide}>
              {!use24h && <Text style={styles.clockPeriod}>{clockDisplay.period}</Text>}
              <Text style={styles.clockSeconds}>{pad2(now.getSeconds())}</Text>
            </View>
          </View>

          <Text style={styles.dateText}>
            {now.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' })}
          </Text>

          {/* Live Phone Location + YouTube Liked Music Status Pills */}
          <View style={styles.statusPillsRow}>
            <TouchableOpacity
              style={styles.metaPill}
              onPress={() => refreshLiveLocation(true)}
            >
              <Text style={styles.metaPillText} numberOfLines={1}>
                📍 {currentPlace || (locGranted ? 'Locating…' : 'Enable Location')}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.metaPill,
                likedTracks.length > 0 && useYouTubeSound && styles.metaPillActive,
              ]}
              onPress={() => setYtModalVisible(true)}
            >
              <Text
                style={[
                  styles.metaPillText,
                  likedTracks.length > 0 && useYouTubeSound && { color: '#FCA5A5' },
                ]}
                numberOfLines={1}
              >
                🎵 {likedTracks.length > 0 ? `YouTube (${likedTracks.length} Liked)` : 'Connect YouTube'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Gemini AI Voice & Text Control Card */}
        <View style={styles.geminiCard}>
          <View style={styles.geminiHeader}>
            <Text style={styles.geminiTitle}>⚡ Gemini Alarm Control</Text>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <TouchableOpacity
                onPress={() => setBridgeModalVisible(true)}
                style={[styles.keyBadge, { backgroundColor: '#312E81' }]}
              >
                <Text style={[styles.keyBadgeText, { color: '#C7D2FE' }]}>🔗 Gemini App</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setKeyModalVisible(true)} style={styles.keyBadge}>
                <Text style={[styles.keyBadgeText, !apiKey && { color: '#FBBF24' }]}>
                  {apiKey ? 'Key ✓' : 'API Key'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* Dedicated One-Tap In-App Voice Alarm Button */}
          <TouchableOpacity
            activeOpacity={0.85}
            style={[
              styles.voiceBtn,
              isRecording && styles.voiceBtnRecording,
              loading && { opacity: 0.7 },
            ]}
            onPress={toggleVoiceRecording}
            disabled={loading}
          >
            {loading && !isRecording ? (
              <ActivityIndicator color="#FFFFFF" size="small" />
            ) : (
              <Text style={styles.voiceBtnText}>
                {isRecording
                  ? `⏹ Tap to Finish Speaking (${recordSecs}s)`
                  : '🎙️ Speak to Set or Change Alarm'}
              </Text>
            )}
          </TouchableOpacity>

          <View style={styles.inputRow}>
            <TextInput
              style={styles.geminiInput}
              value={command}
              onChangeText={setCommand}
              placeholder='Or type e.g. "Wake me at 6:30 AM"'
              placeholderTextColor="#64748B"
              returnKeyType="send"
              onSubmitEditing={() => runGeminiCommand()}
            />
            <TouchableOpacity
              style={[styles.sendBtn, loading && { opacity: 0.7 }]}
              onPress={() => runGeminiCommand()}
              disabled={loading || isRecording}
            >
              <Text style={styles.sendBtnText}>Send</Text>
            </TouchableOpacity>
          </View>

          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipsRow}
            keyboardShouldPersistTaps="handled"
          >
            {QUICK_PROMPTS.map((chip) => (
              <TouchableOpacity
                key={chip}
                style={styles.chip}
                onPress={() => runGeminiCommand(chip)}
                disabled={loading || isRecording}
              >
                <Text style={styles.chipText}>{chip}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          {!!geminiReply && (
            <View style={[styles.replyBanner, geminiError && styles.replyBannerError]}>
              <Text style={[styles.replyText, geminiError && { color: '#FCA5A5' }]}>
                {geminiReply}
              </Text>
            </View>
          )}
        </View>

        {/* Alarms Section Header */}
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Alarms</Text>
          <TouchableOpacity style={styles.addBtn} onPress={openAddModal}>
            <Text style={styles.addBtnText}>＋ Add Alarm</Text>
          </TouchableOpacity>
        </View>

        {/* Alarms List */}
        <FlatList
          data={alarms}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>No alarms yet</Text>
              <Text style={styles.emptySub}>
                Tap "🎙️ Speak", "＋ Add Alarm", or ask Gemini above.
              </Text>
            </View>
          }
          renderItem={({ item }) => {
            const disp = formatDisplayTime(item.hour, item.minute, use24h);
            const minsLeft = getMinutesUntil(item.hour, item.minute, now);
            return (
              <TouchableOpacity
                activeOpacity={0.85}
                onPress={() => openEditModal(item)}
                style={[styles.alarmCard, !item.enabled && styles.alarmCardOff]}
              >
                <View style={{ flex: 1 }}>
                  <View style={styles.alarmTimeRow}>
                    <Text style={[styles.alarmTime, !item.enabled && styles.textMuted]}>
                      {disp.main}
                    </Text>
                    {!!disp.period && (
                      <Text style={[styles.alarmPeriod, !item.enabled && styles.textMuted]}>
                        {disp.period}
                      </Text>
                    )}
                  </View>
                  <Text style={styles.alarmMeta} numberOfLines={1}>
                    {item.label}
                    {item.enabled ? `  ·  ${formatCountdown(minsLeft)}` : '  ·  Off'}
                  </Text>
                </View>

                <View style={styles.alarmControls}>
                  <Switch
                    value={item.enabled}
                    onValueChange={() => toggleAlarmById(item.id)}
                    trackColor={{ false: '#334155', true: '#6366F1' }}
                    thumbColor="#FFFFFF"
                  />
                  <TouchableOpacity
                    onPress={() => deleteAlarmById(item.id)}
                    hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                    style={styles.trashBtn}
                  >
                    <Text style={styles.trashIcon}>✕</Text>
                  </TouchableOpacity>
                </View>
              </TouchableOpacity>
            );
          }}
        />
      </KeyboardAvoidingView>

      {/* YouTube Liked Music Library Modal */}
      <Modal visible={ytModalVisible} animationType="slide">
        <SafeAreaView style={styles.ytModalContainer}>
          <View style={styles.ytTopBar}>
            <View>
              <Text style={styles.ytTitle}>🎵 YouTube Liked Music</Text>
              <Text style={styles.ytSubtitle}>
                {likedTracks.length > 0
                  ? `${likedTracks.length} liked tracks synced for random alarm play`
                  : 'Sign in to YouTube below to auto-sync your Liked Music'}
              </Text>
            </View>
            <TouchableOpacity style={styles.ytDoneBtn} onPress={() => setYtModalVisible(false)}>
              <Text style={styles.saveText}>Done</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.ytControlsCard}>
            <View style={styles.ytToggleRow}>
              <Text style={styles.ytToggleLabel}>Play random Liked Music on alarm</Text>
              <Switch
                value={useYouTubeSound}
                onValueChange={setUseYouTubeSound}
                trackColor={{ false: '#334155', true: '#EF4444' }}
                thumbColor="#FFFFFF"
              />
            </View>

            <View style={styles.ytTabsRow}>
              <TouchableOpacity
                style={[
                  styles.ytTabBtn,
                  ytPlaylistUrl.includes('list=LM') && styles.ytTabBtnActive,
                ]}
                onPress={() => setYtPlaylistUrl('https://m.youtube.com/playlist?list=LM')}
              >
                <Text style={styles.ytTabText}>Liked Music (LM)</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.ytTabBtn,
                  ytPlaylistUrl.includes('list=LL') && styles.ytTabBtnActive,
                ]}
                onPress={() => setYtPlaylistUrl('https://m.youtube.com/playlist?list=LL')}
              >
                <Text style={styles.ytTabText}>All Liked Videos (LL)</Text>
              </TouchableOpacity>
              {likedTracks.length > 0 && (
                <TouchableOpacity
                  style={styles.ytTabBtn}
                  onPress={() => syncLikedTracks([])}
                >
                  <Text style={[styles.ytTabText, { color: '#FCA5A5' }]}>Clear ({likedTracks.length})</Text>
                </TouchableOpacity>
              )}
            </View>

            <View style={styles.ytManualRow}>
              <TextInput
                style={[styles.geminiInput, { paddingVertical: 7, fontSize: 12 }]}
                value={manualYtInput}
                onChangeText={setManualYtInput}
                placeholder="Optional: paste any YouTube song link"
                placeholderTextColor="#64748B"
                autoCapitalize="none"
              />
              <TouchableOpacity style={styles.ytAddUrlBtn} onPress={addManualYouTubeSong}>
                <Text style={styles.sendBtnText}>+ Song</Text>
              </TouchableOpacity>
            </View>
          </View>

          <View style={styles.ytWebViewWrap}>
            <WebView
              ref={ytSyncWebViewRef}
              source={{ uri: ytPlaylistUrl }}
              injectedJavaScript={EXTRACT_YT_LIKES_JS}
              onMessage={handleYtWebViewMessage}
              sharedCookiesEnabled
              thirdPartyCookiesEnabled
              javaScriptEnabled
              domStorageEnabled
              allowsInlineMediaPlayback
            />
          </View>
        </SafeAreaView>
      </Modal>

      {/* Apple iOS 26+ AlarmKit Engine Modal */}
      <Modal visible={alarmKitModalVisible} animationType="fade" transparent>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}> Apple iOS AlarmKit</Text>
            <Text style={styles.modalHint}>
              {alarmKitActive
                ? 'Native iOS 26+ AlarmKit is ACTIVE! Your alarms ring full-screen on the iPhone Lock Screen, Dynamic Island, and StandBy—breaking through Silent Mode and Focus.'
                : 'Your app now includes a native Swift Apple AlarmKit module (SimpleAlarmKit), currently running in Expo Go fallback mode.'}
            </Text>

            {!alarmKitActive && (
              <View style={styles.stepBox}>
                <Text style={styles.stepLine}>• Why fallback in Expo Go: Apple requires custom AlarmKit entitlements per app, which the generic Expo Go app does not bundle.</Text>
                <Text style={styles.stepLine}>• How to unlock full Lock Screen AlarmKit from Windows: Double-click BUILD_IOS_ALARMKIT.bat in your project folder to compile your standalone iPhone app in Expo Cloud (requires iOS 26+ and an Apple Developer account).</Text>
              </View>
            )}

            <TouchableOpacity
              style={[styles.saveBtn, { width: '100%', alignItems: 'center' }]}
              onPress={() => setAlarmKitModalVisible(false)}
            >
              <Text style={styles.saveText}>Got It</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Polished Stepper Time Picker Modal */}
      <Modal visible={modalVisible} animationType="slide" transparent>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{editingId ? 'Edit Alarm' : 'New Alarm'}</Text>

            <View style={styles.pickerRow}>
              <View style={styles.stepperCol}>
                <TouchableOpacity
                  style={styles.stepBtn}
                  onPress={() => setPickerHour12((h) => (h >= 12 ? 1 : h + 1))}
                >
                  <Text style={styles.stepBtnText}>▲</Text>
                </TouchableOpacity>
                <Text style={styles.pickerDigits}>{pad2(pickerHour12)}</Text>
                <TouchableOpacity
                  style={styles.stepBtn}
                  onPress={() => setPickerHour12((h) => (h <= 1 ? 12 : h - 1))}
                >
                  <Text style={styles.stepBtnText}>▼</Text>
                </TouchableOpacity>
              </View>

              <Text style={styles.pickerColon}>:</Text>

              <View style={styles.stepperCol}>
                <TouchableOpacity
                  style={styles.stepBtn}
                  onPress={() => setPickerMinute((m) => (m + 1) % 60)}
                >
                  <Text style={styles.stepBtnText}>▲</Text>
                </TouchableOpacity>
                <Text style={styles.pickerDigits}>{pad2(pickerMinute)}</Text>
                <TouchableOpacity
                  style={styles.stepBtn}
                  onPress={() => setPickerMinute((m) => (m <= 0 ? 59 : m - 1))}
                >
                  <Text style={styles.stepBtnText}>▼</Text>
                </TouchableOpacity>
              </View>

              <View style={styles.periodCol}>
                {['AM', 'PM'].map((p) => (
                  <TouchableOpacity
                    key={p}
                    style={[styles.periodBtn, pickerPeriod === p && styles.periodBtnActive]}
                    onPress={() => setPickerPeriod(p)}
                  >
                    <Text
                      style={[
                        styles.periodBtnText,
                        pickerPeriod === p && styles.periodBtnTextActive,
                      ]}
                    >
                      {p}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            <View style={styles.quickMinRow}>
              {[0, 15, 30, 45].map((m) => (
                <TouchableOpacity
                  key={m}
                  style={[styles.quickMinPill, pickerMinute === m && styles.quickMinPillActive]}
                  onPress={() => setPickerMinute(m)}
                >
                  <Text style={styles.quickMinText}>:{pad2(m)}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <TextInput
              style={styles.modalInput}
              value={label}
              onChangeText={setLabel}
              placeholder="Alarm label (e.g. Morning, Gym)"
              placeholderTextColor="#64748B"
            />

            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.cancelBtn} onPress={() => setModalVisible(false)}>
                <Text style={styles.cancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.saveBtn} onPress={saveFromModal}>
                <Text style={styles.saveText}>Save Alarm</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Connect Official Gemini iPhone App Modal */}
      <Modal visible={bridgeModalVisible} animationType="fade" transparent>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Control from Gemini App</Text>
            <Text style={styles.modalHint}>
              Use our 1-tap Deep-Link Bridge to send commands from the official Google Gemini iPhone app straight into Simple Alarm:
            </Text>

            <View style={styles.stepBox}>
              <Text style={styles.stepLine}>1. Tap "Share / Copy Prompt" below.</Text>
              <Text style={styles.stepLine}>2. Paste it into the Google Gemini app (or save it as a Gem in Gemini).</Text>
              <Text style={styles.stepLine}>3. Ask Gemini to set an alarm and tap the link it replies with!</Text>
            </View>

            <Text style={styles.bridgeUrlLabel} numberOfLines={1}>
              Bridge: {httpsBridgeUrl || appDeepLink}
            </Text>

            <TouchableOpacity
              style={[styles.saveBtn, { width: '100%', alignItems: 'center', marginBottom: 10 }]}
              onPress={shareGeminiAppSetup}
            >
              <Text style={styles.saveText}>Share / Copy Prompt for Gemini App</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={{ alignItems: 'center', paddingVertical: 6 }}
              onPress={() => setBridgeModalVisible(false)}
            >
              <Text style={styles.cancelText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Gemini API Key Modal */}
      <Modal visible={keyModalVisible} animationType="fade" transparent>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Gemini API Key</Text>
            <Text style={styles.modalHint}>
              Your key is saved privately on your iPhone so you only need to paste it once.
            </Text>
            <TextInput
              style={styles.modalInput}
              value={apiKey}
              onChangeText={setApiKey}
              placeholder="Paste AIza... key from aistudio.google.com"
              placeholderTextColor="#64748B"
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
            />
            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.saveBtn} onPress={() => setKeyModalVisible(false)}>
                <Text style={styles.saveText}>Save Key</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Full-Screen Ringing Alarm Modal (Location + YouTube Liked Music + Chime + Vibration) */}
      <Modal visible={!!ringingAlarm} animationType="fade" transparent>
        <View style={styles.ringBackdrop}>
          <View style={styles.ringCard}>
            <Text style={styles.ringEmoji}>⏰</Text>
            <Text style={styles.ringTime}>
              {ringingAlarm
                ? `${formatDisplayTime(ringingAlarm.hour, ringingAlarm.minute, use24h).main} ${
                    formatDisplayTime(ringingAlarm.hour, ringingAlarm.minute, use24h).period
                  }`.trim()
                : ''}
            </Text>
            <Text style={styles.ringLabel}>{ringingAlarm?.label || 'Alarm'}</Text>

            {/* Live Phone Location Display */}
            <View style={styles.ringLocationBox}>
              <Text style={styles.ringLocationLabel}>📍 CURRENT LOCATION</Text>
              <Text style={styles.ringLocationValue}>{ringLocationText}</Text>
            </View>

            {/* Embedded YouTube Liked Music Autoplayer */}
            {activeRingTrack ? (
              <View style={styles.ringYtSection}>
                <View style={styles.ringYtHeader}>
                  <Text style={styles.ringYtTitle} numberOfLines={1}>
                    🎵 {activeRingTrack.title}
                  </Text>
                  <TouchableOpacity
                    style={styles.shuffleBtn}
                    onPress={() => {
                      const next = pickRandomLikedTrack(activeRingTrack.videoId);
                      if (next) {
                        setYtPlayingConfirmed(false);
                        setActiveRingTrack(next);
                      }
                    }}
                  >
                    <Text style={styles.shuffleBtnText}>🔀 Next</Text>
                  </TouchableOpacity>
                </View>

                <View style={styles.ringPlayerBox}>
                  <WebView
                    key={activeRingTrack.videoId}
                    source={{
                      uri: `https://m.youtube.com/watch?v=${activeRingTrack.videoId}&autoplay=1`,
                    }}
                    injectedJavaScript={AUTOPLAY_YT_PLAYER_JS}
                    onMessage={(e) => {
                      try {
                        const data = JSON.parse(e?.nativeEvent?.data || '{}');
                        if (data.type === 'YT_PLAYING') {
                          setYtPlayingConfirmed(true);
                          pauseBackupChime();
                        }
                      } catch {}
                    }}
                    allowsInlineMediaPlayback
                    mediaPlaybackRequiresUserAction={false}
                    sharedCookiesEnabled
                    thirdPartyCookiesEnabled
                    javaScriptEnabled
                    domStorageEnabled
                  />
                </View>
                <Text style={styles.ringSub}>
                  {ytPlayingConfirmed
                    ? 'Playing from your YouTube Liked Music'
                    : 'Loading your YouTube track (chime backup active)…'}
                </Text>
              </View>
            ) : (
              <Text style={styles.ringSub}>Playing alarm chime & vibrating…</Text>
            )}

            <TouchableOpacity style={styles.stopBtn} onPress={stopRinging}>
              <Text style={styles.stopBtnText}>Stop Alarm</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.snoozeBtn} onPress={snoozeRinging}>
              <Text style={styles.snoozeBtnText}>Snooze 5 min</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#090D16' },
  heroCard: {
    marginHorizontal: 16,
    marginTop: 6,
    paddingVertical: 16,
    paddingHorizontal: 18,
    borderRadius: 24,
    backgroundColor: '#111827',
    borderWidth: 1,
    borderColor: '#1E293B',
    alignItems: 'center',
  },
  heroTopRow: {
    width: '100%',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  nextBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1E293B',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    gap: 6,
    flexShrink: 1,
    marginRight: 6,
  },
  dot: { width: 7, height: 7, borderRadius: 4 },
  nextBadgeText: { color: '#CBD5E1', fontSize: 12, fontWeight: '500' },
  formatPill: {
    backgroundColor: '#1E293B',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  formatPillText: { color: '#94A3B8', fontSize: 11, fontWeight: '700' },
  clockRow: { flexDirection: 'row', alignItems: 'baseline', marginTop: 2 },
  clockMain: {
    fontSize: 58,
    fontWeight: '200',
    color: '#F8FAFC',
    fontVariant: ['tabular-nums'],
    letterSpacing: -1,
  },
  clockSide: { marginLeft: 8, alignItems: 'flex-start' },
  clockPeriod: { fontSize: 17, fontWeight: '600', color: '#818CF8' },
  clockSeconds: {
    fontSize: 15,
    color: '#64748B',
    fontVariant: ['tabular-nums'],
    marginTop: 2,
  },
  dateText: { fontSize: 13, color: '#94A3B8', marginTop: 2 },
  statusPillsRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 12,
    width: '100%',
  },
  metaPill: {
    flex: 1,
    backgroundColor: '#0B0F19',
    borderWidth: 1,
    borderColor: '#1E293B',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 7,
    alignItems: 'center',
  },
  metaPillActive: {
    borderColor: '#7F1D1D',
    backgroundColor: '#1F1218',
  },
  metaPillText: { color: '#CBD5E1', fontSize: 11, fontWeight: '600' },

  geminiCard: {
    marginHorizontal: 16,
    marginTop: 10,
    padding: 14,
    borderRadius: 20,
    backgroundColor: '#111827',
    borderWidth: 1,
    borderColor: '#312E81',
  },
  geminiHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  geminiTitle: { color: '#A5B4FC', fontSize: 13, fontWeight: '700', letterSpacing: 0.3 },
  keyBadge: {
    backgroundColor: '#1E293B',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  keyBadgeText: { color: '#34D399', fontSize: 11, fontWeight: '600' },
  voiceBtn: {
    backgroundColor: '#4F46E5',
    borderRadius: 14,
    paddingVertical: 13,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  voiceBtnRecording: {
    backgroundColor: '#DC2626',
  },
  voiceBtnText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  inputRow: { flexDirection: 'row', gap: 8 },
  geminiInput: {
    flex: 1,
    backgroundColor: '#0B0F19',
    borderWidth: 1,
    borderColor: '#1E293B',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
    color: '#F8FAFC',
    fontSize: 13,
  },
  sendBtn: {
    backgroundColor: '#334155',
    paddingHorizontal: 16,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 12,
  },
  sendBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 13 },
  chipsRow: { gap: 8, paddingTop: 10 },
  chip: {
    backgroundColor: '#1E293B',
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
  },
  chipText: { color: '#CBD5E1', fontSize: 12 },
  replyBanner: {
    marginTop: 10,
    backgroundColor: '#1E1B4B',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  replyBannerError: { backgroundColor: '#450A0A' },
  replyText: { color: '#C7D2FE', fontSize: 12 },

  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 8,
  },
  sectionTitle: { color: '#F8FAFC', fontSize: 18, fontWeight: '700' },
  addBtn: {
    backgroundColor: '#6366F1',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
  },
  addBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 13 },

  listContent: { paddingHorizontal: 16, paddingBottom: 28 },
  emptyCard: {
    backgroundColor: '#111827',
    borderRadius: 18,
    padding: 24,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#1E293B',
  },
  emptyTitle: { color: '#E2E8F0', fontSize: 15, fontWeight: '600' },
  emptySub: { color: '#64748B', fontSize: 12, marginTop: 4, textAlign: 'center' },

  alarmCard: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#111827',
    borderWidth: 1,
    borderColor: '#1E293B',
    borderRadius: 18,
    paddingHorizontal: 18,
    paddingVertical: 14,
    marginBottom: 10,
  },
  alarmCardOff: { opacity: 0.55 },
  alarmTimeRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  alarmTime: {
    fontSize: 32,
    fontWeight: '300',
    color: '#F8FAFC',
    fontVariant: ['tabular-nums'],
  },
  alarmPeriod: { fontSize: 15, fontWeight: '600', color: '#818CF8' },
  textMuted: { color: '#64748B' },
  alarmMeta: { fontSize: 12, color: '#94A3B8', marginTop: 2 },
  alarmControls: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  trashBtn: { padding: 6 },
  trashIcon: { color: '#64748B', fontSize: 15 },

  // YouTube Modal
  ytModalContainer: { flex: 1, backgroundColor: '#090D16' },
  ytTopBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderColor: '#1E293B',
  },
  ytTitle: { color: '#F8FAFC', fontSize: 18, fontWeight: '700' },
  ytSubtitle: { color: '#94A3B8', fontSize: 12, marginTop: 2 },
  ytDoneBtn: {
    backgroundColor: '#6366F1',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 10,
  },
  ytControlsCard: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: '#111827',
    borderBottomWidth: 1,
    borderColor: '#1E293B',
    gap: 8,
  },
  ytToggleRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  ytToggleLabel: { color: '#E2E8F0', fontSize: 13, fontWeight: '600' },
  ytTabsRow: { flexDirection: 'row', gap: 8 },
  ytTabBtn: {
    backgroundColor: '#1E293B',
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
  },
  ytTabBtnActive: { backgroundColor: '#991B1B' },
  ytTabText: { color: '#F8FAFC', fontSize: 11, fontWeight: '600' },
  ytManualRow: { flexDirection: 'row', gap: 8 },
  ytAddUrlBtn: {
    backgroundColor: '#334155',
    paddingHorizontal: 12,
    justifyContent: 'center',
    borderRadius: 10,
  },
  ytWebViewWrap: { flex: 1, backgroundColor: '#000000' },

  // Standard Modals
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.75)',
    padding: 22,
  },
  modalCard: {
    backgroundColor: '#111827',
    borderRadius: 24,
    padding: 22,
    borderWidth: 1,
    borderColor: '#1E293B',
  },
  modalTitle: {
    color: '#F8FAFC',
    fontSize: 19,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 12,
  },
  modalHint: {
    color: '#94A3B8',
    fontSize: 13,
    textAlign: 'center',
    marginBottom: 14,
    lineHeight: 18,
  },
  stepBox: {
    backgroundColor: '#0B0F19',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#1E293B',
    gap: 8,
    marginBottom: 12,
  },
  stepLine: { color: '#CBD5E1', fontSize: 13, lineHeight: 18 },
  bridgeUrlLabel: {
    color: '#818CF8',
    fontSize: 11,
    textAlign: 'center',
    marginBottom: 14,
  },
  pickerRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginVertical: 8,
    gap: 12,
  },
  stepperCol: { alignItems: 'center' },
  stepBtn: {
    backgroundColor: '#1E293B',
    width: 56,
    height: 36,
    borderRadius: 10,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stepBtnText: { color: '#CBD5E1', fontSize: 14 },
  pickerDigits: {
    color: '#F8FAFC',
    fontSize: 40,
    fontWeight: '300',
    marginVertical: 8,
    fontVariant: ['tabular-nums'],
  },
  pickerColon: { color: '#64748B', fontSize: 34, paddingBottom: 4 },
  periodCol: { gap: 8, marginLeft: 6 },
  periodBtn: {
    backgroundColor: '#1E293B',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
  },
  periodBtnActive: { backgroundColor: '#6366F1' },
  periodBtnText: { color: '#94A3B8', fontWeight: '700', fontSize: 13 },
  periodBtnTextActive: { color: '#FFFFFF' },
  quickMinRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
    marginTop: 8,
    marginBottom: 16,
  },
  quickMinPill: {
    backgroundColor: '#1E293B',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
  },
  quickMinPillActive: { backgroundColor: '#312E81' },
  quickMinText: { color: '#CBD5E1', fontSize: 12, fontWeight: '600' },
  modalInput: {
    backgroundColor: '#0B0F19',
    borderWidth: 1,
    borderColor: '#1E293B',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    color: '#F8FAFC',
    fontSize: 14,
    marginBottom: 18,
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 12 },
  cancelBtn: { paddingHorizontal: 14, paddingVertical: 11 },
  cancelText: { color: '#94A3B8', fontSize: 15, fontWeight: '600' },
  saveBtn: {
    backgroundColor: '#6366F1',
    paddingHorizontal: 20,
    paddingVertical: 11,
    borderRadius: 12,
  },
  saveText: { color: '#FFFFFF', fontSize: 15, fontWeight: '700' },

  // Ringing Screen
  ringBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(9,13,22,0.96)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  ringCard: {
    width: '100%',
    backgroundColor: '#111827',
    borderRadius: 28,
    padding: 24,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#6366F1',
  },
  ringEmoji: { fontSize: 42, marginBottom: 6 },
  ringTime: { color: '#F8FAFC', fontSize: 44, fontWeight: '200', marginBottom: 2 },
  ringLabel: { color: '#A5B4FC', fontSize: 17, fontWeight: '600', marginBottom: 14 },
  ringLocationBox: {
    width: '100%',
    backgroundColor: '#0B0F19',
    borderWidth: 1,
    borderColor: '#1E293B',
    borderRadius: 14,
    paddingVertical: 10,
    paddingHorizontal: 14,
    alignItems: 'center',
    marginBottom: 14,
  },
  ringLocationLabel: {
    color: '#34D399',
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    marginBottom: 3,
  },
  ringLocationValue: {
    color: '#F8FAFC',
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
  },
  ringYtSection: { width: '100%', marginBottom: 10 },
  ringYtHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
    gap: 8,
  },
  ringYtTitle: { flex: 1, color: '#FCA5A5', fontSize: 13, fontWeight: '700' },
  shuffleBtn: {
    backgroundColor: '#1E293B',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  shuffleBtnText: { color: '#CBD5E1', fontSize: 11, fontWeight: '700' },
  ringPlayerBox: {
    width: '100%',
    height: 150,
    borderRadius: 14,
    overflow: 'hidden',
    backgroundColor: '#000000',
    borderWidth: 1,
    borderColor: '#1E293B',
    marginBottom: 6,
  },
  ringSub: { color: '#64748B', fontSize: 12, marginBottom: 16, textAlign: 'center' },
  stopBtn: {
    width: '100%',
    backgroundColor: '#EF4444',
    paddingVertical: 15,
    borderRadius: 16,
    alignItems: 'center',
    marginBottom: 10,
  },
  stopBtnText: { color: '#FFFFFF', fontSize: 17, fontWeight: '700' },
  snoozeBtn: {
    width: '100%',
    backgroundColor: '#1E293B',
    paddingVertical: 13,
    borderRadius: 16,
    alignItems: 'center',
  },
  snoozeBtnText: { color: '#CBD5E1', fontSize: 15, fontWeight: '600' },
});
