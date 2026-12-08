// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 andr3slelouch

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {AUTO, LANGUAGES, languageName} from './languages.js';
import {ENGINES, Translator} from './translator.js';

function languageRow(settings, key, title, includeAuto) {
    const codes = includeAuto ? [AUTO, ...LANGUAGES.map(l => l[0])] : LANGUAGES.map(l => l[0]);
    const model = Gtk.StringList.new(codes.map(languageName));
    const row = new Adw.ComboRow({title, model, enable_search: true});

    const sync = () => {
        const index = codes.indexOf(settings.get_string(key));
        row.selected = index >= 0 ? index : 0;
    };
    sync();

    row.connect('notify::selected', () => {
        const code = codes[row.selected];
        if (code && code !== settings.get_string(key))
            settings.set_string(key, code);
    });
    const id = settings.connect(`changed::${key}`, sync);
    row.connect('destroy', () => settings.disconnect(id));
    return row;
}

const APPEARANCE_KEYS = [
    'translation-font-size', 'source-font-size', 'font-family', 'translation-bold',
    'use-custom-colors', 'translation-color', 'source-color',
];

function spinRow(settings, key, title) {
    const row = Adw.SpinRow.new_with_range(8, 36, 1);
    row.title = title;
    row.subtitle = 'Points';
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function fontRow(settings) {
    const row = new Adw.ActionRow({title: 'Font', subtitle: 'Leave on the system font, or pick any installed family'});
    const button = new Gtk.FontDialogButton({
        dialog: new Gtk.FontDialog({title: 'Choose font'}),
        level: Gtk.FontLevel.FAMILY,
        use_font: true,
        valign: Gtk.Align.CENTER,
    });
    const reset = new Gtk.Button({
        icon_name: 'edit-undo-symbolic',
        tooltip_text: 'Use system font',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });

    let syncing = false;
    const sync = () => {
        syncing = true;
        const family = settings.get_string('font-family');
        button.font_desc = Pango.FontDescription.from_string(family || 'Sans');
        reset.sensitive = !!family;
        syncing = false;
    };
    sync();

    button.connect('notify::font-desc', () => {
        if (!syncing && button.font_desc)
            settings.set_string('font-family', button.font_desc.get_family() ?? '');
    });
    reset.connect('clicked', () => settings.reset('font-family'));
    const id = settings.connect('changed::font-family', sync);
    row.connect('destroy', () => settings.disconnect(id));

    row.add_suffix(button);
    row.add_suffix(reset);
    return row;
}

function colorRow(settings, key, title) {
    const row = new Adw.ActionRow({title});
    const button = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({title, with_alpha: false}),
        valign: Gtk.Align.CENTER,
    });

    let syncing = false;
    const sync = () => {
        syncing = true;
        const rgba = new Gdk.RGBA();
        if (rgba.parse(settings.get_string(key)))
            button.rgba = rgba;
        syncing = false;
    };
    sync();

    button.connect('notify::rgba', () => {
        if (!syncing)
            settings.set_string(key, button.rgba.to_string());
    });
    const id = settings.connect(`changed::${key}`, sync);
    row.connect('destroy', () => settings.disconnect(id));

    row.add_suffix(button);
    row.activatable_widget = button;
    settings.bind('use-custom-colors', row, 'sensitive', Gio.SettingsBindFlags.GET);
    return row;
}

function entryRow(settings, key, title) {
    const row = new Adw.EntryRow({title, show_apply_button: true});
    row.text = settings.get_string(key);
    row.connect('apply', () => settings.set_string(key, row.text.trim()));
    return row;
}

function ollamaModelRow(settings, translator) {
    const model = new Gtk.StringList();
    const row = new Adw.ComboRow({title: 'Model', model, enable_search: true});
    const refresh = new Gtk.Button({
        icon_name: 'view-refresh-symbolic',
        tooltip_text: 'Reload installed models',
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
    row.add_suffix(refresh);

    let names = [];
    let loading = false;

    const select = () => {
        const index = names.indexOf(settings.get_string('ollama-model'));
        if (index >= 0)
            row.selected = index;
    };

    const load = async () => {
        loading = true;
        const current = settings.get_string('ollama-model');
        try {
            names = await translator.listOllamaModels();
            row.subtitle = names.length
                ? `${names.length} installed model(s)`
                : 'No models installed yet. Run: ollama pull translategemma:4b';
        } catch (e) {
            names = [];
            row.subtitle = e.message;
        }
        // Always keep the configured model in the list, even if not installed.
        if (current && !names.includes(current)) {
            names.unshift(current);
            if (!row.subtitle.startsWith('Can'))
                row.subtitle = `"${current}" is not installed. Run: ollama pull ${current}`;
        }
        model.splice(0, model.get_n_items(), names);
        select();
        loading = false;
    };

    row.connect('notify::selected', () => {
        const name = names[row.selected];
        if (!loading && name && name !== settings.get_string('ollama-model'))
            settings.set_string('ollama-model', name);
    });
    refresh.connect('clicked', () => load());
    const ids = [
        settings.connect('changed::ollama-url', () => load()),
        settings.connect('changed::ollama-model', select),
    ];
    row.connect('destroy', () => ids.forEach(id => settings.disconnect(id)));

    load();
    return row;
}

function testRow(settings, translator) {
    const row = new Adw.ActionRow({
        title: 'Test engine',
        subtitle: 'Translate a sample sentence with the current settings',
    });
    const button = new Gtk.Button({label: 'Test', valign: Gtk.Align.CENTER});
    row.add_suffix(button);

    button.connect('clicked', async () => {
        button.sensitive = false;
        row.subtitle = 'Translating… (a local model may take a few seconds to load the first time)';
        const target = settings.get_string('target-lang');
        const started = GLib.get_monotonic_time();
        try {
            const {translation} = await translator.translate(
                'Hello! This is a quick translation test.', 'en', target === 'en' ? 'es' : target);
            const ms = Math.round((GLib.get_monotonic_time() - started) / 1000);
            row.subtitle = `✓ ${ms} ms — ${translation}`;
        } catch (e) {
            row.subtitle = `✗ ${e.message}`;
        }
        button.sensitive = true;
    });
    return row;
}

function engineGroup(settings, translator) {
    const group = new Adw.PreferencesGroup({
        title: 'Translation Engine',
        description: 'Google needs internet. Ollama and LibreTranslate run on your own computer, ' +
            'so your text never leaves it.',
    });

    const ids = ENGINES.map(([id]) => id);
    const engineRow = new Adw.ComboRow({
        title: 'Engine',
        model: Gtk.StringList.new(ENGINES.map(([, name]) => name)),
    });
    engineRow.selected = Math.max(0, ids.indexOf(settings.get_string('engine')));
    engineRow.connect('notify::selected', () => {
        const id = ids[engineRow.selected];
        if (id && id !== settings.get_string('engine'))
            settings.set_string('engine', id);
    });
    group.add(engineRow);

    // Ollama
    const ollamaUrl = entryRow(settings, 'ollama-url', 'Ollama server URL');
    const ollamaModel = ollamaModelRow(settings, translator);
    const keepAlive = Adw.SpinRow.new_with_range(0, 1440, 5);
    keepAlive.title = 'Keep model loaded';
    keepAlive.subtitle = 'Minutes the model stays in memory after a translation, so the next one is instant';
    settings.bind('ollama-keep-alive', keepAlive, 'value', Gio.SettingsBindFlags.DEFAULT);
    const ollamaHint = new Adw.ActionRow({
        title: 'Recommended model: translategemma:4b',
        subtitle: 'A translation-only model, about 3.3 GB. Install it with: ollama pull translategemma:4b',
        css_classes: ['dim-label'],
    });
    const ollamaRows = [ollamaUrl, ollamaModel, keepAlive, ollamaHint];

    // LibreTranslate
    const libreUrl = entryRow(settings, 'libretranslate-url', 'LibreTranslate server URL');
    const libreKey = new Adw.PasswordEntryRow({title: 'API key (optional)', show_apply_button: true});
    libreKey.text = settings.get_string('libretranslate-api-key');
    libreKey.connect('apply', () => settings.set_string('libretranslate-api-key', libreKey.text.trim()));
    const libreHint = new Adw.ActionRow({
        title: 'Run a local server',
        subtitle: 'docker run -d -p 5000:5000 libretranslate/libretranslate',
        subtitle_selectable: true,
        css_classes: ['dim-label'],
    });
    const libreRows = [libreUrl, libreKey, libreHint];

    [...ollamaRows, ...libreRows].forEach(r => group.add(r));
    group.add(testRow(settings, translator));

    const syncVisibility = () => {
        const engine = settings.get_string('engine');
        ollamaRows.forEach(r => (r.visible = engine === 'ollama'));
        libreRows.forEach(r => (r.visible = engine === 'libretranslate'));
        engineRow.selected = Math.max(0, ids.indexOf(engine));
    };
    syncVisibility();
    const id = settings.connect('changed::engine', syncVisibility);
    group.connect('destroy', () => settings.disconnect(id));

    return group;
}

export default class TranslateSelectedTextPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(560, 720);

        const page = new Adw.PreferencesPage({
            title: 'General',
            icon_name: 'accessories-dictionary-symbolic',
        });

        const translator = new Translator(settings);
        window.connect('close-request', () => {
            translator.destroy();
            return false;
        });
        page.add(engineGroup(settings, translator));

        const langGroup = new Adw.PreferencesGroup({
            title: 'Languages',
            description: 'Languages used when you click the panel indicator.',
        });
        langGroup.add(languageRow(settings, 'source-lang', 'Source language', true));
        langGroup.add(languageRow(settings, 'target-lang', 'Target language', false));
        page.add(langGroup);

        const appearanceGroup = new Adw.PreferencesGroup({
            title: 'Appearance',
            description: 'How the original text and the translation look in the panel menu.',
        });
        const resetButton = new Gtk.Button({
            label: 'Reset',
            valign: Gtk.Align.CENTER,
            css_classes: ['flat'],
            tooltip_text: 'Restore default appearance',
        });
        resetButton.connect('clicked', () => APPEARANCE_KEYS.forEach(k => settings.reset(k)));
        appearanceGroup.set_header_suffix(resetButton);

        appearanceGroup.add(spinRow(settings, 'translation-font-size', 'Translation size'));
        appearanceGroup.add(spinRow(settings, 'source-font-size', 'Original text size'));
        appearanceGroup.add(fontRow(settings));

        const boldRow = new Adw.SwitchRow({title: 'Bold translation'});
        settings.bind('translation-bold', boldRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(boldRow);

        const customColors = new Adw.SwitchRow({
            title: 'Custom colors',
            subtitle: 'Off uses the theme\'s normal text color',
        });
        settings.bind('use-custom-colors', customColors, 'active', Gio.SettingsBindFlags.DEFAULT);
        appearanceGroup.add(customColors);
        appearanceGroup.add(colorRow(settings, 'translation-color', 'Translation color'));
        appearanceGroup.add(colorRow(settings, 'source-color', 'Original text color'));
        const appearancePage = new Adw.PreferencesPage({
            title: 'Appearance',
            icon_name: 'preferences-desktop-font-symbolic',
        });
        appearancePage.add(appearanceGroup);

        const behaviorGroup = new Adw.PreferencesGroup({title: 'Behavior'});
        const fallback = new Adw.SwitchRow({
            title: 'Use clipboard when nothing is selected',
            subtitle: 'Translate copied text (Ctrl+C) if there is no current selection.',
        });
        settings.bind('fallback-to-clipboard', fallback, 'active', Gio.SettingsBindFlags.DEFAULT);
        behaviorGroup.add(fallback);
        page.add(behaviorGroup);

        const aboutGroup = new Adw.PreferencesGroup({
            title: 'Privacy',
            description: 'With the Google engine, selected text is sent to translate.googleapis.com. ' +
                'With Ollama or LibreTranslate on localhost, it stays on this computer.',
        });
        page.add(aboutGroup);

        window.add(page);
        window.add(appearancePage);
    }
}
