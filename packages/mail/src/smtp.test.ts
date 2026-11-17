import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailConfig } from './config.js';
import { openMailer } from './send.js';

const config: MailConfig = { transport: 'smtp', from: 'me@gmail.com', redirectTo: null, smtp: { host: 'smtp.test', port: 465, user: 'me@gmail.com', password: 'pw' } };
const message = { to: 'guest@example.org', fromName: 'Villa', replyTo: null, subject: 'Hi', text: 'a\n.\nb' };

/** A scripted SMTP server: `reply(command)` returns what to answer, or null to stay silent. */
function fakeServer(reply: (line: string) => string | null) {
  const seen: string[] = [];
  let data = '';
  let inData = false;
  const server = net.createServer((socket) => {
    socket.write('220 fake ESMTP\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let i: number;
      while ((i = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            seen.push('<end of data>');
            const r = reply('<end of data>');
            if (r) socket.write(r);
          } else data += line + '\r\n';
          continue;
        }
        seen.push(line);
        if (line === 'DATA') inData = true;
        const r = reply(line);
        if (r) socket.write(r);
        if (line === 'QUIT') socket.end();
      }
    });
  });
  return new Promise<{ seen: string[]; data: () => string; connect: () => net.Socket; close: () => void }>((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({ seen, data: () => data, connect: () => net.connect(port, '127.0.0.1'), close: () => server.close() });
    }),
  );
}

function happy(line: string): string | null {
  if (line.startsWith('EHLO')) return '250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1000\r\n';
  if (line.startsWith('AUTH')) return '235 ok\r\n';
  if (line === 'DATA') return '354 go\r\n';
  if (line === 'QUIT') return '221 bye\r\n';
  return '250 ok\r\n';
}

let stop: (() => void) | undefined;
afterEach(() => stop?.());

describe('openMailer over SMTP', () => {
  it('speaks EHLO, AUTH PLAIN, the envelope, a dot-stuffed body and QUIT', async () => {
    const s = await fakeServer(happy);
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect });
    expect(await mailer.send(message)).toBe('ok');
    await mailer.close();
    expect(s.seen[0]).toMatch(/^EHLO /);
    expect(s.seen[1]).toBe(`AUTH PLAIN ${Buffer.from('\0me@gmail.com\0pw').toString('base64')}`);
    expect(s.seen).toContain('MAIL FROM:<me@gmail.com>');
    expect(s.seen).toContain('RCPT TO:<guest@example.org>');
    expect(s.seen).toContain('<end of data>');
    expect(s.seen.at(-1)).toBe('QUIT');
    expect(s.data()).toContain('\r\nSubject: Hi\r\n');
  });

  it('sends RSET before a second message on the same connection', async () => {
    const s = await fakeServer(happy);
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect });
    await mailer.send(message);
    expect(await mailer.send({ ...message, to: 'other@example.org' })).toBe('ok');
    await mailer.close();
    const rset = s.seen.indexOf('RSET');
    expect(rset).toBeGreaterThan(s.seen.indexOf('<end of data>'));
    expect(s.seen.indexOf('RCPT TO:<other@example.org>')).toBeGreaterThan(rset);
  });

  it('calls a 5xx on the recipient gone, and a 4xx retry', async () => {
    let n = 0;
    const s = await fakeServer((line) => (line.startsWith('RCPT') ? (n++ === 0 ? '550 5.1.1 no such user\r\n' : '451 4.3.0 try later\r\n') : happy(line)));
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect });
    expect(await mailer.send(message)).toBe('gone');
    expect(await mailer.send(message)).toBe('retry');
    await mailer.close();
  });

  it('calls a refused login retry, never gone (it is our config, not the address)', async () => {
    const s = await fakeServer((line) => (line.startsWith('AUTH') ? '535 5.7.8 bad credentials\r\n' : happy(line)));
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect });
    expect(await mailer.send(message)).toBe('retry');
    await mailer.close();
  });

  it('calls a silent server retry after the timeout', async () => {
    const s = await fakeServer((line) => (line === 'DATA' ? null : happy(line)));
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect, timeoutMs: 100 });
    expect(await mailer.send(message)).toBe('retry');
    await mailer.close();
  });

  it('calls a message whose header is refused gone, and keeps the session for the next one', async () => {
    const s = await fakeServer(happy);
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect });
    expect(await mailer.send({ ...message, fromName: 'Villa\r\nBcc: everyone@x.y' })).toBe('gone');
    expect(await mailer.send(message)).toBe('ok');
    await mailer.close();
    expect(s.seen.filter((l) => l.startsWith('RCPT TO')).length).toBe(1);
  });

  it('after a timeout, the rest of the run is skipped (never tried), not retry', async () => {
    const s = await fakeServer((line) => (line === 'DATA' ? null : happy(line)));
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect, timeoutMs: 100 });
    expect(await mailer.send(message)).toBe('retry');
    expect(await mailer.send(message)).toBe('skipped');
    await mailer.close();
  });

  it('never logs the server text, which can echo the guest address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const s = await fakeServer((line) => (line.startsWith('RCPT') ? '550 5.1.1 <guest@example.org>: Recipient address rejected\r\n' : happy(line)));
    stop = s.close;
    const mailer = await openMailer(config, { connect: s.connect });
    expect(await mailer.send(message)).toBe('gone');
    await mailer.close();
    const logged = warn.mock.calls.flat().join(' ');
    warn.mockRestore();
    expect(logged).toContain('550');
    expect(logged).not.toContain('guest@example.org');
  });

  it('delivers to MAIL_REDIRECT_TO and names the real recipient in the subject', async () => {
    const s = await fakeServer(happy);
    stop = s.close;
    const mailer = await openMailer({ ...config, redirectTo: 'dev@example.net' }, { connect: s.connect });
    await mailer.send(message);
    await mailer.close();
    expect(s.seen).toContain('RCPT TO:<dev@example.net>');
    expect(s.data()).toContain('Subject: [to guest@example.org] Hi');
  });
});
