import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { APP_HOME } from '../shared/protocol'

const defaultKeyFile = () => path.join(APP_HOME, 'cloud-hosts', 'credential.key')
const VAULT_KEY_BYTES = 32
const MIN_GCM_PAYLOAD_BYTES = 28 // 12-byte IV + 16-byte GCM auth tag

function readValidatedKeyFile(targetKeyFile: string): Buffer {
  const st = fs.lstatSync(targetKeyFile)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Credential vault key must be a regular file')
  }
  const key = fs.readFileSync(targetKeyFile)
  if (key.length !== VAULT_KEY_BYTES) {
    throw new Error('Invalid credential vault key length')
  }
  return key
}

export function readOrCreateVaultKey(targetKeyFile = defaultKeyFile()): Buffer {
  const dir = path.dirname(targetKeyFile)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (fs.existsSync(targetKeyFile)) {
    return readValidatedKeyFile(targetKeyFile)
  }

  const generated = crypto.randomBytes(VAULT_KEY_BYTES)
  const tmpFile = `${targetKeyFile}.tmp.${process.pid}.${crypto.randomUUID()}`
  try {
    const fd = fs.openSync(
      tmpFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    try {
      fs.writeSync(fd, generated, 0, generated.length, 0)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.linkSync(tmpFile, targetKeyFile)
      try {
        fs.chmodSync(targetKeyFile, 0o600)
      } catch {}
      return generated
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'EEXIST') {
        return readValidatedKeyFile(targetKeyFile)
      }
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOSYS' && code !== 'ENOTSUP') {
        throw err
      }
    }
  } finally {
    try {
      fs.unlinkSync(tmpFile)
    } catch {}
  }

  // Fallback for filesystems that do not support hardlinks: exclusive 'wx' create.
  try {
    const fd = fs.openSync(
      targetKeyFile,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    try {
      fs.writeSync(fd, generated, 0, generated.length, 0)
    } finally {
      fs.closeSync(fd)
    }
    try {
      fs.chmodSync(targetKeyFile, 0o600)
    } catch {}
    return generated
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      return readValidatedKeyFile(targetKeyFile)
    }
    throw err
  }
}

export function encryptSecret(plaintext: string): string {
  if (typeof plaintext !== 'string') {
    throw new Error('Secret plaintext must be a string')
  }
  const key = readOrCreateVaultKey()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')
}

export function decryptSecret(encoded: string): string {
  if (typeof encoded !== 'string') {
    throw new Error('Invalid encrypted secret payload')
  }
  const trimmed = encoded.trim()
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    throw new Error('Invalid encrypted secret payload')
  }
  const raw = Buffer.from(trimmed, 'base64')
  if (raw.length < MIN_GCM_PAYLOAD_BYTES) {
    throw new Error('Invalid encrypted secret payload')
  }
  const key = readOrCreateVaultKey()
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
}
