/** What a send came to: delivered to the server, never deliverable, or try again later. */
export type MailResult = 'ok' | 'gone' | 'retry';
