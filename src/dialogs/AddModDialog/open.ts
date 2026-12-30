import {t} from "i18next";
import {listenEvent} from "@/events";
import {emitTo} from "@tauri-apps/api/event";
import {WebviewWindow} from "@tauri-apps/api/webviewWindow";
import {ClipboardApi} from "@/apis/ClipboardApi.ts";
import {AddModType} from "@/dialogs/AddModDialog/index.tsx";
import {StorageAPI} from "@/storage";
import {frontendRouteUrl} from "@/utils/FrontendUpdateRuntime.ts";
import {parseModLink, splitModLinks} from "@/utils/ModLinks";

let windowInstance: WebviewWindow | undefined;

export async function openWindow(addModType = AddModType.LOCAL, groupId = 0, text = ""): Promise<void> {
    const initData = {text, groupId, addModType};
    if (windowInstance) {
        await emitTo(windowInstance.label, "add-mod-dialog-init-data", initData);
        await windowInstance.show();
        return;
    }

    // Only send the initial text once the child is listening. Large batches and clipboard
    // contents don't need to be persisted in localStorage or encoded in the route.
    const unlisten = await listenEvent("add-mod-dialog-ready", () =>
        emitTo("add-mod-dialog", "add-mod-dialog-init-data", initData));
    const dialog = new WebviewWindow("add-mod-dialog", {
        url: frontendRouteUrl("/add_mod_dialog"),
        width: 440,
        height: 600,
        title: t("Add Mod"),
        dragDropEnabled: true,
    });
    windowInstance = dialog;
    const clear = () => {
        unlisten();
        if (windowInstance === dialog) windowInstance = undefined;
    };
    await dialog.once("tauri://error", clear);
    await dialog.once("tauri://destroyed", clear);
}

function onClipboardChange(text: string) {
    // Never overwrite a draft the user is already editing.
    if (windowInstance) return;
    const links = splitModLinks(text);
    // Manager links can contain one-use credentials. Only handle them on explicit paste or OS activation.
    if (!links.length || !links.every(link => /^https:/i.test(link) && parseModLink(link))) return;
    void openWindow(AddModType.ONLINE, 0, links.join("\n"));
}

export async function initClipboardWatcher() {
    const settings = await StorageAPI.getSettings();
    await ClipboardApi.setClipboardWatcher(onClipboardChange, await settings.getClipboardMonitorEnabled());
}
