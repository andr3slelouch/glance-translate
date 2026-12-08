// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 andr3slelouch

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {AUTO, LANGUAGES, languageName} from './languages.js';
import {ENGINES, Translator} from './translator.js';

const APPEARANCE_KEYS = [
    'translation-font-size', 'source-font-size', 'font-family', 'translation-bold',
    'use-custom-colors', 'translation-color', 'source-color',
];

const CHECK = PopupMenu.Ornament.CHECK ?? PopupMenu.Ornament.DOT;

function makeVerticalBox(params) {
    const box = new St.BoxLayout(params);
    // GNOME 48+ uses `orientation`; older releases use `vertical`.
    if ('orientation' in box)
        box.orientation = Clutter.Orientation.VERTICAL;
    else
        box.vertical = true;
    return box;
}

function makeWrappingLabel(styleClass) {
    const label = new St.Label({style_class: styleClass, x_expand: true});
    label.clutter_text.line_wrap = true;
    label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return label;
}

const TEXT_MIMETYPES = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain'];
const MAX_SELECTION_BYTES = 256 * 1024;

const SHORT_ENGINE_NAMES = {google: 'Google', ollama: 'Ollama', libretranslate: 'LibreTranslate'};

/** Menu item that picks a value without closing the whole panel menu. */
const ChoiceItem = GObject.registerClass(
class ChoiceItem extends PopupMenu.PopupBaseMenuItem {
    _init(code, label, onSelect) {
        super._init();
        this.code = code;
        this._onSelect = onSelect;
        this.add_child(new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}));
    }

    activate(_event) {
        this._onSelect(this.code);
    }
});

const TranslateIndicator = GObject.registerClass(
class TranslateIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Translate Selected Text');

        this._extension = extension;
        this._settings = extension.getSettings();
        this._translator = new Translator(this._settings);
        this._cancellable = null;
        this._requestId = 0;
        this._sourceText = '';
        this._translation = '';
        this._copyTimeoutId = 0;

        this.add_child(new St.Icon({
            icon_name: 'accessories-dictionary-symbolic',
            style_class: 'system-status-icon',
        }));

        this._buildMenu();

        this.menu.connect('open-state-changed', (_menu, open) => {
            if (open)
                this._translateSelection();
            else
                this._cancelRequest();
        });

        this._settingsIds = [
            this._settings.connect('changed::source-lang', () => this._onLanguagesChanged()),
            this._settings.connect('changed::target-lang', () => this._onLanguagesChanged()),
            this._settings.connect('changed::engine', () => this._onLanguagesChanged()),
            this._settings.connect('changed::ollama-model', () => this._onLanguagesChanged()),
        ];
        for (const key of APPEARANCE_KEYS)
            this._settingsIds.push(this._settings.connect(`changed::${key}`, () => this._applyAppearance()));
        this._syncLanguageMenus();
        this._applyAppearance();
    }

    // ---------- UI ----------

    _buildMenu() {
        this.menu.box.add_style_class_name('tst-menu');

        // Original + translated text
        // Keep it reactive: non-reactive menu items are painted with the dimmed
        // "insensitive" style. activate/hover false keeps it from acting like a button.
        const textItem = new PopupMenu.PopupBaseMenuItem({activate: false, hover: false, can_focus: false});
        textItem.add_style_class_name('tst-text-item');
        const textBox = makeVerticalBox({x_expand: true, style_class: 'tst-text-box'});

        this._sourceLangLabel = new St.Label({style_class: 'tst-caption'});
        this._sourceLabel = makeWrappingLabel('tst-source');
        this._targetLangLabel = new St.Label({style_class: 'tst-caption'});
        this._translationLabel = makeWrappingLabel('tst-translation');
        this._translationLabel.clutter_text.selectable = true;
        this._translationLabel.reactive = true;

        textBox.add_child(this._sourceLangLabel);
        textBox.add_child(this._sourceLabel);
        textBox.add_child(this._targetLangLabel);
        textBox.add_child(this._translationLabel);

        const scroll = new St.ScrollView({
            style_class: 'tst-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
        });
        scroll.set_child(textBox);
        textItem.add_child(scroll);
        this.menu.addMenuItem(textItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Action buttons
        const actionsItem = new PopupMenu.PopupBaseMenuItem({activate: false, hover: false, can_focus: false});
        const actions = new St.BoxLayout({x_expand: true, style_class: 'tst-actions'});

        this._copyButton = this._makeButton('edit-copy-symbolic', 'Copy', () => this._copyTranslation());
        const swapButton = this._makeButton('object-flip-horizontal-symbolic', 'Swap', () => this._swapLanguages());
        const retryButton = this._makeButton('view-refresh-symbolic', 'Retry', () => this._translateSelection());
        const prefsButton = this._makeButton('preferences-system-symbolic', 'Settings', () => {
            this.menu.close();
            this._extension.openPreferences();
        });

        for (const b of [this._copyButton, swapButton, retryButton, prefsButton])
            actions.add_child(b);
        actionsItem.add_child(actions);
        this.menu.addMenuItem(actionsItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Language pickers
        this._sourceMenu = new PopupMenu.PopupSubMenuMenuItem('');
        this._targetMenu = new PopupMenu.PopupSubMenuMenuItem('');
        this._sourceItems = this._fillLanguageMenu(this._sourceMenu, 'source-lang', true);
        this._targetItems = this._fillLanguageMenu(this._targetMenu, 'target-lang', false);
        this.menu.addMenuItem(this._sourceMenu);
        this.menu.addMenuItem(this._targetMenu);

        // Engine picker
        this._engineMenu = new PopupMenu.PopupSubMenuMenuItem('');
        this._engineItems = ENGINES.map(([id, name]) => {
            const item = new ChoiceItem(id, name, selected => {
                this._settings.set_string('engine', selected);
                this._engineMenu.setSubmenuShown(false);
            });
            this._engineMenu.menu.addMenuItem(item);
            return item;
        });
        this.menu.addMenuItem(this._engineMenu);
    }

    _engineCaption() {
        const engine = this._settings.get_string('engine');
        if (engine === 'ollama')
            return `Ollama · ${this._settings.get_string('ollama-model')}`;
        return SHORT_ENGINE_NAMES[engine] ?? engine;
    }

    _applyAppearance() {
        const s = this._settings;
        const family = s.get_string('font-family').replace(/["';{}]/g, '');
        const familyCss = family ? `font-family: "${family}";` : '';
        const custom = s.get_boolean('use-custom-colors');

        const style = (size, colorKey, extra = '') =>
            `font-size: ${size}pt; ${familyCss} ${custom ? `color: ${s.get_string(colorKey)};` : ''} ${extra}`;

        this._translationLabel.set_style(style(
            s.get_int('translation-font-size'), 'translation-color',
            `font-weight: ${s.get_boolean('translation-bold') ? 'bold' : 'normal'};`));
        this._sourceLabel.set_style(style(s.get_int('source-font-size'), 'source-color'));
        // Error text keeps its red color regardless of custom colors.
        if (this._translationLabel.has_style_class_name('tst-error'))
            this._translationLabel.set_style(`font-size: ${s.get_int('translation-font-size')}pt; ${familyCss}`);
    }

    _makeButton(iconName, text, callback) {
        const box = new St.BoxLayout({style_class: 'tst-button-box'});
        const icon = new St.Icon({icon_name: iconName, style_class: 'popup-menu-icon'});
        const label = new St.Label({text, y_align: Clutter.ActorAlign.CENTER});
        box.add_child(icon);
        box.add_child(label);

        const button = new St.Button({
            style_class: 'button tst-button',
            child: box,
            can_focus: true,
            x_expand: true,
        });
        button._label = label;
        button._defaultText = text;
        button.connect('clicked', callback);
        return button;
    }

    _fillLanguageMenu(subMenuItem, key, includeAuto) {
        const items = [];
        const codes = includeAuto ? [AUTO, ...LANGUAGES.map(l => l[0])] : LANGUAGES.map(l => l[0]);
        for (const code of codes) {
            const item = new ChoiceItem(code, languageName(code), selected => {
                this._settings.set_string(key, selected);
                subMenuItem.setSubmenuShown(false);
            });
            subMenuItem.menu.addMenuItem(item);
            items.push(item);
        }
        return items;
    }

    _syncLanguageMenus() {
        const source = this._settings.get_string('source-lang');
        const target = this._settings.get_string('target-lang');

        this._sourceMenu.label.text = `From: ${languageName(source)}`;
        this._targetMenu.label.text = `To: ${languageName(target)}`;

        for (const item of this._sourceItems)
            item.setOrnament(item.code === source ? CHECK : PopupMenu.Ornament.NONE);
        for (const item of this._targetItems)
            item.setOrnament(item.code === target ? CHECK : PopupMenu.Ornament.NONE);

        const engine = this._settings.get_string('engine');
        this._engineMenu.label.text = `Engine: ${this._engineCaption()}`;
        for (const item of this._engineItems)
            item.setOrnament(item.code === engine ? CHECK : PopupMenu.Ornament.NONE);
    }

    _setState({sourceCaption = '', source = '', targetCaption = '', translation = '', error = false}) {
        this._sourceLangLabel.text = sourceCaption;
        this._sourceLabel.text = source;
        this._sourceLangLabel.visible = !!sourceCaption;
        this._sourceLabel.visible = !!source;
        this._targetLangLabel.text = targetCaption;
        this._targetLangLabel.visible = !!targetCaption;
        this._translationLabel.text = translation;

        if (error)
            this._translationLabel.add_style_class_name('tst-error');
        else
            this._translationLabel.remove_style_class_name('tst-error');
        this._applyAppearance();
    }

    // ---------- Logic ----------

    async _readSelection() {
        const primary = await this._readSelectionType(Meta.SelectionType.SELECTION_PRIMARY);
        if (primary || !this._settings?.get_boolean('fallback-to-clipboard'))
            return primary;
        return this._readSelectionType(Meta.SelectionType.SELECTION_CLIPBOARD);
    }

    /**
     * Reads text from a selection using Meta.Selection's GIO-style async API.
     * (St.Clipboard.get_text uses a custom callback type that can crash the
     * shell if the selection owner misbehaves, so we avoid it.)
     */
    _readSelectionType(type) {
        const selection = global.display.get_selection();
        const mimetypes = selection.get_mimetypes(type);
        const mimetype = TEXT_MIMETYPES.find(m => mimetypes.includes(m));
        if (!mimetype)
            return Promise.resolve('');

        this._clipboardCancellable ??= new Gio.Cancellable();
        const stream = Gio.MemoryOutputStream.new_resizable();

        return new Promise(resolve => {
            selection.transfer_async(type, mimetype, MAX_SELECTION_BYTES, stream,
                this._clipboardCancellable, (sel, result) => {
                    try {
                        sel.transfer_finish(result);
                        stream.close(null);
                        const bytes = stream.steal_as_bytes();
                        resolve(new TextDecoder().decode(bytes.get_data() ?? new Uint8Array()).trim());
                    } catch (e) {
                        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            console.warn(`[translate-selected-text] Could not read selection: ${e.message}`);
                        resolve('');
                    }
                });
        });
    }

    async _translateSelection() {
        const text = await this._readSelection();
        if (!this._translator)
            return;

        if (!text) {
            this._sourceText = '';
            this._translation = '';
            this._copyButton.reactive = false;
            this._setState({translation: 'Select some text first, then click this indicator.'});
            return;
        }

        this._sourceText = text;
        await this._translate();
    }

    async _translate() {
        if (!this._sourceText)
            return;

        this._cancelRequest();
        const requestId = ++this._requestId;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        const source = this._settings.get_string('source-lang');
        const target = this._settings.get_string('target-lang');
        const targetCaption = `${languageName(target)}  ·  ${this._engineCaption()}`;
        const started = GLib.get_monotonic_time();

        this._translation = '';
        this._copyButton.reactive = false;
        this._setState({
            sourceCaption: languageName(source),
            source: this._sourceText,
            targetCaption,
            translation: 'Translating…',
        });

        // Streaming engines (Ollama) show the translation as it is generated.
        const onPartial = partial => {
            if (requestId === this._requestId && this._translator)
                this._translationLabel.text = partial;
        };

        try {
            const {translation, detected} = await this._translator.translate(
                this._sourceText, source, target, cancellable, onPartial);
            if (requestId !== this._requestId || !this._translator)
                return;

            this._translation = translation;
            this._copyButton.reactive = true;
            const sourceCaption = source === AUTO && detected && detected !== AUTO
                ? `${languageName(detected)} (detected)`
                : languageName(source);
            const ms = Math.round((GLib.get_monotonic_time() - started) / 1000);
            this._setState({
                sourceCaption,
                source: this._sourceText,
                targetCaption: `${targetCaption}  ·  ${ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`}`,
                translation,
            });
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) || requestId !== this._requestId)
                return;
            this._setState({
                sourceCaption: languageName(source),
                source: this._sourceText,
                targetCaption: `Error  ·  ${this._engineCaption()}`,
                translation: e.message,
                error: true,
            });
        } finally {
            if (this._cancellable === cancellable)
                this._cancellable = null;
        }
    }

    _cancelRequest() {
        this._cancellable?.cancel();
        this._cancellable = null;
    }

    _onLanguagesChanged() {
        this._syncLanguageMenus();
        if (this.menu.isOpen)
            this._translate();
    }

    _swapLanguages() {
        let source = this._settings.get_string('source-lang');
        const target = this._settings.get_string('target-lang');

        if (source === AUTO) {
            // Can't translate *into* auto; use the detected language if we have one.
            const detected = this._sourceLangLabel.text.replace(/ \(detected\)$/, '');
            source = LANGUAGES.find(([, name]) => name === detected)?.[0] ?? 'en';
        }

        // Translate the current translation back.
        if (this._translation)
            this._sourceText = this._translation;

        // Block one of the handlers so only a single re-translation happens.
        GObject.signal_handler_block(this._settings, this._settingsIds[0]);
        this._settings.set_string('source-lang', target);
        GObject.signal_handler_unblock(this._settings, this._settingsIds[0]);
        this._settings.set_string('target-lang', source);
    }

    _copyTranslation() {
        if (!this._translation)
            return;

        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, this._translation);
        this._copyButton._label.text = 'Copied!';

        if (this._copyTimeoutId)
            GLib.source_remove(this._copyTimeoutId);
        this._copyTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
            this._copyButton._label.text = this._copyButton._defaultText;
            this._copyTimeoutId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this._cancelRequest();
        this._clipboardCancellable?.cancel();
        this._clipboardCancellable = null;
        if (this._copyTimeoutId) {
            GLib.source_remove(this._copyTimeoutId);
            this._copyTimeoutId = 0;
        }
        for (const id of this._settingsIds)
            this._settings.disconnect(id);
        this._settingsIds = [];
        this._translator.destroy();
        this._translator = null;
        this._settings = null;
        super.destroy();
    }
});

export default class TranslateSelectedTextExtension extends Extension {
    enable() {
        this._indicator = new TranslateIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
