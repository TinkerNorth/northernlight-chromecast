/**
 * Every bound on what a peer can make the bridge keep, send or print. They are
 * far above what real senders need, and SECURITY.md states them.
 */

/** Most connections at once, those still in their TLS handshake included. */
export const MAX_CONNECTIONS = 32;

/** Most bytes that may wait for a sender that does not read them. */
export const MAX_SENDER_WAITING_BYTES = 1_048_576;

/**
 * Virtual connections, to the platform and the app together. Every connection
 * has its first of each kind, however many others ask. These two numbers bound
 * what it asks for beyond them: 8 for one connection, 32 * 2 + 64 = 128 in all.
 * An id is at most MAX_ID_LENGTH characters, so they take below 128 KiB.
 */
export const MAX_EXTRA_PEERS = 64;
export const MAX_EXTRA_PEERS_PER_CONNECTION = 6;

/**
 * Launches that wait for the app to open, by the same rule: one for every
 * connection, 8 for one connection and 32 + 64 = 96 in all, below 128 KiB.
 */
export const MAX_EXTRA_LAUNCHES = 64;
export const MAX_EXTRA_LAUNCHES_PER_CONNECTION = 7;

/**
 * Longest source id, destination id or namespace. Its characters are printable
 * ASCII without the space, which is all that senders are known to use: Chrome
 * sends sender-0 and sender-<number>, the Android SDK gms_cast_mrp-<number>,
 * and Tr@n$p0rt has been seen on heartbeats.
 */
export const MAX_ID_LENGTH = 128;

/** Most apps one availability request is answered for. */
export const MAX_ASKED_APPS = 32;

/**
 * Bytes that senders may have waiting for the page, in all. Past it the
 * connection with the most of them is dropped, and its messages with it.
 */
export const MAX_PAGE_WAITING_BYTES = 1_048_576;

/**
 * Bytes that may wait for the page at all. A page that lets them fill up is
 * closed. No sender can cause that: beyond the bytes above, all that waits is
 * one list of the senders that are left, never two (see pageQueue.ts), ready
 * and shutdown once each, one message half written and the socket's own buffer.
 *
 * A string written into JSON is at most twice as long as before, if it is an id
 * (printable ASCII) or is JSON itself. Two bytes for one is what a quote, a
 * backslash, a line break and a tab take. The control characters that take six
 * have no place in JSON, and a text that is not UTF-8 is dropped before.
 *
 * The list names at most 32 + 64 = 96 senders. An entry is
 * connection-<number>:<id> with two quotes and a comma, 27 + 1 + 2 * 128 + 3 =
 * 287 bytes. That is 27,552 bytes, below 28 KiB with the message around them.
 *
 * A message holds a sender's text as it came, its id and its namespace, which
 * arrived in one frame of at most 65,536 bytes (frames.ts). Twice that, 28 for
 * the connection and a colon before the id, 57 for the JSON around them and 10
 * for the head of the WebSocket frame are 131,167 bytes, below 129 KiB. The
 * socket takes none once 64 KiB wait in it.
 *
 * Together that is below 1,048,576 + 222 KiB, out of 2 MiB.
 */
export const MAX_PAGE_WAITING_BYTES_IN_ALL = 2_097_152;

/**
 * Log lines about one kind of event in any second; the rest is counted. The
 * second number is for what ordinary use causes too, such as connections.
 */
export const MAX_LINES_A_SECOND = 1;
export const MAX_ORDINARY_LINES_A_SECOND = 10;

/** Longest piece of an id a log line repeats, before its escapes. */
export const MAX_LOGGED_ID_LENGTH = 48;

/** Longest line, with its escapes and the mark that it was cut. */
export const MAX_LOG_LINE_LENGTH = 500;
