# Battle.net social domain

Social relationships belong to Battle.net accounts and span the licenses, builds, realms and regions of one installation.

**Battle.net account** — The parent identity that owns friendships, invitations, notes, blocks and a profile.

**Game account** — A separately selectable game license owned by a Battle.net account. Concurrent licenses remain distinct online participants.

**Real ID friendship** — An accepted friendship that permits sharing real names while both accounts have opted into Real ID.

**BattleTag friendship** — An accepted friendship identified by full BattleTags. It does not permit access to real names.

**Active character** — The character currently played by a game account in an authenticated world session.

**Presence** — The current availability and activity of an account or game account, including its active character when one exists. An account's last-online time is recorded when its offline state is first observed by reconciliation or a presence query, not when its session ends.

**Whisper** — A private live message between Battle.net accounts.

**Legacy conversation** — A live group available to 15595 clients, whose participants are selected game accounts. It is not a Legion group feature.

**Social session** — The social participation of one client session or one world session. It owns that session's subscriptions, session blocks and live deliveries, survives temporary social outages, and ends when its client session or world session ends.

**Subscription** — A social session's standing interest in one subject: an account's or game account's presence, its friends list, its block list, or a legacy conversation. It lapses five minutes after it was created or last reconciled, unless it is reconciled again.

**Reconciliation** — Bringing a subscription up to date. The subscriber receives only the difference between the subject's current state and the last state confirmed delivered to it, and the subscription is renewed.

**Session block** — A block made by one social session that lasts only as long as that session. It hides whispers and presence in both directions and counts toward the account's block limit.

**World session lease** — The exclusive, expiring claim a realm process holds on one game account's authenticated world session. Its world identity is the session incarnation (session, generation and realm process). It fences gameplay and social publication; a malformed lease is never live.

**Client session** — The authenticated identity of one BGS client connection: Battle.net account, peer address, authentication proof, client build and at most one selected game account. The peer address is the client's own address, taken from the TCP peer or from a proxy header sent by a trusted proxy network, never the proxy's address; IP bans match it. It expires five minutes after last use. Its build decides which game accounts are eligible: 15595 uses Cataclysm licenses and 26972 uses Legion licenses.

**Proxy header** — The record a trusted proxy network sends at the start of a client connection, naming the client's own address. A connection from a trusted proxy network without a valid one is closed.

**Trusted proxy network** — An address range of proxies, such as Gcore Edge Proxy's edge servers, that may state a client's address in a proxy header. When client connections arrive through such a proxy, they are accepted only from these ranges.

**Realm-list ticket** — A five-minute ticket that binds one client session and game account to a realm-list view and that build's join rules.

**Realm join ticket** — The 60-second ticket that the realm process claims to open a world session lease.

## Support

Cases are shared with `admin`; Case and Submission are worded as in its glossary. "Ticket" is avoided for cases: in BGS it already names the login, realm-list and realm join tickets.

**Case** — One player problem that staff work on, belonging to a Battle.net account and holding everything said and done about it. _Avoid_: Ticket, issue, request.

**Submission** — Something a player sent that opens or joins a case, such as an in-game help request, a bug or a report about another player. _Avoid_: Ticket, report.

**Timeline** — Everything said and done about a case, in order: each submission, staff reply, staff note, survey answer and change, with who made it and when. _Avoid_: History, thread, conversation.
