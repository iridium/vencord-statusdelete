# StatusDelete

> [!NOTE]
> This plugin was written by an LLM (Claude), directed and tested by a human.

A Vencord user plugin that makes chosen users always look offline to you. Their status, activities (games, Spotify, custom status) and platform indicators are hidden everywhere in the client.

The change is client-side only. They can't tell, and other people still see their real status.

## What gets hidden

- **Presence:** status dot, activities, rich presence, and mobile/VR/desktop indicators on profiles, DMs, the friends list, and everywhere else that reads `PresenceStore`
- **Server member list:** the user is moved out of their role or Online group and into Offline in alphabetical order, and the group counts are adjusted. Large servers have no Offline group, so there the user is simply left out of the list.
- **Active Now / Activity tab:** their cards are removed, and they're dropped from shared party cards.
- **Online friend count:** they aren't counted.

## Install

```bash
cd /path/to/Vencord
git clone https://github.com/iridium/vencord-statusdelete src/userplugins/statusDelete
pnpm build
```

In Vesktop: Settings → Vesktop Settings → Developer Options → Vencord Location, pick `Vencord/dist`, restart Vesktop, then enable **StatusDelete**.

## Usage

- Right-click a user → **Delete Status** to toggle them.
- Or edit the user ID list in the plugin's settings (comma or space separated).

Changes apply immediately, without a restart.

## How it works

- `PresenceStore` getters (`getStatus`, `getActivities`, `getClientStatus`, …) are wrapped to return offline / empty values for target users.
- `NowPlayingStore`, `NowPlayingViewStore` and `OnlineFriendsStore` are wrapped to filter them out.
- The server groups the member list, so `ChannelMemberStore.getProps` is wrapped to regroup its rows: target members are pulled out of their group, marked offline, and inserted into Offline. Results are cached per list version.
- Disabling the plugin restores every wrapped method.

## License

GPL-3.0-or-later
