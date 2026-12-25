// Transaction ID Service
// Implements: https://spec.matrix.org/v1.12/client-server-api/#transaction-identifiers
//
// Transaction IDs ensure idempotency for PUT requests. If a client sends
// the same request twice with the same txnId, the server returns the
// cached response instead of processing again.
//
// This is critical for:
// - Sending messages (PUT /rooms/:roomId/send/:eventType/:txnId)
// - To-device messages (PUT /sendToDevice/:eventType/:txnId)
// - State events (PUT /rooms/:roomId/state/:eventType/:stateKey)
// - Redactions (PUT /rooms/:roomId/redact/:eventId/:txnId)

// Types used locally

export interface TransactionResult {
  eventId?: string;
  response?: any;
}

/**
 * Namespace room send transaction IDs so they cannot collide with
 * `/sendToDevice` rows that store the raw client txnId.
 */
export function roomSendTransactionId(
  roomId: string,
  eventType: string,
  txnId: string
): string {
  return `room.send:${roomId}:${eventType}:${txnId}`;
}

/**
 * Namespace room redaction transaction IDs separately from send and to-device.
 */
export function roomRedactTransactionId(
  roomId: string,
  targetEventId: string,
  txnId: string
): string {
  return `room.redact:${roomId}:${targetEventId}:${txnId}`;
}

/**
 * Check if a transaction has already been processed
 * Returns the cached result if found, null otherwise
 */
export async function getTransaction(
  db: D1Database,
  userId: string,
  txnId: string
): Promise<TransactionResult | null> {
  const result = await db.prepare(`
    SELECT event_id, response FROM transaction_ids
    WHERE user_id = ? AND txn_id = ?
  `).bind(userId, txnId).first<{
    event_id: string | null;
    response: string | null;
  }>();

  if (!result) {
    return null;
  }

  return {
    eventId: result.event_id || undefined,
    response: result.response ? JSON.parse(result.response) : undefined,
  };
}

/**
 * Store a transaction result for idempotency
 */
export async function storeTransaction(
  db: D1Database,
  userId: string,
  txnId: string,
  eventId?: string,
  response?: any
): Promise<void> {
  await db.prepare(`
    INSERT INTO transaction_ids (user_id, txn_id, event_id, response)
    VALUES (?, ?, ?, ?)
    ON CONFLICT (user_id, txn_id) DO UPDATE SET
      event_id = COALESCE(excluded.event_id, transaction_ids.event_id),
      response = COALESCE(excluded.response, transaction_ids.response)
  `).bind(
    userId,
    txnId,
    eventId || null,
    response ? JSON.stringify(response) : null
  ).run();
}

const TRANSACTION_WAIT_TIMEOUT_MS = 5_000;
const TRANSACTION_WAIT_POLL_MS = 10;

function isCompletedTransaction(txn: TransactionResult | null): txn is TransactionResult {
  return !!txn && (txn.eventId !== undefined || txn.response !== undefined);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Return a completed transaction result, ignoring in-flight claims.
 */
export async function getCompletedTransaction(
  db: D1Database,
  userId: string,
  txnId: string
): Promise<TransactionResult | null> {
  const existing = await getTransaction(db, userId, txnId);
  return isCompletedTransaction(existing) ? existing : null;
}

/**
 * Atomically reserve a transaction ID. Returns true when this caller won
 * the insert; false when another request already holds or completed it.
 */
export async function claimTransaction(
  db: D1Database,
  userId: string,
  txnId: string
): Promise<boolean> {
  const result = await db.prepare(`
    INSERT INTO transaction_ids (user_id, txn_id, event_id, response)
    VALUES (?, ?, NULL, NULL)
    ON CONFLICT (user_id, txn_id) DO NOTHING
  `).bind(userId, txnId).run();

  return (result.meta.changes ?? 0) > 0;
}

/**
 * Drop an in-flight claim so a failed request can be retried.
 */
export async function releaseTransaction(
  db: D1Database,
  userId: string,
  txnId: string
): Promise<void> {
  await db.prepare(`
    DELETE FROM transaction_ids
    WHERE user_id = ? AND txn_id = ? AND event_id IS NULL AND response IS NULL
  `).bind(userId, txnId).run();
}

/**
 * Build the Client-Server response body for a stored transaction.
 */
export function transactionResponseBody(txn: TransactionResult): Record<string, unknown> {
  if (txn.response && typeof txn.response === 'object') {
    return txn.response as Record<string, unknown>;
  }
  if (txn.eventId) {
    return { event_id: txn.eventId };
  }
  return {};
}

export type AcquiredTransaction =
  | { status: 'claimed' }
  | { status: 'replay'; result: TransactionResult };

/**
 * Claim a transaction ID or wait for the in-flight winner to finish.
 * Concurrent duplicate txnIds collapse to a single claimed writer.
 */
export async function acquireTransaction(
  db: D1Database,
  userId: string,
  txnId: string,
  timeoutMs: number = TRANSACTION_WAIT_TIMEOUT_MS
): Promise<AcquiredTransaction> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    const completed = await getCompletedTransaction(db, userId, txnId);
    if (completed) {
      return { status: 'replay', result: completed };
    }

    const claimed = await claimTransaction(db, userId, txnId);
    if (claimed) {
      return { status: 'claimed' };
    }

    const existing = await getTransaction(db, userId, txnId);
    if (isCompletedTransaction(existing)) {
      return { status: 'replay', result: existing };
    }
    if (!existing) {
      // Winner released the claim after a failure; retry.
      continue;
    }

    await sleep(TRANSACTION_WAIT_POLL_MS);
  }

  throw new Error(`Timed out waiting for transaction ${txnId}`);
}

/**
 * Clean up old transactions (should be called periodically)
 * Default retention: 24 hours
 */
export async function cleanupOldTransactions(
  db: D1Database,
  maxAgeMs: number = 24 * 60 * 60 * 1000
): Promise<number> {
  const cutoff = Date.now() - maxAgeMs;

  const result = await db.prepare(`
    DELETE FROM transaction_ids WHERE created_at < ?
  `).bind(cutoff).run();

  return result.meta.changes || 0;
}

/**
 * Helper to handle transaction checking in a request handler
 * Returns the cached response if transaction exists, null to continue processing
 */
export async function checkTransactionIdempotency(
  db: D1Database,
  userId: string,
  txnId: string | undefined
): Promise<{ cached: true; response: any } | { cached: false }> {
  if (!txnId) {
    return { cached: false };
  }

  const existing = await getTransaction(db, userId, txnId);
  if (existing) {
    // Return cached response or construct from eventId
    const response = existing.response || (existing.eventId ? { event_id: existing.eventId } : {});
    return { cached: true, response };
  }

  return { cached: false };
}

/**
 * Higher-order function for idempotent request handling
 * Wraps a handler to automatically check/store transaction IDs
 */
export function withIdempotency<T>(
  handler: () => Promise<{ eventId?: string; response: T }>
) {
  return async (
    db: D1Database,
    userId: string,
    txnId: string | undefined
  ): Promise<T> => {
    // Check for existing transaction
    if (txnId) {
      const existing = await getTransaction(db, userId, txnId);
      if (existing?.response) {
        return existing.response as T;
      }
    }

    // Execute handler
    const result = await handler();

    // Store transaction
    if (txnId) {
      await storeTransaction(db, userId, txnId, result.eventId, result.response);
    }

    return result.response;
  };
}
