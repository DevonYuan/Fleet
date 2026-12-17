import dgram from 'node:dgram'
import os from 'node:os'

const MDNS_ADDRESS = '224.0.0.251'
const MDNS_PORT = 5353
const TYPE_A = 1
const TYPE_PTR = 12

export interface MdnsRecord {
  name: string
  type: number
  data: string
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\.$/, '')
}

function encodeName(name: string): Buffer {
  const labels = normalizeName(name).split('.').filter(Boolean)
  const parts: Buffer[] = []
  for (const label of labels) {
    const encoded = Buffer.from(label, 'utf8')
    if (encoded.length > 63) {
      throw new Error('mDNS label is too long.')
    }
    parts.push(Buffer.from([encoded.length]), encoded)
  }
  parts.push(Buffer.from([0]))
  return Buffer.concat(parts)
}

function buildQuery(name: string, qtype: number): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0, 0) // mDNS queries use ID 0.
  header.writeUInt16BE(0, 2) // Standard query, no flags.
  header.writeUInt16BE(1, 4) // One question.

  const question = Buffer.alloc(4)
  question.writeUInt16BE(qtype, 0)
  question.writeUInt16BE(1, 2) // IN class.

  return Buffer.concat([header, encodeName(name), question])
}

function localIPv4Addresses(): string[] {
  const addresses: string[] = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        addresses.push(entry.address)
      }
    }
  }
  return addresses
}

function decodeName(
  buf: Buffer,
  offset: number,
  seen = new Set<number>()
): { name: string; next: number } {
  const labels: string[] = []
  let pos = offset
  let next: number | null = null
  let guard = 0

  while (pos < buf.length && guard < 128) {
    guard += 1
    if (seen.has(pos)) break
    seen.add(pos)

    const length = buf[pos]
    if (length === 0) {
      if (next === null) next = pos + 1
      break
    }

    if ((length & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) {
        if (next === null) next = pos + 1
        break
      }
      const pointer = ((length & 0x3f) << 8) | buf[pos + 1]
      if (next === null) next = pos + 2
      const target = decodeName(buf, pointer, seen)
      if (target.name) labels.push(...target.name.split('.'))
      break
    }

    if (pos + 1 + length > buf.length) break
    labels.push(buf.subarray(pos + 1, pos + 1 + length).toString('utf8'))
    pos += 1 + length
  }

  return { name: labels.join('.'), next: next ?? Math.min(pos, buf.length) }
}

function parseResponse(buf: Buffer): MdnsRecord[] {
  if (buf.length < 12) return []

  const questionCount = buf.readUInt16BE(4)
  const answerCount = buf.readUInt16BE(6)
  const authorityCount = buf.readUInt16BE(8)
  const additionalCount = buf.readUInt16BE(10)

  let offset = 12

  for (let i = 0; i < questionCount; i += 1) {
    const question = decodeName(buf, offset)
    offset = question.next + 4
    if (offset > buf.length) return []
  }

  const records: MdnsRecord[] = []
  const total = answerCount + authorityCount + additionalCount

  for (let i = 0; i < total; i += 1) {
    if (offset >= buf.length) break
    const owner = decodeName(buf, offset)
    offset = owner.next
    if (offset + 10 > buf.length) break

    const type = buf.readUInt16BE(offset)
    const rdLength = buf.readUInt16BE(offset + 8)
    const rdStart = offset + 10
    const rdEnd = rdStart + rdLength
    if (rdEnd > buf.length) break

    if (type === TYPE_A && rdLength === 4) {
      records.push({
        name: owner.name,
        type,
        data: `${buf[rdStart]}.${buf[rdStart + 1]}.${buf[rdStart + 2]}.${buf[rdStart + 3]}`
      })
    } else if (type === TYPE_PTR) {
      const target = decodeName(buf, rdStart)
      records.push({ name: owner.name, type, data: target.name })
    }

    offset = rdEnd
  }

  return records
}

function queryRecords(name: string, qtype: number, timeoutMs: number): Promise<MdnsRecord[]> {
  const wantedName = normalizeName(name)
  const wantedType = qtype === TYPE_PTR ? TYPE_PTR : TYPE_A

  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    const interfaces = localIPv4Addresses()
    const collected: MdnsRecord[] = []
    let settled = false
    let timer: NodeJS.Timeout | null = null

    const finish = (): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        socket.close()
      } catch {
        // The socket may already be closed.
      }
      resolve(collected)
    }

    const sendQuery = (): void => {
      if (settled) return
      try {
        const packet = buildQuery(name, wantedType)
        if (interfaces.length === 0) {
          socket.send(packet, MDNS_PORT, MDNS_ADDRESS, (error) => {
            if (error) finish()
          })
          return
        }

        const sendOnInterface = (index: number): void => {
          if (settled || index >= interfaces.length) return
          const address = interfaces[index]
          try {
            socket.setMulticastInterface(address)
            socket.setMulticastTTL(255)
          } catch {
            // Try the next interface.
          }
          socket.send(packet, MDNS_PORT, MDNS_ADDRESS, () => {
            sendOnInterface(index + 1)
          })
        }

        sendOnInterface(0)
      } catch {
        finish()
      }
    }

    socket.on('message', (message: Buffer) => {
      for (const record of parseResponse(message)) {
        if (record.type !== wantedType) continue
        if (normalizeName(record.name) !== wantedName) continue
        if (!record.data) continue
        if (
          !collected.some(
            (existing) =>
              existing.type === record.type &&
              existing.name === record.name &&
              existing.data === record.data
          )
        ) {
          collected.push(record)
        }
      }
      if (collected.length > 0) finish()
    })

    socket.on('error', () => finish())

    try {
      // Responses are multicast to port 5353, so bind the mDNS port (sharing it
      // with the system responder) and join the group on each local interface.
      socket.bind(MDNS_PORT, () => {
        if (settled) return
        for (const address of interfaces) {
          try {
            socket.addMembership(MDNS_ADDRESS, address)
          } catch {
            // Skip interfaces that do not support multicast membership.
          }
        }
        sendQuery()
      })
    } catch {
      finish()
      return
    }

    timer = setTimeout(finish, timeoutMs)
  })
}

export async function mdnsLookupAddresses(hostname: string, timeoutMs = 1600): Promise<string[]> {
  const records = await queryRecords(hostname, TYPE_A, timeoutMs)
  return records.map((record) => record.data)
}

export async function mdnsLookupHostname(ip: string, timeoutMs = 1000): Promise<string | undefined> {
  const arpaName = `${ip.split('.').reverse().join('.')}.in-addr.arpa`
  const records = await queryRecords(arpaName, TYPE_PTR, timeoutMs)
  return records[0]?.data
}
