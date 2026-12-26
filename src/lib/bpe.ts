// Counts tokens the way OpenAI's tokenizers do: byte pair encoding over a table of token bytes.
//
// A table holds up to 200,000 tokens. Kept as JavaScript strings in a Map it takes over 50 MB, so it
// stays in the one buffer it is read into, with typed arrays to find a token in it: about 5 MB.
import fs from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

// How each encoding cuts text into pieces before merging bytes. A token never spans two pieces.
const contraction = "'(?:[sSdDmMtT]|[lL][lL]|[vV][eE]|[rR][eE])"
const beforeWord = String.raw`[^\r\n\p{L}\p{N}]?`
const upper = String.raw`[\p{Lu}\p{Lt}\p{Lm}\p{Lo}\p{M}]`
const lower = String.raw`[\p{Ll}\p{Lm}\p{Lo}\p{M}]`

const gpt2Pieces = /'s|'t|'re|'ve|'m|'ll|'d| ?\p{L}+| ?\p{N}+| ?[^\s\p{L}\p{N}]+|\s+(?!\S)|\s+/gu
const cl100kPieces = new RegExp(
  String.raw`${contraction}|${beforeWord}\p{L}+|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s+$|\s*[\r\n]|\s+(?!\S)|\s`,
  "gu",
)
const o200kPieces = new RegExp(
  [
    `${beforeWord}${upper}*${lower}+(?:${contraction})?`,
    `${beforeWord}${upper}+${lower}*(?:${contraction})?`,
    String.raw`\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n/]*|\s*[\r\n]+|\s+(?!\S)|\s+`,
  ].join("|"),
  "gu",
)

// p50k_edit differs from p50k_base only in its special tokens, which a message never contains.
const encodings = {
  o200k_base: { table: "o200k_base", pieces: o200kPieces },
  cl100k_base: { table: "cl100k_base", pieces: cl100kPieces },
  p50k_base: { table: "p50k_base", pieces: gpt2Pieces },
  p50k_edit: { table: "p50k_base", pieces: gpt2Pieces },
  r50k_base: { table: "r50k_base", pieces: gpt2Pieces },
}

export type Encoding = keyof typeof encodings

export const isEncoding = (name: string): name is Encoding => Object.hasOwn(encodings, name)

export type TokenCounter = (text: string) => number

/** Returns the rank of the token spelled by bytes start..end, or -1 when no token is spelled so. */
type FindRank = (bytes: Uint8Array, start: number, end: number) => number

// scripts/token-tables.mjs writes tokens/ in the package root, one level above dist/ and two above
// this file.
const readTable = async (name: string): Promise<Uint8Array> => {
  let directory = dirname(fileURLToPath(import.meta.url))

  while (true) {
    try {
      return await fs.readFile(resolve(directory, "tokens", `${name}.bin`))
    } catch (error) {
      const parent = dirname(directory)
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) {
        throw error
      }

      directory = parent
    }
  }
}

// The table lists every token in rank order as one length byte followed by its bytes. A rank the
// encoding does not use has length 0.
const indexTable = (table: Uint8Array): FindRank => {
  let ranks = 0
  for (let at = 0; at < table.length; at += table[at] + 1) {
    ranks++
  }

  // An open-addressing hash table: each slot holds rank + 1, or 0 when empty. A power of two at
  // least 1.5 times the number of tokens keeps probe runs short.
  const slotCount = 2 ** Math.ceil(Math.log2(ranks * 1.5))
  const slots = new Int32Array(slotCount)
  const positions = new Int32Array(ranks)

  // FNV-1a. Its low bits mix poorly on short input, so the high bits are folded in.
  const slotOf = (bytes: Uint8Array, start: number, end: number): number => {
    let hash = 0x811c9dc5
    for (let index = start; index < end; index++) {
      hash = Math.imul(hash ^ bytes[index], 0x01000193)
    }

    return (hash ^ (hash >>> 15)) & (slotCount - 1)
  }

  const spells = (rank: number, bytes: Uint8Array, start: number, end: number): boolean => {
    const position = positions[rank]
    const length = end - start
    if (table[position] !== length) {
      return false
    }

    for (let index = 0; index < length; index++) {
      if (table[position + 1 + index] !== bytes[start + index]) {
        return false
      }
    }

    return true
  }

  let position = 0
  for (let rank = 0; rank < ranks; rank++) {
    const length = table[position]
    positions[rank] = position
    if (length > 0) {
      let slot = slotOf(table, position + 1, position + 1 + length)
      while (slots[slot] !== 0) {
        slot = (slot + 1) & (slotCount - 1)
      }

      slots[slot] = rank + 1
    }

    position += length + 1
  }

  return (bytes, start, end) => {
    let slot = slotOf(bytes, start, end)
    while (slots[slot] !== 0) {
      const rank = slots[slot] - 1
      if (spells(rank, bytes, start, end)) {
        return rank
      }

      slot = (slot + 1) & (slotCount - 1)
    }

    return -1
  }
}

const pushHeap = (heap: Array<number>, value: number): void => {
  let index = heap.length
  heap.push(value)
  while (index > 0) {
    const parent = (index - 1) >> 1
    if (heap[parent] <= value) {
      break
    }

    heap[index] = heap[parent]
    index = parent
  }

  heap[index] = value
}

const popHeap = (heap: Array<number>): number => {
  const smallest = heap[0]
  const value = heap.pop()!
  if (heap.length === 0) {
    return smallest
  }

  let index = 0
  while (true) {
    let child = 2 * index + 1
    if (child + 1 < heap.length && heap[child + 1] < heap[child]) {
      child++
    }

    if (child >= heap.length || heap[child] >= value) {
      break
    }

    heap[index] = heap[child]
    index = child
  }

  heap[index] = value
  return smallest
}

// Starts with one part per byte and keeps joining the two neighbors that spell the lowest-ranked
// token, leftmost first, until no two neighbors spell a token. The heap keeps this fast on a long
// run without a break, such as 200,000 equal letters, where rescanning every pair would take minutes.
const countMergedParts = (bytes: Uint8Array, findRank: FindRank): number => {
  const length = bytes.length
  // Parts are linked by their first byte. nextPart is -1 for a part joined into the one before it.
  const nextPart = new Int32Array(length + 1)
  const previousPart = new Int32Array(length + 1)
  for (let index = 0; index <= length; index++) {
    nextPart[index] = index + 1
    previousPart[index] = index - 1
  }

  // One number per candidate, rank * stride + first byte, so the smallest is the next one to join.
  const stride = length + 1
  const candidates: Array<number> = []
  const offerPair = (start: number): void => {
    const middle = nextPart[start]
    if (middle >= length) {
      return
    }

    const rank = findRank(bytes, start, nextPart[middle])
    if (rank >= 0) {
      pushHeap(candidates, rank * stride + start)
    }
  }

  for (let start = 0; start < length; start++) {
    offerPair(start)
  }

  let parts = length
  while (candidates.length > 0) {
    const candidate = popHeap(candidates)
    const start = candidate % stride
    const rank = (candidate - start) / stride
    const middle = nextPart[start]

    // An earlier join may have changed this pair since it was offered.
    if (middle < 0 || middle >= length || findRank(bytes, start, nextPart[middle]) !== rank) {
      continue
    }

    nextPart[start] = nextPart[middle]
    previousPart[nextPart[middle]] = start
    nextPart[middle] = -1
    parts--

    offerPair(start)
    if (start > 0) {
      offerPair(previousPart[start])
    }
  }

  return parts
}

const encoder = new TextEncoder()

// How many bytes the text from start to end takes in UTF-8.
const utf8Length = (text: string, start: number, end: number): number => {
  let length = 0
  for (let index = start; index < end; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x80) {
      length += 1
    } else if (code < 0x800) {
      length += 2
    } else if (code >= 0xd800 && code < 0xdc00 && index + 1 < end && (text.charCodeAt(index + 1) & 0xfc00) === 0xdc00) {
      // A surrogate pair: two code units, four bytes.
      length += 4
      index++
    } else {
      // A lone surrogate counts here too: it is encoded as U+FFFD.
      length += 3
    }
  }

  return length
}

/** Loads an encoding's table and returns its counter. Text that spells a special token is plain text. */
export const loadTokenCounter = async (encoding: Encoding): Promise<TokenCounter> => {
  const { table, pieces } = encodings[encoding]
  const findRank = indexTable(await readTable(table))

  return (text) => {
    // Encoded once for the whole text: a piece is then a range of these bytes, with nothing to
    // allocate for it. The pieces cover the text without a gap.
    const bytes = encoder.encode(text)
    const isAscii = bytes.length === text.length
    let tokens = 0
    let pieceStart = 0
    let byteStart = 0
    pieces.lastIndex = 0
    while (pieces.test(text)) {
      const pieceEnd = pieces.lastIndex
      const byteEnd = isAscii ? pieceEnd : byteStart + utf8Length(text, pieceStart, pieceEnd)
      const isOneToken = findRank(bytes, byteStart, byteEnd) >= 0
      tokens += isOneToken ? 1 : countMergedParts(bytes.subarray(byteStart, byteEnd), findRank)
      pieceStart = pieceEnd
      byteStart = byteEnd
    }

    return tokens
  }
}
