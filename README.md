# Translate Selected Text

A GNOME Shell extension that translates whatever text you have selected, straight from the top panel.

![Select text, click the panel icon, and read the translation](docs/screenshot.png)

1. Select text in any app.
2. Click the dictionary icon in the top panel.
3. Read the translation, copy it with one click, or change the languages right there.

Use Google Translate, or keep everything on your own computer with a local engine
([Ollama](https://ollama.com) or [LibreTranslate](https://libretranslate.com)).

## Features

- **Instant translation of the selection:** no copying needed. If nothing is selected, it can translate the clipboard instead (optional).
- **Copy, Swap, Retry** buttons, plus **From / To / Engine** pickers inside the menu. Changing one re-translates immediately.
- **Automatic source-language detection.**
- **Three engines:**
  | Engine | Runs | Notes |
  |---|---|---|
  | Google Translate | Online | Default. No API key needed. |
  | Ollama | Locally | AI models such as `translategemma:4b`. The translation appears word by word as it is generated. |
  | LibreTranslate | Locally (or your own server) | Self-hosted, open source. Optional API key. |
- **Shows how long each translation took**, so you can compare engines.
- **Adjustable text:** font, sizes, bold, and custom colors.
- About 110 languages.

## Requirements

GNOME Shell 46, 47, 48, 49, 50 or 51.

## Installation

### From source

```bash
git clone https://github.com/andr3slelouch/TranslateSelectedTextExtension.git
cd TranslateSelectedTextExtension
make install
```

Then log out and back in (GNOME Shell on Wayland only loads new extension code at login) and run:

```bash
gnome-extensions enable translate-selected-text@andr3slelouch.github.com
```

### From a release zip

Download `translate-selected-text@andr3slelouch.github.com.shell-extension.zip` from the
[Releases](https://github.com/andr3slelouch/TranslateSelectedTextExtension/releases) page, then:

```bash
gnome-extensions install --force translate-selected-text@andr3slelouch.github.com.shell-extension.zip
```

Log out and back in, then enable it as shown above.

## Local translation

### Ollama

```bash
# Install Ollama (see https://ollama.com/download), then:
sudo systemctl enable --now ollama
ollama pull translategemma:4b      # translation-only model, about 3.3 GB
```

In the extension's settings choose **Ollama** as the engine and press **Test**.
You can pick any installed model. TranslateGemma is recommended because it is trained only for translation.

**Speed tips**

- Run the model on your GPU. Check with `ollama ps`: the `PROCESSOR` column should say `GPU`.
  On a CPU, expect a few seconds per sentence.
- Older NVIDIA cards (GTX 10-series and earlier) may not be supported by some distributions' CUDA builds of Ollama.
  Use Ollama's Vulkan backend instead. On Arch: `sudo pacman -S ollama-vulkan`.
- The **Keep model loaded** setting (default 30 minutes) keeps the model in memory between translations.
  Only the first translation after loading is slow.

### LibreTranslate

```bash
docker run -d -p 5000:5000 libretranslate/libretranslate
```

Choose **LibreTranslate** as the engine. The default URL is `http://localhost:5000`.

## Privacy

- **Google Translate:** the selected text is sent to `translate.googleapis.com`.
- **Ollama / LibreTranslate on localhost:** the text never leaves your computer.

The extension collects nothing else and sends no data anywhere except to the engine you choose.

## Troubleshooting

- **See the extension's errors:** `journalctl -f -o cat /usr/bin/gnome-shell`
- **"Can't connect to Ollama":** start it with `sudo systemctl start ollama`.
- **"Model is not installed":** run the `ollama pull …` command shown in the message.
- **Nothing happens when clicking:** make sure text is actually selected (highlighted), or turn on
  *Use clipboard when nothing is selected* in the settings.

## Development

```bash
make check      # validate schema, metadata and JavaScript syntax
make pack       # build build/<uuid>.shell-extension.zip
make install    # install for the current user
make uninstall
```

To test without logging out, run a nested GNOME Shell session (GNOME 49+):

```bash
dbus-run-session gnome-shell --devkit --wayland
```

Project layout:

| File | Purpose |
|---|---|
| `extension.js` | Panel indicator and menu |
| `translator.js` | Translation engines (Google, Ollama, LibreTranslate) |
| `prefs.js` | Preferences window |
| `languages.js` | Language list |
| `schemas/` | Settings |
| `stylesheet.css` | Menu styles |

Pushing a tag like `v1.0.0` makes GitHub Actions build the zip and attach it to a release.

## License

[GPL-2.0-or-later](LICENSE)
