/**
 * Session Management for Cloud Code
 *
 * Handles session ID derivation for prompt caching continuity and concurrent conversations.
 * Session IDs are derived from the conversation signature so that:
 * 1. Successive turns within the same conversation reuse the same sessionId (prompt cache hits).
 * 2. Independent conversations and subagents get isolated sessionIds, allowing Google Cloud Code
 *    backend to process them fully in parallel without serialization or lock contention.
 *
 * Collision avoidance: hashing only the first message + a system snippet made
 * independent conversations that open the same way ("hi", same system prompt)
 * share a sessionId. Instead each stored session keeps hashes of the
 * conversation's messages, and a request reuses a session only when one
 * message list is a prefix of the other (same conversation, later turn or
 * retry). Two conversations that start identically but diverge - different
 * assistant reply, different second user message, different tool result -
 * therefore split into separate sessions as soon as they diverge, while a
 * single conversation keeps its sessionId across turns. (Two requests that
 * are still byte-identical are indistinguishable by construction and share.)
 */

import crypto from 'crypto';

// Runtime storage for session IDs (per conversation).
// Key: entryId, Value: { sessionId, bucketKey, messageHashes }
// Map insertion order doubles as LRU order: hits are re-inserted at the end.
const runtimeSessionStore = new Map();
// bucketKey (`${email}:${systemHash}:${firstMessageHash}`) -> Set<entryId>
const bucketIndex = new Map();
const MAX_SESSIONS = 500;
// Cap stored per-message hashes; divergence virtually always happens early,
// and a stored 64-message prefix still prefix-matches longer conversations.
const MAX_TRACKED_MESSAGES = 64;

let nextEntryId = 1;

function hashString(value) {
    return crypto.createHash('sha256').update(value).digest('hex').substring(0, 24);
}

function stableStringify(value) {
    try {
        // Strip cache_control: clients move the prompt-cache breakpoint
        // between turns, which would otherwise change earlier messages'
        // hashes and break prefix matching for the same conversation.
        return JSON.stringify(value, (key, val) => (key === 'cache_control' ? undefined : val)) ?? '';
    } catch {
        return String(value ?? '');
    }
}

/**
 * Fingerprint a request: full system prompt hash + per-message hashes.
 * Returns null when there is nothing stable to key on (no messages and no
 * system prompt), in which case the caller gets a fresh random sessionId.
 */
function fingerprintRequest(anthropicRequest, accountEmail) {
    const messages = Array.isArray(anthropicRequest?.messages)
        ? anthropicRequest.messages
        : [];
    const system = anthropicRequest?.system;
    const systemText = typeof system === 'string'
        ? system
        : (system ? stableStringify(system) : '');

    if (messages.length === 0 && !systemText) {
        return null;
    }

    // Hash the FULL system prompt (not a 120-char snippet) so subagents whose
    // instructions diverge later in the prompt don't collide. Trade-off: if a
    // client mutates its system prompt mid-conversation, that conversation
    // starts a new session (a prompt-cache miss, not a correctness issue).
    const systemHash = hashString(systemText);
    const messageHashes = messages
        .slice(0, MAX_TRACKED_MESSAGES)
        .map((message) => hashString(stableStringify(message)));

    const bucketKey = `${accountEmail || 'default'}:${systemHash}:${messageHashes[0] || 'no-messages'}`;
    return { bucketKey, messageHashes };
}

/**
 * True when one hash list is a prefix of the other, i.e. the shorter
 * conversation can be an earlier turn (or a retry) of the longer one.
 */
function isPrefixMatch(a, b) {
    const len = Math.min(a.length, b.length);
    for (let i = 0; i < len; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

function removeEntry(entryId) {
    const entry = runtimeSessionStore.get(entryId);
    if (!entry) return;
    runtimeSessionStore.delete(entryId);
    const bucket = bucketIndex.get(entry.bucketKey);
    if (bucket) {
        bucket.delete(entryId);
        if (bucket.size === 0) bucketIndex.delete(entry.bucketKey);
    }
}

function touchEntry(entryId, entry) {
    // Refresh LRU position: re-insert at the end of the Map.
    runtimeSessionStore.delete(entryId);
    runtimeSessionStore.set(entryId, entry);
}

/**
 * Get or create a session ID for the given conversation & account.
 *
 * @param {Object} anthropicRequest - The Anthropic-format request
 * @param {string} accountEmail - The account email to scope the session ID
 * @returns {string} A stable session ID string matching binary format
 */
export function deriveSessionId(anthropicRequest, accountEmail) {
    const fingerprint = fingerprintRequest(anthropicRequest, accountEmail);

    if (!fingerprint) {
        return generateBinaryStyleId();
    }

    const { bucketKey, messageHashes } = fingerprint;
    const bucket = bucketIndex.get(bucketKey);

    if (bucket) {
        // Prefer the longest stored conversation that still prefix-matches:
        // it is the most specific continuation of this request.
        let bestId = null;
        let bestEntry = null;
        for (const entryId of bucket) {
            const entry = runtimeSessionStore.get(entryId);
            if (!entry) continue;
            if (!isPrefixMatch(entry.messageHashes, messageHashes)) continue;
            if (!bestEntry || entry.messageHashes.length > bestEntry.messageHashes.length) {
                bestId = entryId;
                bestEntry = entry;
            }
        }
        if (bestEntry) {
            // Extend the tracked history (never shrink it: a retry of an
            // earlier turn must not erase the divergence record).
            if (messageHashes.length > bestEntry.messageHashes.length) {
                bestEntry.messageHashes = messageHashes;
            }
            touchEntry(bestId, bestEntry);
            return bestEntry.sessionId;
        }
    }

    const newSessionId = generateBinaryStyleId();
    const entryId = nextEntryId++;

    // Prevent memory leaks in long-running proxy: evict least-recently-used.
    while (runtimeSessionStore.size >= MAX_SESSIONS) {
        const oldestId = runtimeSessionStore.keys().next().value;
        if (oldestId === undefined) break;
        removeEntry(oldestId);
    }

    runtimeSessionStore.set(entryId, {
        sessionId: newSessionId,
        bucketKey,
        messageHashes
    });
    if (!bucketIndex.has(bucketKey)) bucketIndex.set(bucketKey, new Set());
    bucketIndex.get(bucketKey).add(entryId);

    return newSessionId;
}

/**
 * Generate a Session ID using the binary's exact logic.
 * logic: `rs() + Date.now()` where `rs()` is randomUUID
 */
function generateBinaryStyleId() {
    return crypto.randomUUID() + Date.now().toString();
}

/**
 * Clears all session IDs (e.g. useful for testing or explicit reset)
 */
export function clearSessionStore() {
    runtimeSessionStore.clear();
    bucketIndex.clear();
}
