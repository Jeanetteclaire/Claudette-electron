// claudette_speech.swift
// Native macOS speech recognition bridge for Claudette Electron app.
// Compile once: swiftc claudette_speech.swift -o claudette_speech
// Spawned by main.js when voice mode is toggled on.
// Writes JSON lines to stdout: {"transcript":"...","isFinal":true|false}
// Killed by main.js when voice mode is toggled off.

import Foundation
import Speech
import AVFoundation

// ── Permissions ───────────────────────────────────────────────────────────────
// Request speech recognition authorisation synchronously before proceeding.

let authSemaphore = DispatchSemaphore(value: 0)
var authStatus: SFSpeechRecognizerAuthorizationStatus = .notDetermined

SFSpeechRecognizer.requestAuthorization { status in
    authStatus = status
    authSemaphore.signal()
}
authSemaphore.wait()

guard authStatus == .authorized else {
    fputs("{\"error\":\"speech_not_authorized\"}\n", stderr)
    exit(1)
}

// ── Recogniser ────────────────────────────────────────────────────────────────
// en-GB locale matches the existing Web Speech API configuration in the HTML.

guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-GB")),
      recognizer.isAvailable else {
    fputs("{\"error\":\"recognizer_unavailable\"}\n", stderr)
    exit(1)
}

// ── Audio engine ──────────────────────────────────────────────────────────────
// Tap installed once. currentRequest is swapped on each task restart.
// Apple limits SFSpeechRecognitionTask sessions to ~1 minute.
// startTask() is called recursively on task completion to keep recognition running.

let audioEngine = AVAudioEngine()
var currentRequest: SFSpeechAudioBufferRecognitionRequest?

func sanitise(_ text: String) -> String {
    // Escape characters that would break JSON string output.
    return text
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "\"", with: "\\\"")
        .replacingOccurrences(of: "\n", with: " ")
        .replacingOccurrences(of: "\r", with: " ")
}

func startTask() {
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    currentRequest = request

    recognizer.recognitionTask(with: request) { result, error in
        if let result = result {
            let transcript = sanitise(result.bestTranscription.formattedString)
            let isFinal    = result.isFinal
            print("{\"transcript\":\"\(transcript)\",\"isFinal\":\(isFinal)}")
            fflush(stdout)
        }

        // Task ended — either isFinal reached or session limit hit.
        // Restart after a brief pause so recognition continues uninterrupted.
        if result?.isFinal == true || error != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                startTask()
            }
        }
    }
}

// Install the audio tap once. Feeds audio into whichever request is current.
let inputNode     = audioEngine.inputNode
let recordFormat  = inputNode.outputFormat(forBus: 0)

inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordFormat) { buffer, _ in
    currentRequest?.append(buffer)
}

audioEngine.prepare()
do {
    try audioEngine.start()
} catch {
    fputs("{\"error\":\"audio_engine_failed\"}\n", stderr)
    exit(1)
}

startTask()
RunLoop.main.run() // keep the process alive
