import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as AnimationUtils from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { Extension, gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';

import { Registry, ClipboardEntry } from './registry.js';
import { DialogManager } from './confirmDialog.js';
import { PrefsFields } from './constants.js';
import { Keyboard } from './keyboard.js';
import { boxLayoutOrientation } from './compat.js';

const CLIPBOARD_TYPE = St.ClipboardType.CLIPBOARD;

const INDICATOR_ICON = 'edit-paste-symbolic';

let DELAYED_SELECTION_TIMEOUT = 750;
let MAX_REGISTRY_LENGTH       = 15;
let MAX_ENTRY_LENGTH          = 50;
let CACHE_ONLY_FAVORITE       = false;
let MOVE_ITEM_FIRST           = false;
let ENABLE_KEYBINDING         = true;
let PRIVATEMODE               = false;
let NOTIFY_ON_COPY            = true;
let NOTIFY_ON_CYCLE           = true;
let NOTIFY_ON_CLEAR           = true;
let CONFIRM_ON_CLEAR          = true;
let CONFIRM_ON_PINNED_DELETE  = false;
let MAX_TOPBAR_LENGTH         = 15;
let TOPBAR_DISPLAY_MODE       = 1; //0 - only icon, 1 - only clipboard content, 2 - both, 3 - neither
let CLEAR_ON_BOOT             = false;
let PASTE_ON_SELECT           = false;
let DISABLE_DOWN_ARROW        = false;
let BLINK_ICON_ON_COPY        = false;
let STRIP_TEXT                = false;
let KEEP_SELECTED_ON_CLEAR    = false;
let PASTE_BUTTON              = true;
let PINNED_ON_BOTTOM          = false;
let CACHE_IMAGES              = true;
let EXCLUDED_APPS             = [];
let CLEAR_HISTORY_ON_INTERVAL = false;
let CLEAR_HISTORY_INTERVAL    = 60;
let NEXT_HISTORY_CLEAR        = -1;
let CASE_SENSITIVE_SEARCH     = false;
let REGEX_SEARCH              = false;
let OPEN_AT_CURSOR            = false;
let SHOW_SEARCH_BAR           = true;
let SHOW_PRIVATE_MODE         = true;
let SHOW_SETTINGS_BUTTON      = true;
let SHOW_CLEAR_HISTORY_BUTTON = true;
let SHOW_DELETE_BUTTON        = true;
let SHOW_TAG_BUTTON           = true;
let SHOW_PIN_BUTTON           = true;
let SHOW_EDIT_BUTTON          = true;
let SHOW_PREVIEW_BUTTON       = true;

// Seconds since the epoch
const now = () => Math.ceil(Date.now() / 1000);

// Folders are paths such as "Work/Clients"
const parentOf = path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
const leafOf = path => path.slice(path.lastIndexOf('/') + 1);
const isWithin = (path, folder) => path === folder || !!path?.startsWith(`${folder}/`);
const compareNames = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

export default class ClipboardIndicatorExtension extends Extension {
    enable () {
        this.clipboardIndicator = new ClipboardIndicator({
            clipboard: St.Clipboard.get_default(),
            settings: this.getSettings(),
            openSettings: this.openPreferences,
            uuid: this.uuid,
            path: this.path
        });

        Main.panel.addToStatusArea('clipboardIndicatorFolders', this.clipboardIndicator, 1);
    }

    disable () {
        this.clipboardIndicator.destroy();
        this.clipboardIndicator = null;
        EXCLUDED_APPS = [];
    }
}

const ClipboardIndicator = GObject.registerClass({
    GTypeName: 'ClipboardIndicatorFolders'
}, class ClipboardIndicator extends PanelMenu.Button {
    #refreshInProgress = false;
    #imagePreviewOverlay = null;
    #moveFirstOnClose = [];
    #moveFirstClosedId = 0;
    #historyLoaded = false;
    #folderHeaders = new Map(); // folder path -> its header row in the pinned section
    #openFolders = new Set();   // paths of the folders shown expanded

    destroy () {
        this._destroyed = true;
        this._disconnectSettings();
        this._unbindShortcuts();
        this._disconnectSelectionListener();
        this._clearDelayedSelectionTimeout();
        this.#clearTimeouts();
        this.#closeImagePreview();
        this._destroyNotifSource();
        this.dialogManager.destroy();
        this.keyboard.destroy();
        this._cursorActor.destroy();
        this._cursorActor = null;

        super.destroy();
    }

    _init (extension) {
        super._init(0.0, "ClipboardIndicator");

        this._cursorActor = new Clutter.Actor({ opacity: 0, width: 1, height: 1 });
        Main.uiGroup.add_child(this._cursorActor);

        this.menu.connect('open-state-changed', (menu, isOpen) => {
            if (!isOpen)
                this.menu.sourceActor = this;
        });

        this.extension = extension;
        this._destroyed = false;
        this.registry = new Registry(extension);
        this.keyboard = new Keyboard();
        this._settingsChangedId = null;
        this._selectionOwnerChangedId = null;
        this._tagIcon = Gio.icon_new_for_string(`${extension.path}/icons/tag-symbolic.svg`);

        this._shortcutsBindingIds = [];
        this.clipItemsRadioGroup = [];

        const hbox = new St.BoxLayout({
            style_class: 'panel-status-menu-box clipboard-indicator-hbox'
        });
        this.hbox = hbox;

        this.icon = new St.Icon({
            icon_name: INDICATOR_ICON,
            style_class: 'system-status-icon clipboard-indicator-icon'
        });

        this._buttonText = new St.Label({
            text: _('...'),
            y_align: Clutter.ActorAlign.CENTER
        });

        this._buttonImgPreview = new St.Bin({
            style_class: 'clipboard-indicator-topbar-preview'
        });

        hbox.add_child(this.icon);
        hbox.add_child(this._buttonText);
        hbox.add_child(this._buttonImgPreview);
        this._downArrow = PopupMenu.arrowIcon(St.Side.BOTTOM);
        hbox.add_child(this._downArrow);
        this.add_child(hbox);
        this._loadSettings();
        this._updateTopbarLayout();

        if (CLEAR_ON_BOOT) this.registry.clearCacheFolder();

        this.dialogManager = new DialogManager();
        this._buildMenu().then(() => {
            if (this._destroyed) {
                return;
            }
            this._updateTopbarLayout();
            this._setupListener();
            this._setupHistoryIntervalClearing();
            this.#historyLoaded = true;
            // Folders of the history become folders that stay when emptied
            this.#saveFolders(this.#folderPaths());
            // An import that was requested while the extension was off
            this.#importHistory();
        }).catch(e => console.error('Clipboard Indicator: _buildMenu failed', e));
    }

    #updateIndicatorContent (entry) {
        if (this.preventIndicatorUpdate || (TOPBAR_DISPLAY_MODE !== 1 && TOPBAR_DISPLAY_MODE !== 2)) {
            return;
        }

        this._buttonImgPreview.destroy_all_children();
        if (!entry || PRIVATEMODE) {
            this._buttonText.set_text('...');
        }
        else if (entry.isText()) {
            this._buttonText.set_text(this._truncate(entry.getStringValue(), MAX_TOPBAR_LENGTH));
        }
        else if (entry.isImage()) {
            this._buttonText.set_text('');
            this.registry.getEntryAsImage(entry).then(img => {
                img.add_style_class_name('clipboard-indicator-img-preview');
                img.y_align = Clutter.ActorAlign.CENTER;

                // icon only renders properly in setTimeout for some arcane reason
                this._imagePreviewTimeout = setTimeout(() => {
                    this._buttonImgPreview.set_child(img);
                }, 0);
            });
        }
    }

    _blinkIcon () {
        if (!BLINK_ICON_ON_COPY || !this.icon) {
            return;
        }

        // Set inverted colors
        this.set_style('background-color: rgba(255, 255, 255, 0.9);');
        this.icon.set_style('color: rgba(0, 0, 0, 0.9);');

        // Revert back to normal after delay
        this._blinkAnimationTimeout = setTimeout(() => {
            this._blinkAnimationTimeout = null;
            this.set_style(null);
            this.icon.set_style(null);
        }, 200);
    }

    async _buildMenu () {
        const clipHistory = await this.registry.read();
        if (this._destroyed) {
            return;
        }

        // The search entry. Its text filters the clips shown
        this._entryItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false
        });
        this.searchEntry = new St.Entry({
            name: 'searchEntry',
            style_class: 'search-entry',
            can_focus: true,
            hint_text: _('Type here to search...'),
            track_hover: true,
            x_expand: true,
            y_expand: true,
            primary_icon: new St.Icon({ icon_name: 'edit-find-symbolic' })
        });
        this.searchEntry.get_clutter_text().connect('text-changed', () => this._onSearchTextChanged());
        this._entryItem.add_child(this.searchEntry);

        // Give the keyboard focus to something useful once the menu is open
        this.menu.connect('open-state-changed', (self, open) => {
            if (!open) return;
            clearTimeout(this._setFocusOnOpenTimeout);
            this._setFocusOnOpenTimeout = setTimeout(() => {
                // A dialog may have closed the menu since
                if (!this.menu.isOpen) return;

                if (this._focusItemOnOpen) {
                    const item = this._focusItemOnOpen;
                    this._focusItemOnOpen = null;
                    global.stage.set_key_focus(item);
                } else if (SHOW_SEARCH_BAR && this.clipItemsRadioGroup.length > 0) {
                    this.searchEntry.set_text('');
                    global.stage.set_key_focus(this.searchEntry);
                } else if (this.clipItemsRadioGroup.length > 0) {
                    const currentItem = this._getCurrentlySelectedItem();
                    if (currentItem) global.stage.set_key_focus(currentItem);
                } else if (SHOW_PRIVATE_MODE) {
                    global.stage.set_key_focus(this.privateModeMenuItem);
                }
            }, 50);
        });

        // The pinned clips and the history, each in its own scroll view
        const scrollSection = (section, styleClass) => {
            const scrollView = new St.ScrollView({ style_class: styleClass, overlay_scrollbars: true });
            scrollView.add_child(section.actor);
            const menuSection = new PopupMenu.PopupMenuSection();
            menuSection.actor.add_child(scrollView);
            return [scrollView, menuSection];
        };
        this.favoritesSection = new PopupMenu.PopupMenuSection();
        [this.favoritesScrollView, this.scrollViewFavoritesMenuSection] =
            scrollSection(this.favoritesSection, 'ci-history-menu-section');
        this.favoritesSeparator = new PopupMenu.PopupSeparatorMenuItem();

        this.historySection = new PopupMenu.PopupMenuSection();
        [this.historyScrollView, this.scrollViewMenuSection] =
            scrollSection(this.historySection, 'ci-main-menu-section ci-history-menu-section');
        this.historySeparator = new PopupMenu.PopupSeparatorMenuItem();

        if (PINNED_ON_BOTTOM) {
            this.menu.addMenuItem(this.scrollViewMenuSection);
            this.menu.addMenuItem(this.scrollViewFavoritesMenuSection);
        }
        else {
            this.menu.addMenuItem(this.scrollViewFavoritesMenuSection);
            this.menu.addMenuItem(this.scrollViewMenuSection);
        }

        const addIcon = (item, iconName) => item.insert_child_at_index(new St.Icon({
            icon_name: iconName,
            style_class: 'clipboard-menu-icon',
            y_align: Clutter.ActorAlign.CENTER
        }), 0);

        // Private mode switch
        this.privateModeMenuItem = new PopupMenu.PopupSwitchMenuItem(
            _("Private mode"), PRIVATEMODE, { reactive: true });
        this.privateModeMenuItem.connect('toggled', () => this._onPrivateModeSwitch());
        addIcon(this.privateModeMenuItem, 'security-medium-symbolic');
        this.menu.addMenuItem(this.privateModeMenuItem);

        // 'Clear history', with the time left until the next automatic clear
        this.clearMenuItem = new PopupMenu.PopupMenuItem(_('Clear history'));
        addIcon(this.clearMenuItem, 'user-trash-symbolic');
        this.clearMenuItem.connect('activate', () => this._removeAll());

        const timerBox = new St.BoxLayout({
            x_align: Clutter.ActorAlign.END,
            x_expand: true
        });
        this.timerLabel = new St.Label({
            text: '',
            style: 'font-family: monospace;',
            x_align: Clutter.ActorAlign.END,
            x_expand: true
        });
        this.resetTimerButton = this.#actionButton('view-refresh-symbolic', _('Reset Timer'),
            () => this._scheduleNextHistoryClear());
        this.resetTimerButton.child.icon_size = 14;
        this.resetTimerButton.x_align = Clutter.ActorAlign.END;
        this.resetTimerButton.y_align = Clutter.ActorAlign.CENTER;
        this.resetTimerButton.y_expand = false;
        timerBox.add_child(this.timerLabel);
        timerBox.add_child(this.resetTimerButton);
        this.clearMenuItem.add_child(timerBox);

        // 'Settings'
        this.settingsMenuItem = new PopupMenu.PopupMenuItem(_('Settings'));
        addIcon(this.settingsMenuItem, 'preferences-system-symbolic');
        this.settingsMenuItem.connect('activate', () => this._openSettings());

        // Shown instead of the clips when there are none
        this.emptyStateSection = new St.BoxLayout({
            style_class: 'clipboard-indicator-empty-state',
            ...boxLayoutOrientation(true)
        });
        this.emptyStateSection.add_child(new St.Icon({
            icon_name: INDICATOR_ICON,
            style_class: 'system-status-icon clipboard-indicator-icon',
            x_align: Clutter.ActorAlign.CENTER
        }));
        this.emptyStateSection.add_child(new St.Label({
            text: _('Clipboard is empty'),
            x_align: Clutter.ActorAlign.CENTER
        }));

        clipHistory.forEach(entry => this._addEntry(entry));
        const newest = this.clipItemsRadioGroup.at(-1);
        if (newest) this._selectMenuItem(newest);

        this.#showElements();
    }

    // Shows or hides the parts of the menu around the clips, as the settings
    // and the number of clips say
    #showElements () {
        if (this._destroyed || !this.emptyStateSection) return;

        this.#layoutFavorites();

        const box = this.menu.box;
        const empty = this.clipItemsRadioGroup.length === 0;
        const showList = !empty && !PRIVATEMODE;
        // Puts actor in the menu, after `after` or first, or takes it out
        const place = (actor, show, after = null) => {
            if (show === box.contains(actor)) return;
            if (!show) box.remove_child(actor);
            else if (after) box.insert_child_above(actor, after);
            else box.insert_child_at_index(actor, 0);
        };

        place(this.emptyStateSection, empty);
        place(this._entryItem, !empty && SHOW_SEARCH_BAR && !PRIVATEMODE);
        place(this.favoritesSeparator, showList && this.favoritesSection.numMenuItems > 0,
            this.scrollViewFavoritesMenuSection.actor);
        place(this.historySeparator, showList && this.historySection.numMenuItems > 0 &&
            (SHOW_PRIVATE_MODE || SHOW_SETTINGS_BUTTON || SHOW_CLEAR_HISTORY_BUTTON),
            this.scrollViewMenuSection.actor);
        this.privateModeMenuItem.visible = SHOW_PRIVATE_MODE;

        // The buttons go at the end, in this order
        for (const item of [this.settingsMenuItem, this.clearMenuItem]) {
            if (box.contains(item)) box.remove_child(item);
        }
        if (SHOW_SETTINGS_BUTTON) box.add_child(this.settingsMenuItem);
        if (!empty && SHOW_CLEAR_HISTORY_BUTTON && !PRIVATEMODE) box.add_child(this.clearMenuItem);
    }

    // Hides the clips that don't match the search text, by their text,
    // folder or tag. It doesn't destroy or create items
    _onSearchTextChanged () {
        let searchedText = this.searchEntry.get_text();
        if (!CASE_SENSITIVE_SEARCH) searchedText = searchedText.toLowerCase();

        let re = null;
        if (searchedText !== '' && REGEX_SEARCH) {
            try {
                re = new RegExp(searchedText, 'm' + (CASE_SENSITIVE_SEARCH ? '' : 'i'));
            } catch (e) {
                return; // An unfinished pattern: keep the current results
            }
        }

        for (const mItem of this.clipItemsRadioGroup) {
            const matches = searchedText === '' ||
                [mItem.clipContents, mItem.entry.getFolder(), mItem.entry.getTag()].some(text => {
                    if (!text) return false;
                    if (re) return re.test(text);
                    return (CASE_SENSITIVE_SEARCH ? text : text.toLowerCase()).includes(searchedText);
                });
            mItem._searchHidden = !matches;
            mItem.visible = matches;
        }

        // Folders open up to show what matched
        this.#layoutFavorites();
    }

    _truncate (string, length) {
        let shortened = string.replace(/\s+/g, ' ');

        let chars = [...shortened]
        if (chars.length > length)
            shortened = chars.slice(0, length - 1).join('') + '...';

        return shortened;
    }

    _setEntryLabel (menuItem) {
        const { entry } = menuItem;
        if (entry.isText()) {
            menuItem.label.set_text(this._truncate(entry.getStringValue(), MAX_ENTRY_LENGTH));
        }
        else if (entry.isImage()) {
            this.registry.getEntryAsImage(entry).then(img => {
                img.add_style_class_name('clipboard-menu-img-preview');
                if (menuItem.previewImage) {
                    menuItem.remove_child(menuItem.previewImage);
                }
                menuItem.previewImage = img;
                menuItem.insert_child_below(img, menuItem.label);
            });
        }
    }

    // The shown clip to focus once menuItem is gone: the next older one, or
    // else the next newer one
    _findNextMenuItem (menuItem) {
        const items = this.clipItemsRadioGroup;
        const index = items.indexOf(menuItem);
        const shown = item => item.visible;
        return items.slice(0, index).reverse().find(shown) ?? items.slice(index + 1).find(shown) ?? null;
    }

    #selectNextMenuItem (menuItem) {
        const nextMenuItem = this._findNextMenuItem(menuItem);
        if (nextMenuItem) nextMenuItem.grab_key_focus();
        else this.privateModeMenuItem?.grab_key_focus();
    }

    // A small icon button, as on each clip. icon is an icon name or a Gio.Icon
    #actionButton (icon, accessibleName, onClick) {
        const button = new St.Button({
            style_class: 'ci-action-btn',
            can_focus: true,
            accessible_name: accessibleName,
            child: new St.Icon({
                ...(typeof icon === 'string' ? { icon_name: icon } : { gicon: icon }),
                style_class: 'system-status-icon',
            }),
            x_expand: false,
            y_expand: true,
        });
        button.connect('clicked', onClick);
        return button;
    }

    // Shows the buttons of a clip that the settings turn on
    #updateButtons (menuItem) {
        if (menuItem.previewBtn) menuItem.previewBtn.visible = SHOW_PREVIEW_BUTTON;
        if (menuItem.editBtn) menuItem.editBtn.visible = SHOW_EDIT_BUTTON;
        menuItem.pinBtn.visible = SHOW_PIN_BUTTON;
        menuItem.pasteBtn.visible = PASTE_BUTTON;
        menuItem.tagBtn.visible = SHOW_TAG_BUTTON;
        menuItem.folderBtn.visible = SHOW_TAG_BUTTON;
        menuItem.deleteBtn.visible = SHOW_DELETE_BUTTON;
    }

    _addEntry (entry, autoSelect, autoSetClip, asOldest = false) {
        const menuItem = new PopupMenu.PopupMenuItem('');
        menuItem.entry = entry;
        menuItem.clipContents = entry.getStringValue();

        menuItem.connect('activate', () => this.#activateItem(menuItem));
        menuItem.connect('key-focus-in', () => {
            const view = menuItem.entry.isFavorite() ? this.favoritesScrollView : this.historyScrollView;
            AnimationUtils.ensureActorVisibleInScrollView(view, menuItem);
        });
        menuItem.connect('key-press-event', (actor, event) => {
            const action = {
                [Clutter.KEY_Delete]: () => this.#deleteItem(menuItem, true),
                [Clutter.KEY_p]: () => {
                    this.#selectNextMenuItem(menuItem);
                    this._favoriteToggle(menuItem);
                },
                [Clutter.KEY_v]: () => this.#pasteItem(menuItem),
                [Clutter.KEY_h]: entry.isImage() &&
                    (() => this.#showImagePreview(entry, () => this.#reopenMenu(() => menuItem))),
                [Clutter.KEY_e]: entry.isText() && (() => this.#showEditDialog(menuItem)),
                [Clutter.KEY_t]: () => this.#showTagDialog(menuItem),
                [Clutter.KEY_f]: () => this.#showFolderDialog(menuItem),
                [Clutter.KEY_Return]: () => this.#activateItem(menuItem),
                [Clutter.KEY_KP_Enter]: () => this.#activateItem(menuItem),
            }[event.get_key_symbol()];
            if (!action) return Clutter.EVENT_PROPAGATE;
            action();
            return Clutter.EVENT_STOP;
        });

        this._setEntryLabel(menuItem);
        if (asOldest) this.clipItemsRadioGroup.unshift(menuItem);
        else this.clipItemsRadioGroup.push(menuItem);

        this.#updateTagLabel(menuItem);
        menuItem.add_child(new St.Widget({ x_expand: true }));

        const addButton = (name, ...args) => {
            menuItem[name] = this.#actionButton(...args);
            menuItem.add_child(menuItem[name]);
        };
        if (entry.isImage())
            addButton('previewBtn', 'image-x-generic-symbolic', _('Preview Image'), () => this.#showImagePreview(entry));
        if (entry.isText())
            addButton('editBtn', 'document-edit-symbolic', _('Edit'), () => this.#showEditDialog(menuItem));
        addButton('pinBtn', 'view-pin-symbolic', _('Pin'), () => this._favoriteToggle(menuItem));
        menuItem.pinBtn.add_style_class_name('ci-pin-btn');
        addButton('pasteBtn', 'edit-paste-symbolic', _('Paste'), () => this.#pasteItem(menuItem));
        addButton('tagBtn', this._tagIcon, _('Tag'), () => this.#showTagDialog(menuItem));
        addButton('folderBtn', 'folder-symbolic', _('Move to folder'), () => this.#showFolderDialog(menuItem));
        addButton('deleteBtn', 'edit-delete-symbolic', _('Delete'), () => this.#deleteItem(menuItem));
        this.#updateButtons(menuItem);

        const section = entry.isFavorite() ? this.favoritesSection : this.historySection;
        section.addMenuItem(menuItem, asOldest ? undefined : 0);

        if (autoSelect === true) {
            this._selectMenuItem(menuItem, autoSetClip);
        }
        else {
            this.#showSelected(menuItem, false);
        }

        this.#showElements();
    }

    // Clicking a clip, or Enter on it, selects it, or pastes it with
    // "paste on select"
    #activateItem (menuItem) {
        this._onMenuItemSelectedAndMenuClose(menuItem, !PASTE_ON_SELECT);
        if (PASTE_ON_SELECT) this.#pasteItem(menuItem);
    }

    // Deletes a clip, after asking first if it is pinned and the settings say so
    #deleteItem (menuItem, selectNext = false) {
        const remove = () => {
            if (selectNext) this.#selectNextMenuItem(menuItem);
            this._removeEntry(menuItem, 'delete');
        };
        if (!menuItem.entry.isFavorite() || !CONFIRM_ON_PINNED_DELETE) {
            remove();
            return;
        }
        this.dialogManager.open(
            _("Delete pinned item?"),
            _("Are you sure you want to delete this pinned item?"),
            _("This operation cannot be undone."),
            _("Delete"), _("Cancel"), remove);
    }

    _favoriteToggle (menuItem) {
        menuItem.entry.favorite = !menuItem.entry.isFavorite();
        // Recreates its row in the other section
        this._moveItemFirst(menuItem);
        this.#showElements();
    }

    _clearHistory (invokedAutomatically = false) {
        // Don't remove pinned items
        const toRemove = this.historySection._getMenuItems().filter(mItem =>
            KEEP_SELECTED_ON_CLEAR === false || !mItem.currentlySelected);

        // Remove everything first, then write the registry and update the
        // menu once, instead of once per removed entry.
        toRemove.forEach(mItem => this._removeEntry(mItem, 'delete', true));
        if (toRemove.length > 0) {
            this._updateCache();
            this.#showElements();
        }

        if (NOTIFY_ON_CLEAR) {
            const message = invokedAutomatically
                ? _("Clipboard history cleared automatically")
                : _("Clipboard history cleared");
            this._showNotification(message);
        }
    }

    _removeAll () {
        if (PRIVATEMODE) return;

        if (!CONFIRM_ON_CLEAR) {
            this._clearHistory();
            return;
        }
        this.dialogManager.open(
            _("Clear all?"),
            _("Are you sure you want to delete all clipboard items?"),
            _("This operation cannot be undone."),
            _("Clear"), _("Cancel"), () => this._clearHistory());
    }

    _removeEntry (menuItem, event, deferUpdates = false, keepImageFile = false) {
        if (event === 'delete' && menuItem.currentlySelected) {
            this.#clearClipboard();
        }

        menuItem.destroy();
        this.clipItemsRadioGroup.splice(this.clipItemsRadioGroup.indexOf(menuItem), 1);

        if (menuItem.entry.isImage() && !keepImageFile) {
            this.registry.deleteEntryFile(menuItem.entry);
        }

        // The caller updates the cache and the menu once when removing many
        if (deferUpdates) return;

        this._updateCache();
        this.#showElements();
    }

    _removeOldestEntries () {
        const unpinned = this.clipItemsRadioGroup.filter(item => !item.entry.isFavorite());
        const excess = unpinned.slice(0, Math.max(0, unpinned.length - MAX_REGISTRY_LENGTH));
        if (excess.length === 0) return;

        // Remove the oldest first, then write the registry and update the
        // menu once, instead of once per removed entry
        excess.forEach(item => this._removeEntry(item, undefined, true));
        this._updateCache();
        this.#showElements();
    }

    // The dot that marks the selected clip
    #showSelected (menuItem, selected) {
        menuItem.setOrnament(PopupMenu.Ornament.DOT);
        if (menuItem._ornamentIcon) menuItem._ornamentIcon.opacity = selected ? 255 : 0;
        menuItem.currentlySelected = selected;
    }

    _onMenuItemSelected (menuItem, autoSet) {
        for (const item of this.clipItemsRadioGroup)
            this.#showSelected(item, item === menuItem && !!menuItem.clipContents);

        if (menuItem.currentlySelected && autoSet !== false)
            this.#updateClipboard(menuItem.entry);
    }

    _selectMenuItem (menuItem, autoSet) {
        this._onMenuItemSelected(menuItem, autoSet);
        this.#updateIndicatorContent(menuItem.entry);
    }

    _onMenuItemSelectedAndMenuClose (menuItem, autoSet) {
        this._onMenuItemSelected(menuItem, autoSet);

        // Ensure MOVE_ITEM_FIRST also applies when PASTE_ON_SELECT fast-path skips _refreshIndicator()
        if (PASTE_ON_SELECT && MOVE_ITEM_FIRST && !menuItem.entry.isFavorite()) {
            this.#moveItemFirstWhenClosed(menuItem);
        }

        this.menu.close();
    }

    // The preferences window extracts a history archive and passes its directory.
    // Its entries go below the current ones, as the oldest. An entry already in
    // the history keeps its folder and tag, and takes those of the imported one
    // when it has none. It is pinned if the imported one is
    async #importHistory () {
        const { settings } = this.extension;
        const directory = settings.get_string(PrefsFields.IMPORT_HISTORY_FROM);
        if (!directory) return;

        try {
            const entries = await this.registry.readImport(directory);
            if (this._destroyed) return;

            const current = new Map(this.clipItemsRadioGroup.map(item => [item.entry.getStringValue(), item]));
            const added = new Set();
            for (const entry of entries.reverse()) {
                const value = entry.getStringValue();
                const item = current.get(value);
                if (item) {
                    const mine = item.entry;
                    const wasPinned = mine.isFavorite();
                    if (entry.isFavorite()) mine.favorite = true;
                    if (!mine.getFolder()) mine.setFolder(entry.getFolder());
                    if (!mine.getTag()) mine.setTag(entry.getTag());
                    // Moving a clip into the pinned section recreates its row
                    if (!wasPinned && mine.isFavorite()) this._moveItemFirst(item);
                    else this.#updateTagLabel(item);
                }
                else if (!added.has(value)) {
                    added.add(value);
                    this._addEntry(entry, false, false, true);
                }
            }
            this._updateCache();
            this._removeOldestEntries();
            this.#saveFolders(this.#folderPaths());
            this.#showElements();
        }
        catch (e) {
            console.error('Clipboard Indicator: could not import history', e);
        }
        finally {
            settings.set_string(PrefsFields.IMPORT_HISTORY_FROM, '');
        }
    }

    _updateCache () {
        const entries = this.clipItemsRadioGroup
            .map(menuItem => menuItem.entry)
            .filter(entry => CACHE_ONLY_FAVORITE == false || entry.isFavorite());

        this.registry.write(entries);
    }

    async _refreshIndicator () {
        if (PRIVATEMODE || this._destroyed) return; // Private mode, do not.

        const wmClass = global.display.focus_window?.get_wm_class();
        if (wmClass && EXCLUDED_APPS.includes(wmClass)) return; // Excluded app, do not.

        if (this.#refreshInProgress) return;
        this.#refreshInProgress = true;

        try {
            const result = await this.#getClipboardContent();
            if (this._destroyed || !result) return;

            const existing = this.clipItemsRadioGroup.find(menuItem => menuItem.entry.equals(result));
            if (existing) {
                this._selectMenuItem(existing, false);
                if (!existing.entry.isFavorite() && MOVE_ITEM_FIRST) {
                    this.#moveItemFirstWhenClosed(existing);
                }
                return;
            }

            this._addEntry(result, true, false);
            this._updateCache();
            this._removeOldestEntries();
            if (NOTIFY_ON_COPY) {
                this._showNotification(_("Copied to clipboard"), notif => {
                    notif.addAction(_('Cancel'), () => this._cancelNotification());
                });
            }
            this._blinkIcon();
        }
        catch (e) {
            console.error('Clipboard Indicator: Failed to refresh indicator');
            console.error(e);
        }
        finally {
            this.#refreshInProgress = false;
        }
    }

    _moveItemFirst (item) {
        // The entry stays in the history, so keep its cached image
        this._removeEntry(item, undefined, false, true);
        this._addEntry(item.entry, item.currentlySelected, false);
        this._updateCache();
    }

    // Reordering the items while the menu is on screen, open or closing, can put
    // another item under the pointer. That item then takes the key focus and
    // swallows the keys of a paste, so wait until the menu has closed
    #moveItemFirstWhenClosed (item) {
        if (!this.menu.isOpen && !this.menu.actor.visible) {
            this._moveItemFirst(item);
            return;
        }

        // Replay the requests in order, so the result matches moving each right away
        this.#moveFirstOnClose.push(item.entry);
        if (this.#moveFirstClosedId) return;

        this.#moveFirstClosedId = this.menu.connect('menu-closed', () => {
            this.menu.disconnect(this.#moveFirstClosedId);
            this.#moveFirstClosedId = 0;

            const entries = this.#moveFirstOnClose;
            this.#moveFirstOnClose = [];
            for (const entry of entries) {
                const pending = this.clipItemsRadioGroup.find(m => m.entry === entry);
                if (pending && !pending.entry.isFavorite()) this._moveItemFirst(pending);
            }
        });
    }

    _getCurrentlySelectedItem () {
        return this.clipItemsRadioGroup.find(item => item.currentlySelected);
    }

    // The clips in the order of the menu, without the folder headers
    #menuClips () {
        return this.historySection._getMenuItems()
            .concat(this.favoritesSection._getMenuItems())
            .filter(mItem => mItem.entry);
    }

    _setupListener () {
        this.selection = global.display.get_selection();
        this._selectionOwnerChangedId = this.selection.connect('owner-changed', (selection, selectionType) => {
            if (selectionType === Meta.SelectionType.SELECTION_CLIPBOARD) this._refreshIndicator();
        });
    }

    // Clearing the history on an interval. NEXT_HISTORY_CLEAR is when the
    // next clear is due, in seconds since the epoch, or -1 for none

    _setupHistoryIntervalClearing () {
        if (!CLEAR_HISTORY_ON_INTERVAL) {
            this._updateIntervalTimer();
        }
        else if (NEXT_HISTORY_CLEAR === -1) {
            this._scheduleNextHistoryClear();
        }
        else if (NEXT_HISTORY_CLEAR < now()) {
            // It came due while the extension was off
            this._clearHistory(true);
            this._scheduleNextHistoryClear();
        }
        else {
            this.#startHistoryClearTimers();
        }
    }

    // Starts the interval over from now, or stops it when it is turned off
    _scheduleNextHistoryClear () {
        NEXT_HISTORY_CLEAR = CLEAR_HISTORY_ON_INTERVAL ? now() + CLEAR_HISTORY_INTERVAL * 60 : -1;
        this.extension.settings.set_int(PrefsFields.NEXT_HISTORY_CLEAR, NEXT_HISTORY_CLEAR);

        if (CLEAR_HISTORY_ON_INTERVAL) {
            this.#startHistoryClearTimers();
        }
        else {
            this.#stopHistoryClearTimers();
            this._updateIntervalTimer();
        }
    }

    #startHistoryClearTimers () {
        this.#stopHistoryClearTimers();
        this._historyClearTimeoutId = setTimeout(() => {
            this._clearHistory(true);
            this._scheduleNextHistoryClear();
        }, (NEXT_HISTORY_CLEAR - now()) * 1000);
        this._timerIntervalId = setInterval(() => this._updateIntervalTimer(), 1000);
        this._updateIntervalTimer();
    }

    #stopHistoryClearTimers () {
        clearTimeout(this._historyClearTimeoutId);
        clearInterval(this._timerIntervalId);
        this._historyClearTimeoutId = null;
        this._timerIntervalId = null;
    }

    // The time left, next to 'Clear history'
    _updateIntervalTimer () {
        this.resetTimerButton.visible = CLEAR_HISTORY_ON_INTERVAL;
        this.timerLabel.visible = CLEAR_HISTORY_ON_INTERVAL;
        if (!CLEAR_HISTORY_ON_INTERVAL) return;

        const timeLeft = NEXT_HISTORY_CLEAR - now();
        if (timeLeft <= 0) {
            this.timerLabel.set_text('');
            return;
        }

        const hours = Math.floor(timeLeft / 3600);
        const minutes = Math.floor((timeLeft % 3600) / 60);
        const seconds = timeLeft % 60;
        this.timerLabel.set_text(
            (hours > 0 ? `${hours}h ` : '') + (minutes > 0 ? `${minutes}m ` : '') + `${seconds}s`);
    }

    _openSettings () {
        this.extension.openSettings();
        this.menu.close();
    }

    _initNotifSource () {
        if (!this._notifSource) {
            this._notifSource = new MessageTray.Source({
                title: 'Clipboard Indicator',
                'icon-name': INDICATOR_ICON
            });

            this._notifSource.connect('destroy', () => {
                this._notifSource = null;
            });

            Main.messageTray.add(this._notifSource);
        }
    }

    _destroyNotifSource () {
        if (this._notifSource) {
            this._notifSource.destroy();
            this._notifSource = null;
        }
    }

    // The 'Cancel' of the copy notification: drops the newest clip and
    // selects the one before it
    _cancelNotification () {
        const newest = this.clipItemsRadioGroup.at(-1);
        const previous = this.clipItemsRadioGroup.at(-2);
        if (previous) this._selectMenuItem(previous);
        else this.#clearClipboard();
        if (newest) this._removeEntry(newest);
    }

    _showNotification (message, transformFn) {
        const dndOn = () =>
            !Main.panel.statusArea.dateMenu._indicator._settings.get_boolean(
                'show-banners',
            );
        if (PRIVATEMODE || dndOn()) {
            return;
        }

        let notification = null;

        this._initNotifSource();

        if (this._notifSource.count === 0) {
            notification = new MessageTray.Notification({
                source: this._notifSource,
                body: message,
                'is-transient': true
            });
        }
        else {
            notification = this._notifSource.notifications[0];
            notification.body = message;
            notification.clearActions();
        }

        if (typeof transformFn === 'function') {
            transformFn(notification);
        }

        this._notifSource.addNotification(notification);
    }

    togglePrivateMode () {
        this.privateModeMenuItem.toggle();
    }

    _onPrivateModeSwitch () {
        PRIVATEMODE = this.privateModeMenuItem.state;
        // Hide the history in private mode: it would be out of sync, as the
        // selected item would not reflect the clipboard
        this.scrollViewMenuSection.actor.visible = !PRIVATEMODE;
        this.scrollViewFavoritesMenuSection.actor.visible = !PRIVATEMODE;

        if (PRIVATEMODE) {
            this.hbox.add_style_class_name('private-mode');
            this.#updateIndicatorContent(null);
        } else {
            // Restore the clipboard to what was selected, or empty it
            this.hbox.remove_style_class_name('private-mode');
            const selected = this._getCurrentlySelectedItem();
            if (selected) this._selectMenuItem(selected);
            else this.#clearClipboard();

            this.#getClipboardContent().then(entry => {
                if (entry) this.#updateIndicatorContent(entry);
            }).catch(e => console.error(e));
        }
        this.#showElements();
    }

    _loadSettings () {
        this._settingsChangedId = this.extension.settings.connect('changed',
            this._onSettingsChange.bind(this));

        this._fetchSettings();

        if (ENABLE_KEYBINDING)
            this._bindShortcuts();
    }

    _fetchSettings () {
        const { settings } = this.extension;
        MAX_REGISTRY_LENGTH         = settings.get_int(PrefsFields.HISTORY_SIZE);
        MAX_ENTRY_LENGTH            = settings.get_int(PrefsFields.PREVIEW_SIZE);
        CACHE_ONLY_FAVORITE         = settings.get_boolean(PrefsFields.CACHE_ONLY_FAVORITE);
        MOVE_ITEM_FIRST             = settings.get_boolean(PrefsFields.MOVE_ITEM_FIRST);
        NOTIFY_ON_COPY              = settings.get_boolean(PrefsFields.NOTIFY_ON_COPY);
        NOTIFY_ON_CYCLE             = settings.get_boolean(PrefsFields.NOTIFY_ON_CYCLE);
        NOTIFY_ON_CLEAR             = settings.get_boolean(PrefsFields.NOTIFY_ON_CLEAR);
        CONFIRM_ON_CLEAR            = settings.get_boolean(PrefsFields.CONFIRM_ON_CLEAR);
        CONFIRM_ON_PINNED_DELETE    = settings.get_boolean(PrefsFields.CONFIRM_ON_PINNED_DELETE);
        ENABLE_KEYBINDING           = settings.get_boolean(PrefsFields.ENABLE_KEYBINDING);
        MAX_TOPBAR_LENGTH           = settings.get_int(PrefsFields.TOPBAR_PREVIEW_SIZE);
        TOPBAR_DISPLAY_MODE         = settings.get_int(PrefsFields.TOPBAR_DISPLAY_MODE_ID);
        CLEAR_ON_BOOT               = settings.get_boolean(PrefsFields.CLEAR_ON_BOOT);
        PASTE_ON_SELECT             = settings.get_boolean(PrefsFields.PASTE_ON_SELECT);
        DISABLE_DOWN_ARROW          = settings.get_boolean(PrefsFields.DISABLE_DOWN_ARROW);
        BLINK_ICON_ON_COPY          = settings.get_boolean(PrefsFields.BLINK_ICON_ON_COPY);
        STRIP_TEXT                  = settings.get_boolean(PrefsFields.STRIP_TEXT);
        KEEP_SELECTED_ON_CLEAR      = settings.get_boolean(PrefsFields.KEEP_SELECTED_ON_CLEAR);
        PASTE_BUTTON                = settings.get_boolean(PrefsFields.PASTE_BUTTON);
        PINNED_ON_BOTTOM            = settings.get_boolean(PrefsFields.PINNED_ON_BOTTOM);
        CACHE_IMAGES                = settings.get_boolean(PrefsFields.CACHE_IMAGES);
        EXCLUDED_APPS               = settings.get_strv(PrefsFields.EXCLUDED_APPS);
        CLEAR_HISTORY_ON_INTERVAL   = settings.get_boolean(PrefsFields.CLEAR_HISTORY_ON_INTERVAL);
        CLEAR_HISTORY_INTERVAL      = settings.get_int(PrefsFields.CLEAR_HISTORY_INTERVAL);
        NEXT_HISTORY_CLEAR          = settings.get_int(PrefsFields.NEXT_HISTORY_CLEAR);
        CASE_SENSITIVE_SEARCH       = settings.get_boolean(PrefsFields.CASE_SENSITIVE_SEARCH);
        REGEX_SEARCH                = settings.get_boolean(PrefsFields.REGEX_SEARCH);
        OPEN_AT_CURSOR              = settings.get_boolean(PrefsFields.OPEN_AT_CURSOR);
        SHOW_SEARCH_BAR             = settings.get_boolean(PrefsFields.SHOW_SEARCH_BAR);
        SHOW_PRIVATE_MODE           = settings.get_boolean(PrefsFields.SHOW_PRIVATE_MODE);
        SHOW_SETTINGS_BUTTON        = settings.get_boolean(PrefsFields.SHOW_SETTINGS_BUTTON);
        SHOW_CLEAR_HISTORY_BUTTON   = settings.get_boolean(PrefsFields.SHOW_CLEAR_HISTORY_BUTTON);
        SHOW_DELETE_BUTTON          = settings.get_boolean(PrefsFields.SHOW_DELETE_BUTTON);
        SHOW_TAG_BUTTON             = settings.get_boolean(PrefsFields.SHOW_TAG_BUTTON);
        SHOW_PIN_BUTTON             = settings.get_boolean(PrefsFields.SHOW_PIN_BUTTON);
        SHOW_EDIT_BUTTON            = settings.get_boolean(PrefsFields.SHOW_EDIT_BUTTON);
        SHOW_PREVIEW_BUTTON         = settings.get_boolean(PrefsFields.SHOW_PREVIEW_BUTTON);
    }

    async _onSettingsChange (_settings, key) {
        try {
            switch (key) {
            case PrefsFields.FOLDERS:
            case PrefsFields.NEXT_HISTORY_CLEAR:
                return; // The extension writes these itself
            case PrefsFields.IMPORT_HISTORY_FROM:
                if (this.#historyLoaded) await this.#importHistory();
                return;
            }

            // Load the settings into variables
            this._fetchSettings();

            if (this.#historyLoaded &&
                (key === PrefsFields.CLEAR_HISTORY_INTERVAL || key === PrefsFields.CLEAR_HISTORY_ON_INTERVAL)) {
                this._scheduleNextHistoryClear();
            }

            // If the toggle is hidden but private mode is on, force it off now
            if (!SHOW_PRIVATE_MODE && PRIVATEMODE && this.privateModeMenuItem) {
                this.privateModeMenuItem.setToggleState(false);
                this._onPrivateModeSwitch();
            }

            // Remove old entries in case the registry size changed
            this._removeOldestEntries();

            // The preview size and the buttons shown may have changed
            for (const mItem of this.clipItemsRadioGroup) {
                this._setEntryLabel(mItem);
                this.#updateButtons(mItem);
            }

            //update topbar
            this._updateTopbarLayout();
            this.#updateIndicatorContent(await this.#getClipboardContent());

            // Bind or unbind shortcuts
            if (ENABLE_KEYBINDING)
                this._bindShortcuts();
            else
                this._unbindShortcuts();

            // Respect UI toggles
            this.#showElements();
        } catch (e) {
            console.error('Clipboard Indicator: Failed to update registry');
            console.error(e);
        }
    }

    _bindShortcuts () {
        this._unbindShortcuts();
        this._bindShortcut(PrefsFields.BINDING_CLEAR_HISTORY, this._removeAll);
        this._bindShortcut(PrefsFields.BINDING_PREV_ENTRY, this._previousEntry);
        this._bindShortcut(PrefsFields.BINDING_NEXT_ENTRY, this._nextEntry);
        this._bindShortcut(PrefsFields.BINDING_TOGGLE_MENU, this._toggleMenu);
        this._bindShortcut(PrefsFields.BINDING_PRIVATE_MODE, this.togglePrivateMode);
    }

    _unbindShortcuts () {
        this._shortcutsBindingIds.forEach(
            (id) => Main.wm.removeKeybinding(id)
        );

        this._shortcutsBindingIds = [];
    }

    _bindShortcut (name, cb) {
        Main.wm.addKeybinding(
            name,
            this.extension.settings,
            Meta.KeyBindingFlags.NONE,
            Shell.ActionMode.ALL,
            cb.bind(this)
        );

        this._shortcutsBindingIds.push(name);
    }

    _updateTopbarLayout () {
        // 0: only the icon, 1: only the clipboard content, 2: both, 3: hidden
        this.visible = TOPBAR_DISPLAY_MODE !== 3;
        this.icon.visible = TOPBAR_DISPLAY_MODE === 0 || TOPBAR_DISPLAY_MODE === 2;
        this._buttonText.visible = TOPBAR_DISPLAY_MODE === 1 || TOPBAR_DISPLAY_MODE === 2;
        this._buttonImgPreview.visible = this._buttonText.visible;
        this._downArrow.visible = !DISABLE_DOWN_ARROW;
    }

    _disconnectSettings () {
        if (!this._settingsChangedId) return;
        this.extension.settings.disconnect(this._settingsChangedId);
        this._settingsChangedId = null;
    }

    _disconnectSelectionListener () {
        if (!this._selectionOwnerChangedId) return;
        this.selection.disconnect(this._selectionOwnerChangedId);
        this._selectionOwnerChangedId = null;
    }

    _clearDelayedSelectionTimeout () {
        clearTimeout(this._delayedSelectionTimeoutId);
        this._delayedSelectionTimeoutId = null;
    }

    _selectEntryWithDelay (entry) {
        this._selectMenuItem(entry, false);

        this._delayedSelectionTimeoutId = setTimeout(() => {
            this._selectMenuItem(entry);  //select the item
            this._delayedSelectionTimeoutId = null;
        }, DELAYED_SELECTION_TIMEOUT);
    }

    _previousEntry () {
        this.#cycleEntry(-1);
    }

    _nextEntry () {
        this.#cycleEntry(1);
    }

    // Selects the clip step places from the selected one, going round
    #cycleEntry (step) {
        if (PRIVATEMODE) return;

        this._clearDelayedSelectionTimeout();

        const items = this.#menuClips();
        const current = items.findIndex(mItem => mItem.currentlySelected);
        if (current === -1) return;

        const i = (current + step + items.length) % items.length;
        if (NOTIFY_ON_CYCLE) {
            this._showNotification(`${i + 1} / ${items.length}: ${items[i].entry.getStringValue()}`);
        }
        if (MOVE_ITEM_FIRST) this._selectEntryWithDelay(items[i]);
        else this._selectMenuItem(items[i]);
    }

    _toggleMenu () {
        if (!this.menu.isOpen && OPEN_AT_CURSOR) {
            const [x, y] = global.get_pointer();
            this._cursorActor.set_position(x, y);
            this.menu.sourceActor = this._cursorActor;
        }
        this.menu.toggle();
    }

    #pasteItem (menuItem) {
        this.menu.close();
        const currentlySelected = this._getCurrentlySelectedItem();
        this.preventIndicatorUpdate = true;
        this.#updateClipboard(menuItem.entry);
        this._pastingKeypressTimeout = setTimeout(() => {
            // Shift+Insert, or Ctrl+Shift+Insert in a terminal
            const keys = [Clutter.KEY_Shift_L, Clutter.KEY_Insert];
            if (this.keyboard.purpose === Clutter.InputContentPurpose.TERMINAL)
                keys.unshift(Clutter.KEY_Control_L);
            keys.forEach(key => this.keyboard.press(key));
            keys.reverse().forEach(key => this.keyboard.release(key));

            this._pastingResetTimeout = setTimeout(() => {
                this.preventIndicatorUpdate = false;
                if (currentlySelected && currentlySelected.entry)
                    this.#updateClipboard(currentlySelected.entry);
            }, 50);
        }, 50);
    }

    #showImagePreview (entry, onClose = null) {
        this.#closeImagePreview();
        this.menu.close();

        const monitor = Main.layoutManager.currentMonitor;

        const overlay = new St.Widget({
            reactive: true,
            can_focus: true,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            style: 'background-color: rgba(0, 0, 0, 0.75);',
        });

        this.#imagePreviewOverlay = overlay;
        global.stage.add_child(overlay);
        overlay.grab_key_focus();

        const close = () => {
            this.#closeImagePreview();
            if (onClose) onClose();
        };

        overlay.connect('button-press-event', () => {
            close();
            return Clutter.EVENT_STOP;
        });

        overlay.connect('key-press-event', (_actor, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        const maxW = Math.floor(monitor.width * 0.5);
        const maxH = Math.floor(monitor.height * 0.4);

        const bin = new St.Bin({
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        bin.add_constraint(new Clutter.AlignConstraint({
            source: overlay,
            align_axis: Clutter.AlignAxis.X_AXIS,
            factor: 0.5,
        }));
        bin.add_constraint(new Clutter.AlignConstraint({
            source: overlay,
            align_axis: Clutter.AlignAxis.Y_AXIS,
            factor: 0.5,
        }));
        overlay.add_child(bin);

        this.registry.getEntryAsTexture(entry).then(actor => {
            if (this.#imagePreviewOverlay !== overlay) return;
            if (!actor) return;

            // Scale the image down to fit once its size is known
            const contentHandlerId = actor.connect('notify::content', () => {
                const [, natW] = actor.get_preferred_width(-1);
                const [, natH] = actor.get_preferred_height(-1);

                if (natW > 0 && natH > 0) {
                    actor.disconnect(contentHandlerId);
                    const scale = Math.min(1, maxW / natW, maxH / natH);
                    bin.set_size(Math.round(natW * scale), Math.round(natH * scale));
                }
            });

            bin.set_child(actor);
        }).catch(e => {
            console.error('Clipboard Indicator: failed to load image preview');
            console.error(e);
        });
    }

    // Folders. A folder is a path such as "Work/Clients". The folders the
    // user made are kept in the settings, so that an empty folder stays

    // Every folder: those in the settings and those of the clips, with their
    // parents, sorted
    #folderPaths () {
        const paths = new Set();
        const add = path => {
            for (let p = ClipboardEntry.cleanFolderPath(path); p; p = parentOf(p)) paths.add(p);
        };
        this.extension.settings.get_strv(PrefsFields.FOLDERS).forEach(add);
        this.clipItemsRadioGroup.forEach(mItem => add(mItem.entry.getFolder()));
        return [...paths].sort(compareNames);
    }

    // Keeps these folders, and their parents, as the folders in the settings
    #saveFolders (paths) {
        const all = new Set();
        for (const path of paths) {
            for (let p = path; p; p = parentOf(p)) all.add(p);
        }
        const sorted = [...all].sort(compareNames);
        const { settings } = this.extension;
        if (sorted.join('\n') !== settings.get_strv(PrefsFields.FOLDERS).join('\n'))
            settings.set_strv(PrefsFields.FOLDERS, sorted);
    }

    // The path to use for a folder. Each part takes the name of an existing
    // folder that differs only in case, so "work" and "Work" don't become two
    // folders. Folders inside `ignore` don't count
    #folderNameFor (path, ignore = null) {
        path = ClipboardEntry.cleanFolderPath(path);
        if (!path) return null;

        const existing = this.#folderPaths().filter(p => !ignore || !isWithin(p, ignore));
        let result = null;
        for (const part of path.split('/')) {
            const candidate = result ? `${result}/${part}` : part;
            const lower = candidate.toLocaleLowerCase();
            result = existing.find(p => p.toLocaleLowerCase() === lower) ?? candidate;
        }
        return result;
    }

    // Makes a folder, and its parents, and returns its path
    #addFolder (path) {
        path = this.#folderNameFor(path);
        if (path) this.#saveFolders([...this.#folderPaths(), path]);
        return path;
    }

    // Opens a folder and its parents, so what is inside shows
    #openFolder (path) {
        for (let p = path; p; p = parentOf(p)) this.#openFolders.add(p);
    }

    // Puts the pinned section in order: each folder's header, then its
    // subfolders, then its clips, folders sorted by name. The pinned clips
    // in no folder come last. It works only from the entries and the folder
    // list, so it can be run any number of times
    #layoutFavorites () {
        if (this._destroyed || !this.favoritesSection) return;

        const searching = !!this.searchEntry?.get_text();
        const paths = this.#folderPaths();

        // Drop the headers of folders that are gone
        for (const [path, header] of this.#folderHeaders) {
            if (paths.includes(path)) continue;
            this.#folderHeaders.delete(path);
            this.#openFolders.delete(path);
            header.destroy();
        }

        const clips = this.favoritesSection._getMenuItems().filter(mItem => mItem.entry);
        const clipsIn = path => clips.filter(mItem => mItem.entry.getFolder() === path);
        const subfolders = path => paths.filter(p => parentOf(p) === path)
            .sort((a, b) => compareNames(leafOf(a), leafOf(b)));
        const matches = mItem => !mItem._searchHidden;
        const indent = depth => `padding-left: ${12 + 20 * depth}px;`;
        let position = 0;

        // Places a folder's header, its subfolders and its clips, indented by
        // depth. They show only when every folder above is open
        const place = (path, depth, shown) => {
            const header = this.#folderHeaders.get(path) ?? this.#createFolderHeader(path);
            const open = searching || this.#openFolders.has(path);
            const inside = clips.filter(mItem => isWithin(mItem.entry.getFolder(), path));

            header.countLabel.text = `${inside.length}`;
            header.arrow.icon_name = open ? 'pan-down-symbolic' : 'pan-end-symbolic';
            header.newFolderBtn.visible = open && !searching;
            header.set_style(indent(depth));
            header.visible = shown && (!searching || inside.some(matches));
            this.favoritesSection.moveMenuItem(header, position++);

            for (const subfolder of subfolders(path)) place(subfolder, depth + 1, shown && open);
            for (const mItem of clipsIn(path)) {
                mItem.set_style(indent(depth + 1));
                mItem.visible = shown && open && matches(mItem);
                this.favoritesSection.moveMenuItem(mItem, position++);
            }
        };
        for (const path of subfolders(null)) place(path, 0, true);

        for (const mItem of clipsIn(null)) {
            mItem.set_style(null);
            mItem.visible = matches(mItem);
        }
    }

    #createFolderHeader (path) {
        const header = new PopupMenu.PopupBaseMenuItem({ style_class: 'ci-folder-header' });

        header.add_child(new St.Icon({
            icon_name: 'folder-symbolic',
            style_class: 'clipboard-menu-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        header.label_actor = new St.Label({
            text: leafOf(path),
            style_class: 'ci-folder-name',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(header.label_actor);
        header.countLabel = new St.Label({
            style_class: 'ci-folder-count',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(header.countLabel);
        header.add_child(new St.Widget({ x_expand: true }));

        // Shown while the folder is open
        header.newFolderBtn = this.#actionButton('folder-new-symbolic', _('New folder inside'),
            () => this.#showNewFolderDialog(path));
        header.add_child(header.newFolderBtn);
        header.add_child(this.#actionButton('document-edit-symbolic', _('Rename folder'),
            () => this.#showRenameFolderDialog(path)));
        header.add_child(this.#actionButton('user-trash-symbolic', _('Remove folder (its clips stay pinned)'),
            () => this.#confirmRemoveFolder(path)));

        header.arrow = new St.Icon({
            icon_name: 'pan-end-symbolic',
            style_class: 'popup-menu-arrow',
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(header.arrow);

        // Clicking the header opens or closes the folder, and keeps the menu open
        header.activate = () => {
            if (!this.#openFolders.delete(path)) this.#openFolders.add(path);
            this.#layoutFavorites();
        };

        header.connect('key-focus-in', () => {
            AnimationUtils.ensureActorVisibleInScrollView(this.favoritesScrollView, header);
        });

        this.favoritesSection.addMenuItem(header);
        this.#folderHeaders.set(path, header);
        return header;
    }

    // Puts a clip in a folder, which pins it, or takes it out with null. It
    // stays pinned when taken out
    #setItemFolder (menuItem, path) {
        if (this._destroyed || !this.clipItemsRadioGroup.includes(menuItem)) return;

        const entry = menuItem.entry;
        const wasPinned = entry.isFavorite();
        entry.setFolder(path && this.#addFolder(path));
        if (entry.getFolder()) this.#openFolder(entry.getFolder());

        if (!wasPinned && entry.isFavorite()) {
            // Moves its row from the history into the pinned section
            this._moveItemFirst(menuItem);
        } else {
            this._updateCache();
        }
        this.#showElements();
    }

    #confirmRemoveFolder (path) {
        const hasSubfolders = this.#folderPaths().some(p => p !== path && isWithin(p, path));
        this.dialogManager.open(
            _("Remove folder?"),
            _("Are you sure you want to remove the folder \"%s\"?").format(leafOf(path)),
            hasSubfolders
                ? _("Its subfolders are removed too. All their clips stay pinned.")
                : _("Its clips stay pinned."),
            _("Remove"), _("Cancel"), () => this.#removeFolder(path));
    }

    // Removes a folder and its subfolders. Their clips stay pinned
    #removeFolder (path) {
        for (const mItem of this.clipItemsRadioGroup) {
            if (isWithin(mItem.entry.getFolder(), path)) mItem.entry.setFolder(null);
        }
        this.#saveFolders(this.#folderPaths().filter(p => !isWithin(p, path)));
        this._updateCache();
        this.#showElements();
    }

    // Renames a folder, or moves it with a path, and returns its new path.
    // Renaming onto another folder merges the two
    #renameFolder (oldPath, newPath) {
        newPath = this.#folderNameFor(newPath, oldPath);
        if (!newPath || newPath === oldPath || isWithin(newPath, oldPath)) return oldPath;

        const move = path => isWithin(path, oldPath) ? newPath + path.slice(oldPath.length) : path;
        for (const mItem of this.clipItemsRadioGroup) {
            const folder = mItem.entry.getFolder();
            if (folder) mItem.entry.setFolder(move(folder));
        }
        this.#saveFolders(this.#folderPaths().filter(p => !isWithin(p, oldPath))
            .concat(this.extension.settings.get_strv(PrefsFields.FOLDERS).map(move)));
        this.#openFolders = new Set([...this.#openFolders].map(move));
        this._updateCache();
        this.#showElements();
        return newPath;
    }

    // Opens the menu again after a dialog, with the focus on what was changed
    #reopenMenu (focusActorFn) {
        if (this._destroyed) return;
        const item = focusActorFn?.();
        if (item) this._focusItemOnOpen = item;
        this.menu.open();
    }

    // A dialog with a text field, and optionally a list of choices
    #folderDialog ({ title, text, hint, extraButtons = [], choices = [], onSave, onClose }) {
        const dialog = new ModalDialog.ModalDialog({ destroyOnClose: true });
        let done = false;
        const finish = action => {
            if (done) return;
            done = true;
            try {
                action?.();
            } catch (e) {
                console.error('Clipboard Indicator: folder change failed', e);
            }
            dialog.close();
            onClose();
        };

        const box = new St.BoxLayout({
            ...boxLayoutOrientation(true),
            style: 'spacing: 8px; min-width: 320px;',
        });
        box.add_child(new St.Label({ text: title, style_class: 'ci-folder-dialog-title' }));

        if (choices.length > 0) {
            const list = new St.BoxLayout({
                ...boxLayoutOrientation(true),
                style: 'spacing: 4px;',
                x_expand: true,
            });
            for (const choice of choices) {
                const button = new St.Button({
                    style_class: 'button ci-folder-choice',
                    can_focus: true,
                    x_expand: true,
                    child: new St.Label({ text: choice.label, x_align: Clutter.ActorAlign.START }),
                });
                button.connect('clicked', () => finish(choice.action));
                list.add_child(button);
            }
            const scroll = new St.ScrollView({
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                overlay_scrollbars: true,
                style: 'max-height: 260px;',
                x_expand: true,
            });
            scroll.add_child(list);
            box.add_child(scroll);
        }

        const textEntry = new St.Entry({
            text: text,
            hint_text: hint,
            can_focus: true,
            x_expand: true,
        });
        textEntry.clutter_text.connect('activate', () => finish(() => onSave(textEntry.get_text())));
        box.add_child(textEntry);
        dialog.contentLayout.add_child(box);

        dialog.addButton({
            label: _('Cancel'),
            action: () => finish(null),
            key: Clutter.KEY_Escape,
        });
        for (const button of extraButtons) {
            dialog.addButton({ label: button.label, action: () => finish(button.action) });
        }
        dialog.addButton({
            label: _('Save'),
            action: () => finish(() => onSave(textEntry.get_text())),
            default: true,
        });

        this.menu.close();
        dialog.open();
        textEntry.grab_key_focus();
    }

    // Reopens the menu with the focus on the clip of entry
    #reopenOnClip (entry) {
        this.#reopenMenu(() => this.clipItemsRadioGroup.find(m => m.entry === entry));
    }

    #showFolderDialog (menuItem) {
        const entry = menuItem.entry;
        const current = entry.getFolder();
        const choices = this.#folderPaths()
            .filter(path => path !== current)
            .map(path => ({
                label: path.split('/').join(' › '),
                action: () => this.#setItemFolder(menuItem, path),
            }));

        this.#folderDialog({
            title: current ? _('Move to another folder') : _('Add to folder'),
            text: '',
            hint: _('New folder name…'),
            choices,
            extraButtons: current
                ? [{ label: _('Remove from folder'), action: () => this.#setItemFolder(menuItem, null) }]
                : [],
            // An empty name changes nothing
            onSave: text => {
                if (ClipboardEntry.cleanFolderPath(text)) this.#setItemFolder(menuItem, text);
            },
            onClose: () => this.#reopenOnClip(entry),
        });
    }

    #showNewFolderDialog (parent) {
        let created = null;
        this.#folderDialog({
            title: _('New folder in "%s"').format(leafOf(parent)),
            text: '',
            hint: _('Folder name…'),
            onSave: text => {
                const name = ClipboardEntry.cleanFolderPath(text);
                if (!name) return;
                created = this.#addFolder(`${parent}/${name}`);
                this.#openFolder(parent);
                this.#showElements();
            },
            onClose: () => this.#reopenMenu(() => this.#folderHeaders.get(created ?? parent)),
        });
    }

    #showRenameFolderDialog (path) {
        let newPath = path;
        const parent = parentOf(path);
        this.#folderDialog({
            title: _('Rename folder'),
            text: leafOf(path),
            hint: _('Folder name…'),
            onSave: text => {
                const name = ClipboardEntry.cleanFolderPath(text);
                if (name) newPath = this.#renameFolder(path, parent ? `${parent}/${name}` : name);
            },
            onClose: () => this.#reopenMenu(() => this.#folderHeaders.get(newPath)),
        });
    }

    #showTagDialog (menuItem) {
        const entry = menuItem.entry;
        const current = entry.getTag();
        this.#folderDialog({
            title: current ? _('Change tag') : _('Add tag'),
            text: current ?? '',
            hint: _('What is this clip?'),
            extraButtons: current
                ? [{ label: _('Remove tag'), action: () => this.#setItemTag(menuItem, null) }]
                : [],
            onSave: text => this.#setItemTag(menuItem, text),
            onClose: () => this.#reopenOnClip(entry),
        });
    }

    // Tagging a clip pins it, since a tagged clip is one worth keeping.
    // Removing the tag leaves it pinned
    #setItemTag (menuItem, tag) {
        if (this._destroyed || !this.clipItemsRadioGroup.includes(menuItem)) return;

        menuItem.entry.setTag(tag);
        if (menuItem.entry.getTag() && !menuItem.entry.isFavorite()) {
            // Recreates the row in the pinned section, tag label included
            this._favoriteToggle(menuItem);
            return;
        }
        this.#updateTagLabel(menuItem);
        this._updateCache();
    }

    // Shows the clip's tag as a chip after its text, or removes the chip
    #updateTagLabel (menuItem) {
        const tag = menuItem.entry.getTag();
        if (!tag) {
            menuItem.tagLabel?.destroy();
            menuItem.tagLabel = null;
            return;
        }
        if (!menuItem.tagLabel) {
            menuItem.tagLabel = new St.Label({
                style_class: 'ci-tag-label',
                y_align: Clutter.ActorAlign.CENTER,
            });
            menuItem.insert_child_above(menuItem.tagLabel, menuItem.label);
        }
        menuItem.tagLabel.set_text(tag);
    }

    #showEditDialog (menuItem) {
        const dialog = new ModalDialog.ModalDialog({ destroyOnClose: true });
        const onDialogClose = () => this.#reopenOnClip(menuItem.entry);

        const scrollView = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: false,
            style: 'min-width: 400px; min-height: 100px; max-height: 400px;',
        });

        const clutterText = new Clutter.Text({
            text: menuItem.entry.getStringValue(),
            editable: true,
            reactive: true,
            single_line_mode: false,
            activatable: false,
            line_wrap: true,

        });

        const white = new Cogl.Color();
        white.init_from_4f(1.0, 1.0, 1.0, 1.0);
        const selectionBlue = new Cogl.Color();
        selectionBlue.init_from_4f(0.39, 0.59, 1.0, 0.71);
        clutterText.color = white;
        clutterText.selection_color = selectionBlue;
        clutterText.selected_text_color = white;

        const textBox = new St.BoxLayout({
            style_class: 'ci-edit-textbox',
            x_expand: true,
            y_expand: true,
            ...boxLayoutOrientation(true),
        });

        // Use the theme's text color, so the text shows in light mode too
        textBox.connect('style-changed', () => {
            clutterText.color = textBox.get_theme_node().get_foreground_color();
        });

        textBox.add_child(clutterText);

        scrollView.add_child(textBox);
        dialog.contentLayout.add_child(scrollView);

        dialog.addButton({
            label: _('Discard'),
            action: () => {
                dialog.close();
                onDialogClose();
            },
            key: Clutter.KEY_Escape,
        });

        dialog.addButton({
            label: _('Save'),
            action: () => {
                const newText = clutterText.get_text();
                menuItem.entry.setText(newText);
                menuItem.clipContents = newText;
                this._setEntryLabel(menuItem);
                this._updateCache();
                if (menuItem.currentlySelected)
                    this.#updateClipboard(menuItem.entry);
                dialog.close();
                onDialogClose();
            },
            default: true,
        });

        this.menu.close();
        dialog.open();
        clutterText.grab_key_focus();
    }

    #closeImagePreview () {
        this.#imagePreviewOverlay?.destroy();
        this.#imagePreviewOverlay = null;
    }

    #clearTimeouts () {
        if (this._imagePreviewTimeout) clearTimeout(this._imagePreviewTimeout);
        if (this._setFocusOnOpenTimeout) clearTimeout(this._setFocusOnOpenTimeout);
        if (this._pastingKeypressTimeout) clearTimeout(this._pastingKeypressTimeout);
        if (this._pastingResetTimeout) clearTimeout(this._pastingResetTimeout);
        if (this._historyClearTimeoutId) clearTimeout(this._historyClearTimeoutId);
        if (this._timerIntervalId) clearInterval(this._timerIntervalId);
        if (this._blinkAnimationTimeout) clearTimeout(this._blinkAnimationTimeout);
    }

    #clearClipboard () {
        this.extension.clipboard.set_text(CLIPBOARD_TYPE, "");
        this.#updateIndicatorContent(null);
    }

    #updateClipboard (entry) {
        this.extension.clipboard.set_content(CLIPBOARD_TYPE, entry.mimetype(), entry.asBytes());
        this.#updateIndicatorContent(entry);
    }

    async #getClipboardContent () {
        const mimetypes = [
            "text/plain;charset=utf-8",
            "UTF8_STRING",
            "text/plain",
            "STRING",
            'image/gif',
            'image/png',
            'image/jpg',
            'image/jpeg',
            'image/webp',
            'image/svg+xml',
            'text/html',
        ];

        for (let type of mimetypes) {
            let result = await new Promise(resolve => this.extension.clipboard.get_content(CLIPBOARD_TYPE, type, (clipBoard, bytes) => {
                if (bytes === null || bytes.get_size() === 0) {
                    resolve(null);
                    return;
                }

                // HACK: workaround for GNOME 2nd+ copy mangling mimetypes https://gitlab.gnome.org/GNOME/gnome-shell/-/issues/8233
                // In theory GNOME or XWayland should auto-convert this back to UTF8_STRING for legacy apps when it's needed https://gitlab.gnome.org/GNOME/gtk/-/merge_requests/5300
                if (type === "UTF8_STRING") {
                    type = "text/plain;charset=utf-8";
                }

                const entry = new ClipboardEntry(type, bytes.get_data(), false);
                if (CACHE_IMAGES && entry.isImage()) {
                    this.registry.writeEntryFile(entry);
                }
                resolve(entry);
            }));

            if (result) {
                if (!CACHE_IMAGES && result.isImage()) {
                    return null;
                }
                else {
                    return result;
                }
            }
        }

        return null;
    }
});
