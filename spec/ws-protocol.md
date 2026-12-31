# QuinceJam WebSocket protocol

How a client talks to the realtime Worker (`qj-rt`): the WebSocket frames, their limits and errors, and the two REST routes that move document bytes. The TypeScript codec is `@quincejam/protocol/frames`. The MessagePack bodies are exported as JSON Schema in `packages/protocol/json-schema/frames.schema.json`, where a byte field carries `"x-msgpack": "bin"`.

## 1. Transport

| Room | URL |
|---|---|
| Board | `GET {rt_url}/v1/boards/{boardId}/ws?ticket=<jwt>` |
| Signaling | `GET {rt_url}/v1/rooms/{roomId}/signal?ticket=<jwt>` |

- Both are WebSocket upgrades. `{rt_url}` and the ticket come from the api `Ticket` object: use its `ws_url` as given, it already contains both.
- A ticket is a short-lived bearer credential. Do not log the URL, and get a new ticket for every connection.
- Protocol messages are binary. The single text message is `ping`, which is answered with the text message `pong` without waking the room. Any other text message is a `BAD_FRAME`.
- The request id of a socket is the `X-QJ-Request-Id` header of the upgrade request, else the query parameter `rid` (browsers cannot set headers on a WebSocket), else one the server generates.

A refused upgrade is a plain HTTP response with the standard error body:

| Status | Code | When |
|---|---|---|
| 400 | `ROOM_MODE_UNSUPPORTED` | The room does not accept the ticket's `mode`. |
| 401 | `TICKET_INVALID`, `TICKET_EXPIRED` | The ticket is missing, bad, expired or for another id. |
| 401 | `REVOKED` | Board only: the ticket was issued no later than the second in which the board last closed all its sockets (section 7). Get a new ticket. |
| 409 | `CONFLICT` | The `cid` is connected under another user. |
| 409 | `ROOM_HOST_TAKEN`, `ROOM_NOT_OPEN` | Signaling only, see section 9. |
| 426 | `BAD_REQUEST` | The request has no `Upgrade: websocket` header. |
| 429 | `ENTITLEMENT_EXCEEDED` | The board has no free editor slot. |

## 2. Frame catalogue

Byte 0 of every binary message is the frame type. The body is everything after it.

| Frame | Byte 0 | Direction | Body |
|---|---|---|---|
| `HELLO` | `0x01` | server to client | byte 1 is the protocol version, then MessagePack `{ seq: number, vv: bin, codec: string, peers: Peer[], cid: string, role: Role, mode: Mode }` |
| `UPDATE` | `0x02` | both | raw engine update bytes |
| `SYNC` | `0x03` | client to server | raw version vector bytes, empty for "I have nothing" |
| `SYNC_REPLY` | `0x04` | server to client | raw engine update bytes, possibly empty |
| `SNAPSHOT_REQ` | `0x05` | client to server | empty |
| `SNAPSHOT` | `0x06` | server to client | raw engine snapshot bytes |
| `PRESENCE` | `0x10` | both | MessagePack `{ cid: string, data: any }`, relayed unchanged |
| `JOIN` | `0x11` | server to client | MessagePack `Peer` |
| `LEAVE` | `0x12` | server to client | MessagePack `{ cid: string }` |
| `SIGNAL` | `0x20` | both, Signaling rooms only | MessagePack `{ kind: "offer" \| "answer" \| "ice" \| "bye", to?: string, from?: string, data: any }` |
| `ERROR` | `0x7f` | server to client | MessagePack error body plus `fatal: boolean`, see section 7 |

- `Peer` is `{ cid: string, uid: string, role: Role, anon: boolean }`.
- `Role` is `"owner"`, `"editor"`, `"commenter"` or `"viewer"`. `Mode` is `"hosted"`, `"e2e"`, `"ephemeral"` or `"peer"`.
- `HELLO` is the first frame on every socket. `HELLO.cid` is the receiver's own client id, and `HELLO.peers` lists the other live sockets of the room, never the receiver.
- A board room can send `HELLO` again on an open socket, to make the client sync anew (section 5). A client handles every `HELLO` the same way and replaces its peer list with `HELLO.peers`.
- `HELLO.codec` names the engine that produced the raw bytes. It is `loro-v1`.
- An accepted `UPDATE` goes to every other socket of the room with its payload byte for byte. It is never echoed to its sender.

## 3. Versioning

The protocol version is `1`, carried in byte 1 of `HELLO`. A client that reads another value closes the socket.

New frame types take new type bytes. Existing MessagePack bodies only gain optional keys, so a receiver ignores keys it does not know.

## 4. MessagePack rules

- Plain MessagePack: maps with string keys, `bin` for bytes.
- No extension types.
- An absent optional key is omitted. It is never sent as `nil`.

## 5. Session

1. The server sends `HELLO`, with its version vector in `vv`.
2. The client answers with `SYNC`, carrying its encoded Loro version vector (`doc.oplogVersion().encode()`). Zero length means "I have nothing".
3. The server replies with `SYNC_REPLY`, the updates the client is missing (possibly a no-op update), or with `SNAPSHOT`, the whole document, when it can no longer compute the difference.
4. Both sides then send `UPDATE` frames as edits happen. `SNAPSHOT_REQ` asks for a full `SNAPSHOT` at any time.

There are no acknowledgements. Clients batch local operations every 50 to 100 ms into one `UPDATE`.

The server persists every 2 seconds, so a crash can lose the last 2 seconds of updates it had already relayed. After every `HELLO` a client that may edit therefore sends `SYNC` and then, if its document holds anything that `HELLO.vv` does not cover, one `UPDATE` with all of it, whoever wrote it (`doc.export({ mode: "update", from })` with the decoded `vv`). Importing an update twice is harmless.

### Resync

An `UPDATE` can depend on changes the server does not have. That happens after an earlier `UPDATE` of the same client was refused (section 6), and after the server lost updates it had not persisted yet. The server cannot apply such an `UPDATE`, so it does not relay or store it. It sends no `ERROR`. It sends the sender a new `HELLO` with its current version vector, and the client starts over at step 2: `SYNC`, then the one `UPDATE` described above. A client sends `SYNC` only in answer to a `HELLO`.

That `UPDATE` can be refused in turn, when the board is still over its size limit. The client then keeps its changes and stops sending edits, because each one would only start another resync.

The server relays `PRESENCE` without decoding or storing it. Receivers must tolerate an undecodable `PRESENCE` and drop it.

## 6. Limits

| Limit | Value | When exceeded |
|---|---|---|
| Frame size | 1,048,576 bytes | close 1009 |
| Rate, per socket | 120 frames per second | close 1008 |
| Editors, ticket `lim.editors` | set by the plan | HTTP 429 `ENTITLEMENT_EXCEEDED` before the upgrade |
| Board size, ticket `lim.bytes` | set by the plan | non-fatal `ERROR` with `ENTITLEMENT_EXCEEDED` for that `UPDATE` |

The size limit is checked on every `UPDATE`, against the stored size plus everything not yet persisted plus the frame. A refused `UPDATE` is neither applied nor relayed. The client's later edits depend on it, so they are answered with a resync (section 5) and not with another `ERROR`.

## 7. Errors

The body of an `ERROR` frame is the standard error body plus `fatal`:

```
{ code: string, message: string, details?: map, feature_key?: string, current?: number, limit?: number, fatal: boolean }
```

`feature_key`, `current` and `limit` appear only with `ENTITLEMENT_EXCEEDED`. With `fatal: false` the socket stays open. With `fatal: true` the server closes it next.

Non-fatal codes:

| Code | When |
|---|---|
| `READ_ONLY` | An `UPDATE` from a role that may not edit. |
| `BAD_FRAME` | A text message other than `ping`, an empty message, an unknown or server-only frame type, or a body that does not decode. |
| `BAD_UPDATE` | An `UPDATE` whose bytes the engine cannot import. |
| `ENTITLEMENT_EXCEEDED` | An `UPDATE` that would exceed the board size limit. |
| `NOT_FOUND` | Signaling only: `SIGNAL.to` names a client that is not connected. |

Fatal codes:

| Code | When | Close code that follows |
|---|---|---|
| `REVOKED` | The socket's ticket no longer stands: the user's access was lowered or removed, or the board was deleted, archived or hidden from its workspace. The user may still have access, possibly in a lower role: ask for a new ticket. | 4401 |
| `INTERNAL` | The server failed while it handled a frame of this socket. | 1011 |

Every other close comes without an `ERROR` frame.

`REVOKED` is not final. When a board is deleted, archived or stops being visible to its workspace, the server closes every socket of the board, also those of users whose access did not change, and refuses every ticket issued up to and including that second. A client MUST then:

1. Wait at least one second after the close. A ticket issued in the same second as the close is refused with HTTP 401 `REVOKED`; a browser reports that only as a failed connection.
2. Ask the api for a new ticket. A refusal there (`NOT_FOUND`, `FORBIDDEN`) is final: the access is gone. Otherwise the new ticket carries the role the user has now, which may be lower (`viewer` on an archived board).
3. Connect with the new ticket, and treat a failed upgrade like step 1: wait, get another ticket, try again, with a growing delay.

Close codes:

| Close code | Meaning |
|---|---|
| 4401 | Access was revoked or the socket is no longer authorized. After `REVOKED`, see section 7 for how to reconnect. |
| 4410 | The Signaling room is closed: its host left, or the server closed the room. |
| 1008 | Too many frames per second. |
| 1009 | A frame was too large. |
| 1011 | Internal error. |
| 1000 | With reason `replaced`: a newer socket of the same client took over. |

## 8. Roles and identity

- `owner` and `editor` may send `UPDATE`. Every role may send `SYNC`, `SNAPSHOT_REQ` and `PRESENCE`.
- `cid` identifies one client, `uid` one user. Both come from the ticket.
- A new socket with the same `cid` and the same user replaces the old one, which is closed with 1000 `replaced`. The other clients see no `LEAVE`, and no second editor slot is taken. The same `cid` under another user is refused with `CONFLICT`.
- The other clients do get a second `JOIN` for the replaced `cid`, which they already list. A client therefore keeps its peers by `cid`: a `JOIN` adds the peer or overwrites the entry it has.
- `LEAVE` can arrive more than once for one `cid`, and for a `cid` the client does not list. A client removes the peer if it has one and ignores the frame otherwise.

## 9. Signaling rooms

A Signaling room passes connection setup between peers and stores nothing. Its ticket has `mode: "peer"`. The role `owner` is the host and `editor` is a guest.

- A guest that arrives without a connected host is refused with `ROOM_NOT_OPEN`. A second host is refused with `ROOM_HOST_TAKEN`.
- `HELLO` there has `seq: 0`, an empty `vv` and `codec: "loro-v1"`.
- `SIGNAL` is the only frame a client may send. Any other is a `BAD_FRAME`.
- With `to`, a `SIGNAL` goes to that client. Without `to`, it goes from a guest to the host, and from the host to every guest.
- The server always sets `from` to the sender's `cid` and overwrites any value the sender put there.
- When the host leaves, every guest is closed with 4410.
- The server can close a room itself. Every socket in it, the host's too, is then closed with 4410, and the close reason says why.

## 10. REST on rt

`GET /v1/boards/{boardId}/snapshot` returns the current document as `application/octet-stream`. The ticket is sent as `Authorization: Bearer <ticket>` or as the query parameter `ticket`.

`POST /v1/boards/{boardId}/updates` applies one update without a WebSocket. The ticket is sent the same way and the request body is the raw update bytes, at most 1,048,576 of them. The answer is 202 with `{ "accepted": true }`, or the standard error:

| Status | Code | When |
|---|---|---|
| 400 | `BAD_UPDATE` | The engine cannot import the bytes. |
| 401 | `TICKET_INVALID`, `TICKET_EXPIRED`, `REVOKED` | As for an upgrade. |
| 403 | `READ_ONLY` | The role may not edit. The body is not read. |
| 409 | `CONFLICT` | The update depends on changes the server does not have. Nothing of it is applied, relayed or stored. |
| 413 | `PAYLOAD_TOO_LARGE` | The body is larger than one frame. A body sent without `Content-Length` is read up to that size and no further. |
| 429 | `ENTITLEMENT_EXCEEDED` | The update would exceed the board size limit. |

After a 409 the caller reads the snapshot and posts one update with everything the server lacks, as a WebSocket client does after `HELLO`.
