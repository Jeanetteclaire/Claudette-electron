// preload.js
// Claudette Electron — preload script.
// Runs in an isolated context (contextIsolation: true).
// Exposes window.electronSpeechBridge to the page via contextBridge.
// The page's own JS (injected via executeJavaScript) uses this to route
// Web Speech API calls through the native macOS speech bridge.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronSpeechBridge', {

  // Tell main process to start the Swift speech binary.
  start: () => {
    ipcRenderer.send('speech:start');
  },

  // Tell main process to kill the Swift speech binary.
  stop: () => {
    ipcRenderer.send('speech:stop');
  },

  // Register a callback for transcript results from the Swift binary.
  // Called with { transcript: string, isFinal: boolean }.
  onResult: (callback) => {
    ipcRenderer.removeAllListeners('speech:result');
    ipcRenderer.on('speech:result', (_event, data) => callback(data));
  },

  // Register a callback for errors from the Swift binary.
  // Called with { error: string }.
  onError: (callback) => {
    ipcRenderer.removeAllListeners('speech:error');
    ipcRenderer.on('speech:error', (_event, data) => callback(data));
  },

  // Remove all speech listeners — called on voice mode off.
  removeListeners: () => {
    ipcRenderer.removeAllListeners('speech:result');
    ipcRenderer.removeAllListeners('speech:error');
  },

  // Pause speech recognition during audio playback — prevents Claudette's voice
  // being picked up by the microphone and transcribed as user input.
  pause: () => {
    ipcRenderer.send('speech:pause');
  },

  // Resume speech recognition after audio playback ends.
  resume: () => {
    ipcRenderer.send('speech:resume');
  },

});
