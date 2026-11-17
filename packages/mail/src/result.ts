/**
 * What a send came to: delivered to the server (ok), never deliverable
 * (gone), try again later (retry: counts as an attempt), or not tried at all
 * because the connection had already failed (skipped: no attempt is charged,
 * so one timeout does not spend every later row's attempts).
 */
export type MailResult = 'ok' | 'gone' | 'retry' | 'skipped';
