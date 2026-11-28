/*
 * Vencord, a Discord client mod
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import { definePluginSettings } from "@api/Settings";
import definePlugin, { OptionType } from "@utils/types";
import { User } from "@vencord/discord-types";
import { findStoreLazy } from "@webpack";
import { ChannelMemberStore, Menu, PresenceStore, RelationshipStore } from "@webpack/common";

const NowPlayingStore = findStoreLazy("NowPlayingStore");
const NowPlayingViewStore = findStoreLazy("NowPlayingViewStore");
const OnlineFriendsStore = findStoreLazy("OnlineFriendsStore");

const settings = definePluginSettings({
    users: {
        type: OptionType.STRING,
        description: "User IDs whose status, activities and platform indicators are hidden (comma or space separated). You can also right-click a user → Delete Status.",
        default: "",
        onChange: refresh
    }
});

let targets = new Set<string>();
let targetsVersion = 0;

function parseTargets() {
    targets = new Set(settings.store.users.split(/[\s,]+/).filter(Boolean));
    targetsVersion++;
}

function setTarget(id: string, on: boolean) {
    parseTargets();
    if (on) targets.add(id); else targets.delete(id);
    settings.store.users = [...targets].join(", ");
    // onChange doesn't fire for programmatic writes
    refresh();
}

const isTarget = (id: unknown) => typeof id === "string" && targets.has(id);

// ---- store overrides ------------------------------------------------------

type Restore = () => void;
let restorers: Restore[] = [];

function wrap(store: any, key: string, make: (orig: (...args: any[]) => any) => (...args: any[]) => any) {
    const orig = store[key];
    if (typeof orig !== "function") return;
    const had = Object.prototype.hasOwnProperty.call(store, key);
    store[key] = make(orig.bind(store));
    restorers.push(() => {
        if (had) store[key] = orig;
        else delete store[key];
    });
}

function wrapGetter(store: any, key: string, map: (value: any) => any) {
    let proto = Object.getPrototypeOf(store);
    let desc: PropertyDescriptor | undefined;
    while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, key))) proto = Object.getPrototypeOf(proto);
    if (!desc?.get) return;
    const get = desc.get;
    Object.defineProperty(store, key, { configurable: true, get: () => map(get.call(store)) });
    restorers.push(() => delete store[key]);
}

function withoutTargetKeys<T extends Record<string, any>>(obj: T): T {
    if (!obj || !targets.size || !Object.keys(obj).some(isTarget)) return obj;
    return Object.fromEntries(Object.entries(obj).filter(([k]) => !isTarget(k))) as T;
}

function patchPresenceStore() {
    const P = PresenceStore as any;
    const userFn = (key: string, hidden: () => any) =>
        wrap(P, key, orig => (userId, ...rest) => isTarget(userId) ? hidden() : orig(userId, ...rest));

    userFn("getStatus", () => "offline");
    userFn("getActivities", () => []);
    userFn("getUnfilteredActivities", () => []);
    userFn("getHiddenActivities", () => []);
    userFn("getPrimaryActivity", () => null);
    userFn("getApplicationActivity", () => null);
    userFn("findActivity", () => undefined);
    userFn("getActivityMetadata", () => undefined);
    userFn("getClientStatus", () => ({}));
    userFn("isMobileOnline", () => false);
    userFn("isVROnline", () => false);

    wrap(P, "getUserIds", orig => () => orig().filter((id: string) => !isTarget(id)));
    wrap(P, "getAllApplicationActivities", orig => (...args) =>
        orig(...args).filter((a: { userId: string; }) => !isTarget(a.userId)));
}

function patchActiveNow() {
    // Active Now sidebar / Activity tab
    wrapGetter(NowPlayingViewStore, "nowPlayingCards", (cards: any[]) => {
        if (!Array.isArray(cards) || !targets.size) return cards;
        return cards.flatMap(card => {
            const party = card?.party;
            if (!party?.partiedMembers?.some((u: User) => isTarget(u?.id))) return [card];
            const partiedMembers = party.partiedMembers.filter((u: User) => !isTarget(u?.id));
            if (!partiedMembers.length) return [];
            return [{
                ...card,
                party: {
                    ...party,
                    partiedMembers,
                    priorityMembers: party.priorityMembers?.filter((m: { user: User; }) => !isTarget(m?.user?.id))
                }
            }];
        });
    });

    wrapGetter(NowPlayingStore, "usersPlaying", withoutTargetKeys);
    wrapGetter(NowPlayingStore, "games", games => {
        if (!games || !targets.size) return games;
        return Object.fromEntries(Object.entries(games).map(([gameId, users]) => [gameId, withoutTargetKeys(users as any)]));
    });
    wrap(NowPlayingStore, "getNowPlaying", orig => gameId => withoutTargetKeys(orig(gameId)));
    wrap(NowPlayingStore, "getUserGame", orig => userId => isTarget(userId) ? undefined : orig(userId));
}

function patchOnlineFriendCount() {
    const realStatus = Object.getPrototypeOf(PresenceStore).getStatus;
    wrap(OnlineFriendsStore, "getOnlineFriendCount", orig => () => {
        let hidden = 0;
        for (const id of targets)
            if (RelationshipStore.isFriend(id) && realStatus.call(PresenceStore, id) !== "offline") hidden++;
        return Math.max(0, orig() - hidden);
    });
}

// ---- guild member list ---------------------------------------------------
// The server groups members by hoisted role / Online, so a hidden user still sits in
// their online group. Rebuild the list: pull them out, file them under Offline (or drop
// them in large guilds, which have no Offline group), and fix up the group counts.

type Row = { type: "GROUP"; id: string; count: number; index: number; } | { type: "MEMBER"; userId: string; [k: string]: any; } | null;
interface MemberList { groups: { id: string; count: number; index: number; }[]; rows: Row[]; }

const memberName = (r: any) => String(r?.nick ?? r?.user?.globalName ?? r?.user?.username ?? "").toLowerCase();

function asOffline(row: any) {
    return { ...row, status: "offline", activities: [], applicationStream: null, isMobileOnline: false, isVROnline: false };
}

function regroup(list: MemberList): MemberList {
    const { groups, rows } = list;
    const moved: any[] = [];
    const segments = groups.map(g => {
        const members = rows.slice(g.index + 1, g.index + 1 + g.count);
        if (g.id === "offline") return { g, members };
        return {
            g, members: members.filter(r => {
                if (r?.type !== "MEMBER" || !isTarget(r.userId)) return true;
                moved.push(asOffline(r));
                return false;
            })
        };
    });
    if (!moved.length) return list;

    const offline = segments.find(s => s.g.id === "offline");
    if (offline) {
        offline.members = [...offline.members];
        for (const row of moved) {
            const name = memberName(row);
            // unloaded rows are null; only compare against the ones we can see
            let at = offline.members.findIndex(r => r?.type === "MEMBER" && memberName(r).localeCompare(name) > 0);
            if (at === -1) at = offline.members.length;
            offline.members.splice(at, 0, row);
        }
    }

    const newGroups: MemberList["groups"] = [];
    const newRows: Row[] = [];
    for (const { g, members } of segments) {
        if (!members.length) continue;
        const group = { ...g, count: members.length, index: newRows.length };
        newGroups.push(group);
        newRows.push({ ...(rows[g.index] as any), count: members.length, index: group.index }, ...members);
    }
    return { groups: newGroups, rows: newRows };
}

const regroupCache = new WeakMap<object, { version: unknown; tv: number; out: MemberList; }>();

function regroupCached(list: MemberList & { version?: unknown; }): MemberList {
    if (!targets.size || !Array.isArray(list?.rows) || !Array.isArray(list.groups)) return list;
    const hit = regroupCache.get(list.rows);
    if (hit && hit.version === list.version && hit.tv === targetsVersion) return hit.out;
    const out = regroup(list);
    regroupCache.set(list.rows, { version: list.version, tv: targetsVersion, out });
    return out;
}

function patchMemberList() {
    wrap(ChannelMemberStore, "getProps", orig => (...args) => {
        const props = orig(...args);
        const { groups, rows } = regroupCached(props);
        return groups === props.groups ? props : { ...props, groups, rows };
    });
    // getRows reads the same list as getProps; route it through the regrouped one
    wrap(ChannelMemberStore, "getRows", () => (...args) => (ChannelMemberStore as any).getProps(...args).rows);
}

function refresh() {
    parseTargets();
    for (const store of [PresenceStore, NowPlayingStore, NowPlayingViewStore, OnlineFriendsStore, ChannelMemberStore] as any[])
        store?.emitChange?.();
}

// ---- context menu ---------------------------------------------------------

const userContextPatch: NavContextMenuPatchCallback = (children, { user }: { user?: User; }) => {
    if (!user) return;
    const on = targets.has(user.id);
    children.push(
        <Menu.MenuCheckboxItem
            id="vc-status-delete"
            label="Delete Status"
            checked={on}
            action={() => setTarget(user.id, !on)}
        />
    );
};

export default definePlugin({
    name: "StatusDelete",
    description: "Completely hides the online status, activities (games, Spotify, custom status) and platform indicators of chosen users, so they always appear offline to you",
    authors: [{ name: "lain", id: 0n }],
    settings,

    contextMenus: {
        "user-context": userContextPatch
    },

    start() {
        parseTargets();
        patchPresenceStore();
        patchActiveNow();
        patchOnlineFriendCount();
        patchMemberList();
        refresh();
    },

    stop() {
        for (const restore of restorers.reverse()) restore();
        restorers = [];
        targets = new Set();
        refresh();
    }
});
