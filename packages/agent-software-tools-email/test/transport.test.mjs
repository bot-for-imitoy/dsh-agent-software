/**
 * transport.test.mjs — the SMTP/IMAP adapters and the MIME decoder, driven by
 * scripted wires. No socket, TLS handshake, or network access happens here.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createEmailService } from '../lib/mail.js'
import { buildRawMessage, dataPayload, sendSmtp } from '../lib/smtp.js'
import { fetchUnread, imapQuote } from '../lib/imap.js'
import { decodeWords, parseMessage } from '../lib/mime.js'
import { scriptedWire } from './helpers.mjs'

const smtpConfig = {
  smtpHost: 'smtp.example.com',
  smtpPort: 587,
  smtpSecure: false,
  smtpStartTls: false,
  smtpUser: '',
  smtpPasswordEnv: 'TEST_SMTP_PASSWORD',
  smtpFrom: '',
  smtpTimeoutMs: 5_000,
}

const message = {
  from: { address: 'ada@agent-software.local', name: 'Ada' },
  to: [{ address: 'client@example.com', name: 'Client' }],
  cc: [],
  subject: '测试邮件',
  text: '第一行\n.第二行',
}

describe('SMTP', () => {
  it('runs greeting/EHLO/MAIL/RCPT/DATA/QUIT', async () => {
    const wire = scriptedWire({
      lines: ['220 ready', '250-localhost', '250 HELP', '250 ok', '250 ok', '354 go', '250 queued', '221 bye'],
    })
    const result = await sendSmtp({ config: smtpConfig, message, connect: async () => wire })
    assert.deepEqual(result.accepted, ['client@example.com'])
    assert.equal(result.response, 'queued')
    assert.equal(wire.writes.some(line => line.startsWith('MAIL FROM:<ada@agent-software.local>')), true)
    assert.equal(wire.writes.some(line => line.startsWith('RCPT TO:<client@example.com>')), true)
    assert.equal(dataPayload('a\r\n.leading'), 'a\r\n..leading\r\n.\r\n', 'a leading dot must be stuffed')
  })

  it('authenticates with AUTH PLAIN from this plugin own environment variable', async () => {
    process.env.TEST_SMTP_PASSWORD = 's3cret'
    try {
      const wire = scriptedWire({
        lines: ['220 ready', '250-localhost', '250 AUTH PLAIN', '235 ok', '250 ok', '250 ok', '354 go', '250 queued', '221 bye'],
      })
      const result = await sendSmtp({
        config: { ...smtpConfig, smtpUser: 'ada', smtpPasswordEnv: 'TEST_SMTP_PASSWORD' },
        message,
        connect: async () => wire,
      })
      assert.equal(result.accepted.length, 1)
      const auth = wire.writes.find(line => line.startsWith('AUTH PLAIN '))
      assert.ok(auth)
      assert.equal(Buffer.from(auth.split(' ')[2].trim(), 'base64').toString('utf8'), '\0ada\0s3cret')
    } finally {
      delete process.env.TEST_SMTP_PASSWORD
    }
  })

  it('fails clearly when the configured password variable is empty', async () => {
    await assert.rejects(
      sendSmtp({ config: { ...smtpConfig, smtpUser: 'ada' }, message, connect: async () => scriptedWire() }),
      error => error.code === 'E_NO_SMTP_PASSWORD',
    )
  })

  it('surfaces a rejected recipient with a stable code', async () => {
    const wire = scriptedWire({
      lines: ['220 ready', '250-localhost', '250 HELP', '250 ok', '550 no such user'],
    })
    await assert.rejects(
      sendSmtp({ config: smtpConfig, message, connect: async () => wire }),
      error => error.code === 'E_SMTP_REJECTED' && /RCPT TO/.test(error.message),
    )
  })

  it('maps a connect failure', async () => {
    await assert.rejects(
      sendSmtp({ config: smtpConfig, message, connect: async () => { throw new Error('ECONNREFUSED') } }),
      error => error.code === 'E_SMTP_CONNECT',
    )
  })

  it('builds encoded headers and a base64 body', () => {
    const raw = buildRawMessage({ ...message, messageId: '<fixed@test>' })
    assert.match(raw, /Subject: =\?UTF-8\?B\?/)
    assert.match(raw, /Content-Transfer-Encoding: base64/)
    assert.match(raw, /Message-ID: <fixed@test>/)
    const body = raw.split('\r\n\r\n')[1]
    assert.equal(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8'), message.text)
    assert.match(dataPayload(raw), /\r\n\.\r\n$/)
  })
})

describe('MIME', () => {
  it('decodes encoded words and multipart/alternative text', () => {
    assert.equal(decodeWords('=?UTF-8?B?5rWL6K+V?='), '测试')
    const raw = [
      'From: "Ada" <ada@example.com>',
      'To: Bob <bob@example.com>',
      'Subject: =?UTF-8?B?5rWL6K+V?=',
      'Date: Fri, 27 Nov 2026 09:00:00 +0000',
      'Message-ID: <m1@example.com>',
      'Content-Type: multipart/alternative; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      '纯文本正文',
      '--b1',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>HTML 正文</p>',
      '--b1--',
      '',
    ].join('\r\n')
    const parsed = parseMessage(raw)
    assert.equal(parsed.subject, '测试')
    assert.equal(parsed.from.address, 'ada@example.com')
    assert.equal(parsed.from.name, 'Ada')
    assert.equal(parsed.to[0].address, 'bob@example.com')
    assert.equal(parsed.body, '纯文本正文')
  })

  it('decodes base64 and quoted-printable bodies', () => {
    const base64 = [
      'From: a@example.com',
      'Subject: b64',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('你好', 'utf8').toString('base64'),
    ].join('\r\n')
    assert.equal(parseMessage(base64).body, '你好')

    const qp = [
      'From: a@example.com',
      'Subject: qp',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'caf=C3=A9',
    ].join('\r\n')
    assert.equal(parseMessage(qp).body, 'café')
  })
})

describe('IMAP', () => {
  const raw = [
    'From: Client <client@example.com>',
    'To: ada@agent-software.local',
    'Subject: =?UTF-8?B?5aSW6YOo5p2l5L+h?=',
    'Date: Fri, 27 Nov 2026 09:00:00 +0000',
    'Message-ID: <m2@example.com>',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '正文',
  ].join('\r\n')

  const imapConfig = {
    imapHost: 'imap.example.com',
    imapPort: 993,
    imapSecure: true,
    imapUser: 'ada',
    imapPasswordEnv: 'TEST_IMAP_PASSWORD',
    imapMailbox: 'INBOX',
    imapTimeoutMs: 5_000,
    imapMarkSeen: true,
  }

  it('logs in, searches unseen, fetches literals, and marks seen', async () => {
    process.env.TEST_IMAP_PASSWORD = 'imap-secret'
    try {
      const wire = scriptedWire({
        lines: [
          '* OK ready',
          'a1 OK LOGIN completed',
          'a2 OK [READ-WRITE] SELECT completed',
          '* SEARCH 4 5',
          'a3 OK SEARCH completed',
          '* 1 FETCH (UID 4 BODY[] {' + Buffer.byteLength(raw) + '}',
          ')',
          'a4 OK FETCH completed',
          'a5 OK STORE completed',
          '* BYE',
          'a6 OK LOGOUT completed',
        ],
        literals: [Buffer.from(raw, 'utf8')],
      })
      const result = await fetchUnread({ config: imapConfig, connect: async () => wire, limit: 10 })
      assert.equal(result.mailbox, 'INBOX')
      assert.equal(result.fetched.length, 1)
      assert.equal(result.fetched[0].uid, '4')
      assert.equal(result.fetched[0].message.subject, '外部来信')
      assert.equal(result.fetched[0].message.body, '正文')
      assert.equal(result.markedSeen, true)
      assert.equal(wire.writes[0], `a1 LOGIN "ada" "imap-secret"\r\n`)
      assert.ok(wire.writes.some(line => line.includes('UID STORE 4 +FLAGS')))
    } finally {
      delete process.env.TEST_IMAP_PASSWORD
    }
  })

  it('returns an empty result when there is no unseen mail', async () => {
    process.env.TEST_IMAP_PASSWORD = 'imap-secret'
    try {
      const wire = scriptedWire({
        lines: ['* OK ready', 'a1 OK', 'a2 OK', '* SEARCH', 'a3 OK', 'a4 OK LOGOUT'],
      })
      const result = await fetchUnread({ config: imapConfig, connect: async () => wire })
      assert.deepEqual(result.fetched, [])
      assert.equal(result.markedSeen, false)
      assert.equal(wire.writes.some(line => line.includes('UID FETCH')), false)
    } finally {
      delete process.env.TEST_IMAP_PASSWORD
    }
  })

  it('maps login rejection, missing password, and connect failure', async () => {
    process.env.TEST_IMAP_PASSWORD = 'wrong'
    try {
      const wire = scriptedWire({ lines: ['* OK ready', 'a1 NO [AUTHENTICATIONFAILED] bad credentials'] })
      await assert.rejects(
        fetchUnread({ config: imapConfig, connect: async () => wire }),
        error => error.code === 'E_IMAP_AUTH',
      )
    } finally {
      delete process.env.TEST_IMAP_PASSWORD
    }

    await assert.rejects(
      fetchUnread({ config: imapConfig, connect: async () => scriptedWire() }),
      error => error.code === 'E_NO_IMAP_PASSWORD',
    )
    process.env.TEST_IMAP_PASSWORD = 'x'
    try {
      await assert.rejects(
        fetchUnread({ config: imapConfig, connect: async () => { throw new Error('refused') } }),
        error => error.code === 'E_IMAP_CONNECT',
      )
    } finally {
      delete process.env.TEST_IMAP_PASSWORD
    }
  })

  it('quotes credentials safely', () => {
    assert.equal(imapQuote('a"b\\c'), '"a\\"b\\\\c"')
  })
})

describe('service status', () => {
  it('never requires network configuration to report status', () => {
    const service = createEmailService({
      ctx: { get: name => (name === 'agentSoftwareStore' ? {
        readJsonl: () => [],
        list: () => [],
      } : undefined) },
      getConfig: () => ({ smtpHost: 'smtp.example.com', smtpUser: 'ada' }),
      log: () => {},
    })
    const status = service.status()
    assert.equal(status.mode, 'smtp')
    assert.equal(status.smtp.userConfigured, true)
    assert.equal(status.imap.configured, false)
    assert.equal(service.panel().ok, true)
  })
})
