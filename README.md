# Voxa: free voice dictation for Windows

**Hold a key. Speak. Let go.** Clean text lands wherever your cursor is.
Use it for essays, code, and talking to your AI. You speak about 3x faster than you type.

## [⬇ Download for Windows](../../releases/latest)

Click the link, then download **Voxa-Windows.zip** under *Assets*.

## Features

Hold to talk · Hands-free (double-tap to lock) · Auto clean-up · Backtrack ("2, actually 3") · Smart lists · Voice commands ("new line", "press enter") · Command Mode ("Hey Voxa, make this formal") · Styles · Dictionary · Snippets · Any language · Mic picker · Usage bar · **Meeting Recorder & Notetaker**

## Meeting Notetaker

Record any call on Windows (Teams, Zoom, Google Meet, Discord, Slack, Webex, or browser meetings) at $0 cost using your own Groq API key:

- **Dual-channel Windows WASAPI capture:** simultaneously records your microphone and system audio loopback (including both Multimedia and Communications defaults) with zero external installs.
- **Unlimited duration live transcription:** adaptive VAD chunking with echo/bleed suppression and Groq `whisper-large-v3-turbo` (`verbose_json`) streams timestamped lines into the **Meetings** tab without triggering dictation paste.
- **Speaker identification:** deterministic **Me** vs **Remote** separation, local voiceprint clustering across remote callers, automatic AI name inference from introductions/participant lists, and one-click inline speaker rename & merge.
- **Wispr Flow–style UX:** optional auto-detection when a call starts (prompt / auto / manual), floating meeting indicator hidden from screen shares (`WDA_EXCLUDEFROMCAPTURE`), side-by-side live notepad, structured post-meeting AI summary (`openai/gpt-oss-120b`), and **Ask this meeting** Q&A with clickable timestamp jumps.
- **Local storage & export:** meetings save locally under `~/.voxa/meetings/` (separate from `voxa-data.json`), with full-text search, one-click Copy Summary / Transcript / Markdown, and `.md` export.

## Setup (2 minutes)

1. **Unzip** the download and open `Voxa.exe`.
   If Windows shows a blue warning, click **More info**, then **Run anyway**. It shows because the app isn't code-signed.
2. **Paste a free Groq key** into Settings. Get one at [console.groq.com/keys](https://console.groq.com/keys).
3. **Pick your talk key.** Click the Talk key box and press the key you want. That key stops typing while it's bound, so choose one you never use.
4. **Hold the key, speak, release.** Your text pastes at the blinking cursor in any app.

Closing the window keeps Voxa running in the system tray. Right-click the tray icon to quit.

## Privacy

Voxa runs on your PC. Audio is sent to Groq only to be transcribed, using your own key.

## Build it yourself

```
npm install
npm start          # run
npm run dist       # build (run on Windows)
```
