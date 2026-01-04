# Sticker Dream

![](./dream.png)

A voice-activated sticker printer. Press and hold the button, describe what you want, and it generates a black and white coloring page sticker that prints to a thermal printer.

## How it works

1. Hold the button and speak (max 15 seconds)
2. Whisper transcribes your voice
3. Google Imagen generates a coloring page based on your description
4. Image displays in browser and prints to USB thermal printer

## Setup

1. Install dependencies:

```bash
pnpm install
```

2. Create `.env` file:

```
GEMINI_API_KEY=your_api_key_here
```

3. Connect a thermal printer:
   - **macOS/Linux**: USB thermal printer via CUPS
   - **WSL (Windows Subsystem for Linux)**: Bluetooth or USB via Windows printer system
     - For Bluetooth: Pair your Phomemo 241BT in Windows Settings, ensure it's named "PM-241-BT"
     - Automatically routes print jobs from WSL to Windows printer

## Running

Start the backend server:

```bash
pnpm server
```

Start the frontend (in another terminal):

```bash
pnpm dev
```

Open `http://localhost:5173`.

To use your phone, you'll need a secure origin (HTTPS) for microphone access. Use ngrok:

```bash
ngrok http 7767
```

Then open the ngrok URL on your phone.

## Printers

TLDR: [The Phomemo 241BT](https://amzn.to/4hOmqki) works great over Bluetooth or USB.

While any printer will work, I'm using a 4x6 thermal printer with 4x6 shipping labels. These printers are fast, cheap and don't require ink.

### Bluetooth Support

**WSL Users**: Bluetooth printing is fully supported! The app automatically detects WSL and routes print jobs through Windows.
- Pair your Phomemo 241BT via Windows Bluetooth settings
- Install the printer driver and ensure it's named "PM-241-BT"
- The app will automatically find and use it

**macOS/Linux**: Bluetooth printers can work via CUPS with appropriate Bluetooth backend configuration.

**Alternative printers**: Niimbot / "Cat printer" bluetooth printers may work but use plastic labels (not ideal for coloring).

## Tips

The image prints right away, which is magical. Sometimes you can goof up. In this case, simply say "CANCEL", "ABORT" or "START OVER" as part of your recording.

## Ideas

It would be great if this was more portable. That app has 2 pieces: Client and Server. The TTS happens on the client. The Gemini API calls and printing happens on the server.

The server does not do anything computationally expensive - just API calls -, so it could theoretically be run on Raspberry PI or an ESP32, which may require re-writing in C++. The server also sends the data to the printer - so there would need to be drivers or use a lower level protocol use ESC/POS.

It could not be run 100% on an iphone browser as WebSerial / Web USB isn't supported on Safari. Perhaps it could as a react native app?
