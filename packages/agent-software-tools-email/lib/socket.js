/**
 * socket.js — a buffered line/byte connection over `node:net` / `node:tls`.
 *
 * The SMTP and IMAP adapters need only four operations: write, read one line,
 * read exactly N bytes (IMAP literals), and upgrade to TLS. Keeping those in one
 * place makes the protocol modules testable with a scripted fake connection and
 * keeps the network code, timeouts, and buffer handling in a single file.
 *
 * No external dependency is used.
 *
 * @module agent-software-tools-email/socket
 */
import net from 'node:net'
import tls from 'node:tls'

/** @typedef {{ write: (text: string) => void, readLine: () => Promise<string>, readBytes: (count: number) => Promise<Buffer>, close: () => void, upgrade?: () => Promise<any> }} Wire */

/**
 * Wrap one connected socket in a buffered wire.
 *
 * @param {import('node:net').Socket} socket connected socket
 * @returns {Wire} wire
 */
export function wireOf(socket) {
  /** @type {Buffer} */
  let buffer = Buffer.alloc(0)
  let failure = null
  /** @type {{ resolve: Function, reject: Function, want: (wire: any) => any }[]} */
  const waiters = []

  const settle = () => {
    while (waiters.length > 0) {
      const waiter = waiters[0]
      let value
      try {
        value = waiter.want()
      } catch (error) {
        waiter.reject(error)
        waiters.shift()
        continue
      }
      if (value === undefined) return
      waiters.shift()
      waiter.resolve(value)
    }
  }

  socket.on('data', chunk => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    settle()
  })
  socket.on('error', error => {
    failure = error
    for (const waiter of waiters.splice(0)) waiter.reject(error)
  })
  socket.on('close', () => {
    const error = failure ?? new Error('连接已关闭')
    for (const waiter of waiters.splice(0)) waiter.reject(error)
  })

  const wire = {
    write(text) {
      if (failure !== null) throw failure
      socket.write(text)
    },
    readLine() {
      if (failure !== null) return Promise.reject(failure)
      const index = buffer.indexOf('\r\n')
      if (index >= 0) {
        const line = buffer.subarray(0, index).toString('utf8')
        buffer = buffer.subarray(index + 2)
        return Promise.resolve(line)
      }
      const lf = buffer.indexOf('\n')
      if (lf >= 0 && (lf === 0 || buffer[lf - 1] !== 13)) {
        const line = buffer.subarray(0, lf).toString('utf8')
        buffer = buffer.subarray(lf + 1)
        return Promise.resolve(line)
      }
      return new Promise((resolve, reject) => {
        waiters.push({
          resolve,
          reject,
          want: () => {
            const next = buffer.indexOf('\r\n')
            if (next < 0) return undefined
            const line = buffer.subarray(0, next).toString('utf8')
            buffer = buffer.subarray(next + 2)
            return line
          },
        })
      })
    },
    readBytes(count) {
      if (failure !== null) return Promise.reject(failure)
      const take = () => {
        if (buffer.length < count) return undefined
        const bytes = buffer.subarray(0, count)
        buffer = buffer.subarray(count)
        return bytes
      }
      const ready = take()
      if (ready !== undefined) return Promise.resolve(ready)
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject, want: take })
      })
    },
    close() {
      try {
        socket.end()
      } catch {}
      setTimeout(() => {
        try { socket.destroy() } catch {}
      }, 500).unref?.()
    },
    async upgrade() {
      // The raw socket's data listener must stop consuming the TLS handshake
      // bytes once tls.connect() takes the socket over.
      socket.removeAllListeners('data')
      await new Promise((resolve, reject) => {
        const upgraded = tls.connect({ socket, servername: socket.servername, rejectUnauthorized: true }, () => resolve())
        upgraded.once('error', reject)
      })
      return wireOf(upgraded)
    },
  }
  return wire
}

/**
 * Open one TCP/TLS connection.
 *
 * @param {{ host: string, port: number, secure?: boolean, timeoutMs?: number, servername?: string }} options connection options
 * @returns {Promise<Wire>} wire
 */
export function connectSocket(options) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15_000
  return new Promise((resolve, reject) => {
    const onError = error => {
      clearTimeout(timer)
      reject(error)
    }
    const ready = () => {
      clearTimeout(timer)
      socket.removeListener('error', onError)
      socket.setTimeout(timeoutMs)
      resolve(wireOf(socket))
    }
    const socket = options.secure === true
      ? tls.connect({ host: options.host, port: options.port, servername: options.servername ?? options.host })
      : net.connect({ host: options.host, port: options.port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`连接 ${options.host}:${options.port} 超时（${timeoutMs}ms）`))
    }, timeoutMs)
    socket.once('error', onError)
    if (options.secure === true) socket.once('secureConnect', ready)
    else socket.once('connect', ready)
  })
}
