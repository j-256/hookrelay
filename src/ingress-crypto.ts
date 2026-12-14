import { Buffer } from 'node:buffer'
import type { Env } from './index'
import { IngressFailure, type Payloads } from './ingress-storage'

const KEY_BYTES = 32
const KEY_CHARACTERS = 4 * Math.ceil(KEY_BYTES / 3)
const MAX_KEYS = 2
const NONCE_BYTES = 12
const TAG_BYTES = 16
const HEADER_BYTES = 8
const CHUNK_CHARACTERS = 512 * 1024
export const MAX_PARTS = 24
export const RECOVERY_CAPACITY_BYTES = 128 * 1024 * 1024

export interface IngressIdentity {
  id: string
  sub_slug: string
  r2_key: string
}

function keys(env: Env): string[] {
  const list = env.INGRESS_RECOVERY_KEYS?.split(',') ?? []
  if (!list.length || list.length > MAX_KEYS || new Set(list).size !== list.length ||
      list.some(value => value.length !== KEY_CHARACTERS || !/^[A-Za-z0-9+/]{43}=$/.test(value) ||
        Buffer.from(value, 'base64').toString('base64') !== value)) {
    throw new IngressFailure('recovery-key')
  }
  return list
}

export function hasRecoveryKey(env: Env): boolean {
  try {
    keys(env)
    return true
  } catch {
    return false
  }
}

async function importKey(value: string) {
  const bytes = Buffer.from(value, 'base64')
  try {
    if (bytes.length !== KEY_BYTES) throw new IngressFailure('recovery-key')
    return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt'])
  } finally { bytes.fill(0) }
}

function algorithm(row: IngressIdentity, iv: Uint8Array) {
  const additionalData = new TextEncoder().encode(JSON.stringify([
    'hookrelay.ingress.v1', row.id, row.sub_slug, row.r2_key,
  ]))
  return { name: 'AES-GCM', iv, additionalData, tagLength: TAG_BYTES * 8 }
}

// One authenticated envelope covers the original bytes, content type and exact normalized JSON
export async function sealPayloads(env: Env, row: IngressIdentity, payload: Payloads): Promise<string[]> {
  const active = keys(env)[0]!
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
  const type = Buffer.from(payload.contentType)
  const header = Buffer.alloc(HEADER_BYTES)
  header.writeUInt32BE(type.length, 0)
  header.writeUInt32BE(payload.raw.length, 4)
  const plaintext = Buffer.concat([header, type, payload.raw, Buffer.from(payload.json)])
  try {
    const encrypted = await crypto.subtle.encrypt(algorithm(row, nonce), await importKey(active), plaintext)
    const encoded = Buffer.concat([nonce, new Uint8Array(encrypted)]).toString('base64')
    if (encoded.length > MAX_PARTS * CHUNK_CHARACTERS) throw new IngressFailure('recovery-payload')
    const parts = []
    for (let i = 0; i < encoded.length; i += CHUNK_CHARACTERS) parts.push(encoded.slice(i, i + CHUNK_CHARACTERS))
    return parts
  } catch {
    throw new IngressFailure('recovery-payload')
  } finally { plaintext.fill(0) }
}

export async function openPayloads(env: Env, row: IngressIdentity, parts: string[]): Promise<Omit<Payloads, 'keys'>> {
  if (!parts.length || parts.length > MAX_PARTS) throw new IngressFailure('recovery-payload')
  const bytes = Buffer.from(parts.join(''), 'base64')
  const params = algorithm(row, bytes.subarray(0, NONCE_BYTES))
  for (const key of keys(env)) {
    try {
      const plain = Buffer.from(await crypto.subtle.decrypt(params, await importKey(key), bytes.subarray(NONCE_BYTES)))
      const typeEnd = HEADER_BYTES + plain.readUInt32BE(0)
      const rawEnd = typeEnd + plain.readUInt32BE(4)
      if (rawEnd >= plain.length) break
      return {
        contentType: plain.toString('utf8', HEADER_BYTES, typeEnd),
        raw: plain.subarray(typeEnd, rawEnd),
        json: plain.toString('utf8', rawEnd),
      }
    } catch {
      // Try the retained key during a rotation
    }
  }
  throw new IngressFailure('recovery-payload')
}
