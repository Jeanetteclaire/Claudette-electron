// Claudette — Electron main process
// Phase 2: native macOS STT bridge via IPC + Swift binary.
// server.py, memory_writer.py, retrieval.py: not touched.
// HTML not touched — Web Speech API replaced via preload + executeJavaScript shim.
// Version: 2026-04-24-TC8-011

const { app, BrowserWindow, Menu, session, ipcMain } = require('electron');
const http     = require('http');
const path     = require('path');
const { exec, spawn } = require('child_process');

// Autoplay policy: Fish Audio playback (speakText) calls audio.play() outside a
// user gesture context. Electron's default policy blocks this silently.
// This switch relaxes autoplay for this app only.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

const INTERFACE_URL = 'http://localhost:5001';
const STATUS_URL    = 'http://localhost:5001/status';

let mainWindow    = null;
let speechProcess = null;  // the spawned claudette_speech binary
let speechSender  = null;  // renderer webContents to send results to

// ── Server check ─────────────────────────────────────────────────────────────

function checkServer() {
  return new Promise((resolve) => {
    http.get(STATUS_URL, (res) => {
      resolve(res.statusCode === 200);
    }).on('error', () => resolve(false));
  });
}

function startServerViaLaunchAgent() {
  exec('launchctl start com.claudette.server', (err) => {
    if (err) console.log('[Claudette] launchctl start:', err.message);
    else      console.log('[Claudette] Launch Agent started.');
  });
}

async function waitForServer(attempts = 15, intervalMs = 1000) {
  for (let i = 0; i < attempts; i++) {
    if (await checkServer()) return true;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

// ── Native STT bridge ─────────────────────────────────────────────────────────
// Spawns claudette_speech binary (compiled from claudette_speech.swift).
// Binary writes JSON lines to stdout: {"transcript":"...","isFinal":true|false}
// Results forwarded to renderer via IPC → preload → page shim → onresult handler.

ipcMain.on('speech:start', (event) => {
  if (speechProcess) return; // already running

  speechSender = event.sender;
  const binaryPath = path.join(__dirname, 'claudette_speech');

  speechProcess = spawn(binaryPath);
  console.log('[Claudette] Native speech bridge started.');

  let buffer = '';

  speechProcess.stdout.on('data', (data) => {
    buffer += data.toString();
    // Split on newlines — binary may batch multiple lines in one chunk.
    const lines = buffer.split('\n');
    buffer = lines.pop(); // keep any incomplete trailing line
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const result = JSON.parse(line);
        if (speechSender && !speechSender.isDestroyed()) {
          speechSender.send('speech:result', result);
        }
      } catch (e) {
        console.log('[Claudette] Speech parse error:', line);
      }
    }
  });

  speechProcess.stderr.on('data', (data) => {
    const msg = data.toString().trim();
    try {
      const err = JSON.parse(msg);
      if (speechSender && !speechSender.isDestroyed()) {
        speechSender.send('speech:error', err);
      }
    } catch (e) {
      console.log('[Claudette] Speech bridge stderr:', msg);
    }
  });

  speechProcess.on('exit', (code) => {
    console.log('[Claudette] Speech bridge exited with code:', code);
    speechProcess = null;
  });
});

ipcMain.on('speech:stop', () => {
  if (speechProcess) {
    speechProcess.kill('SIGTERM');
    speechProcess = null;
    console.log('[Claudette] Native speech bridge stopped.');
  }
  speechSender = null;
});

// Pause/resume speech recognition during Fish Audio playback.
// SIGSTOP freezes the Swift process instantly — no kill/respawn, no delay.
// SIGCONT unfreezes it. Prevents Claudette's voice being transcribed as input.
ipcMain.on('speech:pause', () => {
  if (speechProcess) {
    speechProcess.kill('SIGSTOP');
  }
});

ipcMain.on('speech:resume', () => {
  if (speechProcess) {
    speechProcess.kill('SIGCONT');
  }
});

// ── Web Speech API shim ───────────────────────────────────────────────────────
// Injected into the page context via executeJavaScript after did-finish-load.
// Replaces window.webkitSpeechRecognition with a class that routes through
// window.electronSpeechBridge (exposed by preload.js via contextBridge).
// Produces event objects compatible with the existing onresult handler in the HTML.
// In Safari: window.electronSpeechBridge is undefined, shim is skipped,
// native Web Speech API runs as normal.

const SPEECH_SHIM = `
(function() {
  if (!window.electronSpeechBridge) return;

  class NativeSpeechRecognition {
    constructor() {
      this.continuous      = true;
      this.interimResults  = true;
      this.lang            = 'en-GB';
      this.onresult        = null;
      this.onend           = null;
      this.onerror         = null;
    }

    start() {
      var startTime = Date.now(); // ignore window — discard stale backlog from Swift binary

      window.electronSpeechBridge.onResult((data) => {
        if (!this.onresult) return;
        if (Date.now() - startTime < 800) return; // discard results arriving in first 800ms

        // Build an event object compatible with the HTML's onresult handler.
        // Fields accessed: event.resultIndex, event.results[i][0].transcript,
        //                  event.results[i].isFinal
        const resultItem = {
          // Strip trailing punctuation — SFSpeechRecognizer adds periods/commas automatically.
          // Without this, "send." fails the endsWith("send") check in the HTML.
          0: { transcript: data.transcript.replace(/[.!?,;]+$/, "").trim() },
          // Send trigger: force isFinal true when transcript ends with "send".
          // SFSpeechRecognizer's own isFinal fires only after a long pause —
          // too slow for a deliberate send command.
          // OPTION C (future): replace with silence detection — trust isFinal from Apple
          // but only after a 1.5s quiet period, removing the trigger word entirely.
          isFinal: data.isFinal || data.transcript.replace(/[.!?,;]+$/, "").trim().toLowerCase().endsWith('send'),
          length: 1,
        };
        const resultsList = [resultItem];

        this.onresult({ resultIndex: 0, results: resultsList });
      });

      window.electronSpeechBridge.onError((data) => {
        if (this.onerror) this.onerror({ error: data.error });
      });

      window.electronSpeechBridge.start();
    }

    stop() {
      window.electronSpeechBridge.stop();
      window.electronSpeechBridge.removeListeners();
      if (this.onend) this.onend();
    }
  }

  window.SpeechRecognition       = NativeSpeechRecognition;
  window.webkitSpeechRecognition = NativeSpeechRecognition;
})();
`;

// ── Audio playback wrapper ───────────────────────────────────────────────────
// Injected into the page context alongside SPEECH_SHIM.
// Patches HTMLAudioElement.prototype.play to pause speech recognition during
// Fish Audio playback and resume it when audio ends.
// Hooks at the audio element level — no changes to speakText() in the HTML.

const SPEAK_WRAPPER = `
(function() {
  if (!window.electronSpeechBridge) return;

  const _origPlay = HTMLAudioElement.prototype.play;

  HTMLAudioElement.prototype.play = function() {
    window.electronSpeechBridge.pause();

    const resume = () => {
      window.electronSpeechBridge.resume();
    };

    this.addEventListener('ended',  resume, { once: true });
    this.addEventListener('error',  resume, { once: true });
    this.addEventListener('pause',  resume, { once: true });

    return _origPlay.apply(this, arguments);
  };
})();
`;

// ── Window ───────────────────────────────────────────────────────────────────

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 800,
    height: 920,
    minWidth: 440,
    minHeight: 640,
    title: 'Claudette',
    backgroundColor: '#2a2a2a',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      nodeIntegration:  false,   // never true — security baseline
      contextIsolation: true,
      spellcheck:       true,
      preload:          path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadURL(INTERFACE_URL);

  mainWindow.webContents.on('did-finish-load', () => {
    // Drag region: CLAUDETTE name at the top is the drag handle.
    mainWindow.webContents.insertCSS('.name { -webkit-app-region: drag; }');

    // Inject Web Speech API shim into the page context.
    // Replaces webkitSpeechRecognition with the native bridge class.
    // No-op in Safari (electronSpeechBridge not present there).
    mainWindow.webContents.executeJavaScript(SPEECH_SHIM).catch((e) => {
      console.log('[Claudette] Shim injection error:', e.message);
    });

    // Inject audio playback wrapper — pauses STT during Fish Audio playback.
    mainWindow.webContents.executeJavaScript(SPEAK_WRAPPER).catch((e) => {
      console.log('[Claudette] Speak wrapper injection error:', e.message);
    });
  });

  // Spellcheck context menu — shows correction suggestions on right-click.
  mainWindow.webContents.on('context-menu', (event, params) => {
    if (params.misspelledWord) {
      const menu = Menu.buildFromTemplate([
        ...params.dictionarySuggestions.map(suggestion => ({
          label: suggestion,
          click: () => mainWindow.webContents.replaceMisspelling(suggestion),
        })),
        { type: 'separator' },
        {
          label: 'Add to dictionary',
          click: () => mainWindow.webContents.session
                         .addWordToSpellCheckerDictionary(params.misspelledWord),
        },
      ]);
      menu.popup();
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

// ── Permissions ──────────────────────────────────────────────────────────────

function grantMediaPermissions() {
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      if (permission === 'media') {
        callback(true);   // camera + microphone
      } else {
        callback(false);  // everything else: default deny
      }
    }
  );
}

// ── Menu ─────────────────────────────────────────────────────────────────────

function buildMenu() {
  const template = [
    {
      label: 'Claudette',
      submenu: [
        { label: 'About Claudette', role: 'about' },
        { type: 'separator' },
        { label: 'Hide Claudette',  role: 'hide'       },
        { label: 'Hide Others',     role: 'hideOthers' },
        { label: 'Show All',        role: 'unhide'     },
        { type: 'separator' },
        { label: 'Quit Claudette',  role: 'quit', accelerator: 'Cmd+Q' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo'      },
        { role: 'redo'      },
        { type: 'separator' },
        { role: 'cut'       },
        { role: 'copy'      },
        { role: 'paste'     },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom'     },
        { type: 'separator' },
        { role: 'front'    },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── App lifecycle ─────────────────────────────────────────────────────────────

app.whenReady().then(async () => {
  app.setName('Claudette');
  buildMenu();
  grantMediaPermissions();

  const running = await checkServer();

  if (running) {
    console.log('[Claudette] Server already running on localhost:5001.');
  } else {
    console.log('[Claudette] Server not found — starting via Launch Agent...');
    startServerViaLaunchAgent();
    const started = await waitForServer();
    if (!started) {
      console.log('[Claudette] Server did not respond after 15s. Loading interface regardless.');
    }
  }

  createWindow();
});

app.on('window-all-closed', () => {
  // Kill speech process if running before exit.
  if (speechProcess) {
    speechProcess.kill('SIGTERM');
    speechProcess = null;
  }
  app.quit();
});

app.on('activate', () => {
  if (mainWindow === null) createWindow();
});
