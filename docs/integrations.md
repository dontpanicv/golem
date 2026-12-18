# Integrations

People connect integrations in Settings. A new account is private, for the person's own turns; the **Private** switch
on it shares it with the turns of every member. A person can connect more than one account of an integration, such as a work and a personal
Google account. Agents name the account with the `account` argument of each tool, and `<integration>_accounts` lists
the accounts. Agents draft mail and messages, and send them as you only after you allow each one: the chat shows
what they send, and you get a notification. The person who added the account allows it, also for the turn of another
member. A routine's script cannot send.

Settings shows the steps that set up each integration: click ⓘ on it. The steps are the `guide` of its connector, in
`src/integrations/`.

Google, Netatmo, and Tesla need an OAuth client of your own, which the server's owner (the first of `allowed_emails`)
sets with **Client** on the integration; the next sign-in uses it at once. Until then, only the owner sees it. Google
also needs `gog` on the Golem machine, WhatsApp `wacli`, and Tesla `tesla-control`, in the `PATH` of
the Golem service; install them, for example with `brew install gogcli` and `brew install
openclaw/tap/wacli`, and for Tesla see below. Then click **Reload** on Configuration in Settings. Golem
does not show these integrations without them.

The sign-in pages of Google, Netatmo, Rohlík, Plaud, and T3 Code end at `https://localhost/golem-sign-in?code=…`, and Tesla's,
which refuses localhost, at `/golem-sign-in?code=…` on Golem's own address. Nothing answers at that address, so the browser shows an
error page. Copy the address from the address bar and paste it into Golem.

## Google: Gmail, Calendar, and Drive

Golem calls Google's APIs through [gog](https://github.com/openclaw/gogcli), with the access token of each sign-in,
which Golem renews with its refresh token. One client serves all accounts: personal and Google Workspace ones, of every
person. Google shows that it has not verified the app; an app that is not verified can have up to 100 users.

Agents search and read mail, save its attachments to the chat's topic, make drafts, and send mail or one of your drafts after you allow it, with files of the
workspace attached; gog blocks sending in every other tool. For a draft, the approval shows the draft as it is in
Gmail, and Golem sends nothing when the draft changed after you allowed it. Agents use only these tools for mail, never a mail app on a machine. They read calendars, find free time, and create, change, and delete events; the guests get an email about it only when the agent asks for it and you allow it.
They search Drive, read Docs and Sheets, create Docs, and change only the Docs that they created. They upload files of
the workspace to Drive and share the files that they uploaded or created, with anyone who has the link, a person, or a
domain; Google sends no invitation email.

## WhatsApp

Golem links your number as a device, as WhatsApp Web does, through [wacli](https://github.com/openclaw/wacli). This is
not WhatsApp's own API, and WhatsApp can ban a number that uses it.

Your phone sends Golem the newest messages of each chat, often only some days, and Golem keeps a copy of every new
message while it runs. The copy and the device's keys are in `data/integrations/<credential-id>/`. Agents read chats and
messages, search them, find contacts, and save the picture, video, audio, or document of a message to the chat's
topic; when WhatsApp no longer keeps it, your phone sends it again if it is online. For older messages, ask an agent to load them: it asks your phone, which must
be online, for up to 5000 older messages of a chat at a time. They send a text message or a file of the workspace after you allow it, or make a
`wa.me` link that opens WhatsApp with the text, which you send. Deleting the credential removes the device from your number.

## X

Golem reads your X account through [Rettiwt-API](https://github.com/Rishikant181/Rettiwt-API), with a key made from the
cookies of your X session. This is not X's paid API, and X can limit or ban an account that uses it. The key gives the
same access as your login, so keep it secret, as Golem does. It works for about five years, or until you sign out of
that session or change your password.

Agents read your bookmarks, newest first, and posts with their replies and chats. They do not post, like, or change
bookmarks.

## Instagram

Golem reads your Instagram account through Instagram's own web API, with the `sessionid` cookie of your Instagram
session. Instagram has no API for saved posts, and it can lock or ban an account that uses this one. The cookie gives
the same access as your login, so keep it secret, as Golem does. Golem also sends the `ds_user_id` cookie, which
Instagram needs; it is the number at the start of `sessionid`.

Agents read all the posts and reels that you saved, newest first, with the ids of their collections, and the posts of
one collection: the caption, the author, the place, and the pictures and videos. Instagram's web API gives no list of
collections with their names. Agents do not save, like, or post. Instagram watches for many calls: read a large
backlog in small steps.

## Home Assistant

Golem controls your home through the REST API of Home Assistant, with a long-lived access token of a Home Assistant
user. The user must be an administrator, because Home Assistant renders templates only for administrators.

Agents read the states and history of entities, render templates, for example to find the entities of an area, and
call services, such as turning on a light or setting a thermostat. They do not call `notify` services.

## T3 Code

Agents use the MCP server of the person's own T3 Code: they list its projects, start a thread in a project, or in a new
worktree of it, with a task, and read, answer, wait for, or stop its chats. Golem gets only these tools; the others
serve an agent inside a T3 Code thread.

In Settings, **Connect** asks for the address of the T3 Code server, such as `http://my-mac:3774`. Golem and the
browser of the sign-in must both reach that address, because T3 Code gives tokens only for the address that the
sign-in used. On T3 Code's page, the person chooses the access of Golem's threads, from read-only to full access, and
approves with their T3 Code session or with a pairing code from `t3 pair`. A thread that Golem starts runs with at
most that access. T3 Code gives no refresh token: after 30 days, connect it again.

## Netatmo

Agents read the weather stations of the person's Netatmo account through Netatmo's API: the current values of each
module, indoor and outdoor, and their history. They change nothing. Netatmo gives tokens only to an app that someone
made at dev.netatmo.com, with the redirect URI `https://localhost/golem-sign-in`; the server's owner pastes its client
ID and client secret with **Client**, and each person then clicks **Connect**.

## Salus

Agents read Salus iT500 thermostats, such as the RT310i, and set their target temperature. Salus closed
salus-it500.com in October 2026, so Golem uses the cloud API of Salus's apps, which is not public; Salus can change it.
The person types the email and password of the RT310i app; Golem signs in at once, and keeps the email and the MD5 of
the password, which is what Salus's API takes. Salus removes special characters from a new password without a word, so
Golem tries a refused password again without them.

## Tesla

Agents read only Tesla's server-side state and `vehicle_data_cached`. Neither the keeper nor a read tool calls
live `vehicle_data`, even when the car is online. Read paths have a strict allowlist. There is no wake option on
`tesla_vehicle` and no live fallback after a missing, unsupported or failed cache. Cache data can be hours old,
missing fields, or unavailable; every data block keeps its timestamp and freshness. A cached online state never
overrides the current server-side state.

Every control command waits for the person's approval because it can wake the car and prevent sleep. This includes
climate, charging, locks, windows and Sentry, not only unlocking and opening. A routine's script cannot send these
commands. Waking and signed commands exist only on this explicit, approved control path.

Cars since late 2023 take only commands that are signed with a key that the person added in the Tesla app. Golem
makes its key once, in `data/integrations/tesla/`, and serves its public key at
`/.well-known/appspecific/com.tesla.3p.public-key.pem`, where Tesla reads it. So Golem's `base_url` must be an https
address on the internet, which is the domain of the Tesla app. Golem signs commands with Tesla's
[tesla-control](https://github.com/teslamotors/vehicle-command). Its module cannot be installed with `go install`, so
build it from the repository:

```sh
git clone https://github.com/teslamotors/vehicle-command && cd vehicle-command
go build -o /opt/homebrew/bin/tesla-control ./cmd/tesla-control
```

The existing keeper checks each account every 30 minutes, or every 5 minutes when a recent cache measurement shows
charging. Both paths use only state and cache. It appends state and battery observations to the credential's local
history. Cache errors are not sleep, and repeated timestamps are not new battery measurements. No poll contacts the
car, so the data can have gaps. The charge log accepts only new, recent, timestamped cache samples with session
energy; missing electrical fields make wall energy null, never a zero estimate. A stale Charging value does not
keep the 5-minute schedule active. An unclosed session is only the last observed session, not a live confirmation.
See `tesla_history` in `docs/api.md` and the retention rules in `docs/data.md`.

Tesla bills each call to the Fleet API, after a free credit each month: in 2026, about $10, which covers the log and
some commands each day for one car. Tesla shows the use on developer.tesla.com.
