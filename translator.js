// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 andr3slelouch

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {AUTO, languageName} from './languages.js';

export const ENGINES = [
    ['google', 'Google Translate (online)'],
    ['ollama', 'Ollama (local AI model)'],
    ['libretranslate', 'LibreTranslate (local server)'],
];

export function engineName(id) {
    return ENGINES.find(([key]) => key === id)?.[1] ?? id;
}

const GOOGLE_ENDPOINT = 'https://translate.googleapis.com/translate_a/single';

// Codes that differ from the Google-style codes used in languages.js.
const STANDARD_CODES = {'iw': 'he', 'jw': 'jv', 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant'};
const LIBRE_CODES = {'iw': 'he', 'jw': 'jv', 'zh-CN': 'zh', 'zh-TW': 'zt'};

function invert(map) {
    return Object.fromEntries(Object.entries(map).map(([k, v]) => [v, k]));
}
const FROM_LIBRE = invert(LIBRE_CODES);

/** A user-facing error with a friendly message. */
export class TranslationError extends Error {}

/**
 * Translates text using the engine selected in the extension settings.
 */
export class Translator {
    constructor(settings) {
        this._settings = settings;
        this._session = new Soup.Session({
            timeout: 120,
            user_agent: 'Mozilla/5.0 (X11; Linux x86_64) GNOME-Shell-Translate-Extension',
        });
        this._decoder = new TextDecoder();
        this._encoder = new TextEncoder();
    }

    /**
     * @param {string} text
     * @param {string} source language code or 'auto'
     * @param {string} target language code
     * @param {Gio.Cancellable} [cancellable]
     * @param {(partial: string) => void} [onPartial] called with the text so far (streaming engines)
     * @returns {Promise<{translation: string, detected: string}>}
     */
    async translate(text, source, target, cancellable = null, onPartial = null) {
        const engine = this._settings.get_string('engine');
        try {
            switch (engine) {
            case 'ollama':
                return await this._ollama(text, source, target, cancellable, onPartial);
            case 'libretranslate':
                return await this._libre(text, source, target, cancellable);
            default:
                return await this._google(text, source, target, cancellable);
            }
        } catch (e) {
            throw this._friendlyError(e, engine);
        }
    }

    // ---------- Engines ----------

    async _google(text, source, target, cancellable) {
        const query = `client=gtx&dt=t&ie=UTF-8&oe=UTF-8&sl=${encodeURIComponent(source)}&tl=${encodeURIComponent(target)}`;
        const message = Soup.Message.new('POST', `${GOOGLE_ENDPOINT}?${query}`);
        this._setBody(message, 'application/x-www-form-urlencoded;charset=UTF-8',
            `q=${GLib.uri_escape_string(text, null, false)}`);

        const data = await this._sendJson(message, cancellable);
        const translation = (data?.[0] ?? []).map(segment => segment?.[0] ?? '').join('');
        if (!translation)
            throw new TranslationError('Empty response from Google Translate.');
        return {translation, detected: data?.[2] ?? source};
    }

    async _libre(text, source, target, cancellable) {
        const base = this._baseUrl('libretranslate-url');
        const body = {
            q: text,
            source: source === AUTO ? 'auto' : LIBRE_CODES[source] ?? source,
            target: LIBRE_CODES[target] ?? target,
            format: 'text',
        };
        const apiKey = this._settings.get_string('libretranslate-api-key');
        if (apiKey)
            body.api_key = apiKey;

        const message = Soup.Message.new('POST', `${base}/translate`);
        this._setBody(message, 'application/json', JSON.stringify(body));

        const data = await this._sendJson(message, cancellable);
        if (!data?.translatedText)
            throw new TranslationError(data?.error ?? 'Empty response from LibreTranslate.');

        const detectedCode = data.detectedLanguage?.language;
        const detected = detectedCode ? FROM_LIBRE[detectedCode] ?? detectedCode : source;
        return {translation: data.translatedText, detected};
    }

    async _ollama(text, source, target, cancellable, onPartial) {
        const base = this._baseUrl('ollama-url');
        const model = this._settings.get_string('ollama-model').trim();
        if (!model)
            throw new TranslationError('No Ollama model set. Choose one in Settings.');

        const body = {
            model,
            stream: true,
            keep_alive: `${this._settings.get_int('ollama-keep-alive')}m`,
            options: {temperature: 0},
            messages: [{role: 'user', content: buildPrompt(text, source, target)}],
        };

        const message = Soup.Message.new('POST', `${base}/api/chat`);
        this._setBody(message, 'application/json', JSON.stringify(body));

        const stream = await this._sendStream(message, cancellable);
        const lines = new Gio.DataInputStream({base_stream: stream, close_base_stream: true});
        let raw = '';
        let translation = '';

        try {
            if (message.get_status() !== Soup.Status.OK) {
                const errorText = await readAll(lines, cancellable);
                let detail = errorText;
                try {
                    detail = JSON.parse(errorText).error ?? errorText;
                } catch {}
                if (message.get_status() === 404 && /not found/i.test(detail)) {
                    throw new TranslationError(
                        `Ollama model "${model}" is not installed. Run: ollama pull ${model}`);
                }
                throw new TranslationError(`Ollama error (HTTP ${message.get_status()}): ${detail}`);
            }

            for (;;) {
                // eslint-disable-next-line no-await-in-loop
                const line = await readLine(lines, cancellable);
                if (line === null)
                    break;
                if (!line.trim())
                    continue;

                const chunk = JSON.parse(line);
                if (chunk.error)
                    throw new TranslationError(`Ollama: ${chunk.error}`);

                raw += chunk.message?.content ?? '';
                translation = cleanModelOutput(raw);
                if (translation)
                    onPartial?.(translation);
                if (chunk.done)
                    break;
            }
        } finally {
            lines.close_async(GLib.PRIORITY_DEFAULT, null, null);
        }

        if (!translation)
            throw new TranslationError('The model returned an empty translation.');
        return {translation, detected: source};
    }

    /** Lists the models installed in Ollama (used by the preferences window). */
    async listOllamaModels(cancellable = null) {
        const message = Soup.Message.new('GET', `${this._baseUrl('ollama-url')}/api/tags`);
        try {
            const data = await this._sendJson(message, cancellable);
            return (data?.models ?? []).map(m => m.name).sort();
        } catch (e) {
            throw this._friendlyError(e, 'ollama');
        }
    }

    // ---------- HTTP helpers ----------

    _baseUrl(key) {
        const url = this._settings.get_string(key).trim().replace(/\/+$/, '');
        let valid = false;
        try {
            valid = GLib.Uri.is_valid(url, GLib.UriFlags.NONE) && /^https?:\/\//.test(url);
        } catch {}
        if (!valid)
            throw new TranslationError(`Invalid server URL: "${url}". Fix it in Settings.`);
        return url;
    }

    _setBody(message, contentType, text) {
        message.set_request_body_from_bytes(contentType, new GLib.Bytes(this._encoder.encode(text)));
    }

    _sendStream(message, cancellable) {
        return new Promise((resolve, reject) => {
            this._session.send_async(message, GLib.PRIORITY_DEFAULT, cancellable, (session, result) => {
                try {
                    resolve(session.send_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
        });
    }

    async _sendJson(message, cancellable) {
        const bytes = await new Promise((resolve, reject) => {
            this._session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable,
                (session, result) => {
                    try {
                        resolve(session.send_and_read_finish(result));
                    } catch (e) {
                        reject(e);
                    }
                });
        });

        const text = this._decoder.decode(bytes.get_data() ?? new Uint8Array());
        let data = null;
        try {
            data = JSON.parse(text);
        } catch {}

        const status = message.get_status();
        if (status !== Soup.Status.OK) {
            const detail = data?.error ?? '';
            throw new TranslationError(`Server returned HTTP ${status}${detail ? `: ${detail}` : ''}`);
        }
        if (data === null)
            throw new TranslationError('The server returned an invalid response.');
        return data;
    }

    _friendlyError(e, engine) {
        if (e instanceof TranslationError || e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
            return e;

        const where = {
            ollama: `Ollama at ${this._settings.get_string('ollama-url')}`,
            libretranslate: `LibreTranslate at ${this._settings.get_string('libretranslate-url')}`,
        }[engine];

        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CONNECTION_REFUSED)) {
            const hint = engine === 'ollama'
                ? ' Start it with: systemctl start ollama (or run "ollama serve").'
                : ' Make sure the server is running.';
            return new TranslationError(`Can't connect to ${where ?? 'the server'}.${hint}`);
        }

        if (e.matches?.(Gio.ResolverError, Gio.ResolverError.NOT_FOUND) ||
            e.matches?.(Gio.ResolverError, Gio.ResolverError.TEMPORARY_FAILURE) ||
            e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NETWORK_UNREACHABLE)) {
            return new TranslationError(where
                ? `Can't reach ${where}. Check the URL in Settings.`
                : 'No internet connection: could not reach Google Translate. ' +
                  'Check your network, or switch to a local engine in Settings.');
        }

        if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT))
            return new TranslationError(`${where ?? 'The server'} took too long to answer.`);

        return new TranslationError(e.message);
    }

    destroy() {
        this._session.abort();
        this._session = null;
        this._settings = null;
    }
}

/** Prompt format recommended for TranslateGemma; works well for general models too. */
function buildPrompt(text, source, target) {
    const tName = languageName(target);
    const tCode = STANDARD_CODES[target] ?? target;

    if (source === AUTO) {
        return `You are a professional translator into ${tName} (${tCode}). ` +
            `Your goal is to accurately convey the meaning and nuances of the original text while adhering to ${tName} grammar, vocabulary, and cultural sensitivities.\n` +
            `Produce only the ${tName} translation, without any additional explanations or commentary. ` +
            `Please translate the following text into ${tName}:\n\n\n${text}`;
    }

    const sName = languageName(source);
    const sCode = STANDARD_CODES[source] ?? source;
    return `You are a professional ${sName} (${sCode}) to ${tName} (${tCode}) translator. ` +
        `Your goal is to accurately convey the meaning and nuances of the original ${sName} text while adhering to ${tName} grammar, vocabulary, and cultural sensitivities.\n` +
        `Produce only the ${tName} translation, without any additional explanations or commentary. ` +
        `Please translate the following ${sName} text into ${tName}:\n\n\n${text}`;
}

/** Strips reasoning blocks some models emit (e.g. <think>…</think>). */
function cleanModelOutput(raw) {
    return raw.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();
}

function readLine(stream, cancellable) {
    return new Promise((resolve, reject) => {
        stream.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, result) => {
            try {
                const [line] = s.read_line_finish_utf8(result);
                resolve(line);
            } catch (e) {
                reject(e);
            }
        });
    });
}

async function readAll(stream, cancellable) {
    const parts = [];
    for (;;) {
        // eslint-disable-next-line no-await-in-loop
        const line = await readLine(stream, cancellable);
        if (line === null)
            break;
        parts.push(line);
    }
    return parts.join('\n');
}

