/**
 * 上报合并：把浏览器发来的增量并入累计，并算出这次让各个指标增加了多少。
 *
 * 首读与回读按段落状态的轮次归类：已有记录且已读完，轮次标识变化或已经出现过重读，算回读；
 * 否则算读入。同一轮里读完之后的剩余进度仍记读入，读入量被该段字符数截断。
 *
 * 重读次数只在已完成段落的新轮次第一次产生正增量时增加。只有活跃时间、没有进度的条目
 * 不建段落记录，也不计消息数，只按所属轮次计入首读或回读时间。
 *
 * @module host/merge
 */

import type { DatabaseSync } from 'node:sqlite'
import type { IngestBatch, IngestBlock } from './records.ts'

/** 已读字符数达到该段字符数的这个比例即视为读完。 */
export const COMPLETE_RATIO = 0.95

/** 一批上报带来的各项增量。 */
export interface MergeResult {
  readonly readChars: number
  readonly completedChars: number
  readonly rereadChars: number
  readonly revisits: number
  readonly messages: number
  readonly activeReadMs: number
  readonly activeRereadMs: number
}

/** blocks 表的一行。 */
interface BlockRow {
  readonly key: string
  readonly message_key: string
  readonly chars: number
  readonly read_chars: number
  readonly completed: number
  readonly completed_chars: number
  readonly revisits: number
  readonly round_id: string
  readonly first_seen_day: string
  readonly last_at: number
}

function emptyDelta(): MergeResult {
  return {
    readChars: 0, completedChars: 0, rereadChars: 0, revisits: 0, messages: 0,
    activeReadMs: 0, activeRereadMs: 0,
  }
}

function numberField(row: Record<string, unknown>, key: string): number {
  const value = row[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function textField(row: Record<string, unknown>, key: string): string {
  const value = row[key]
  return typeof value === 'string' ? value : ''
}

/**
 * 读一行段落记录。逐字段转换，不信任驱动返回的形状。
 * @param db - 数据库连接。
 * @param key - 段落标识。
 * @returns 记录；不存在时返回 undefined。
 */
function readBlock(db: DatabaseSync, key: string): BlockRow | undefined {
  const raw = db.prepare('SELECT * FROM blocks WHERE key = ?').get(key)
  if (raw === undefined) return undefined
  const row: Record<string, unknown> = { ...raw }
  return {
    key: textField(row, 'key'),
    message_key: textField(row, 'message_key'),
    chars: numberField(row, 'chars'),
    read_chars: numberField(row, 'read_chars'),
    completed: numberField(row, 'completed'),
    completed_chars: numberField(row, 'completed_chars'),
    revisits: numberField(row, 'revisits'),
    round_id: textField(row, 'round_id'),
    first_seen_day: textField(row, 'first_seen_day'),
    last_at: numberField(row, 'last_at'),
  }
}

/**
 * 判断一条消息是否已经计过消息数。用独立的 messages 表而不是 blocks 表，
 * 因为 blocks 会被清理，清理之后同一条消息会被重新计一次。
 * @param db - 数据库连接。
 * @param message - 消息标识。
 * @param now - 记录时刻，毫秒。
 * @returns 这是不是这条消息第一次产生读入。
 */
function claimMessage(db: DatabaseSync, message: string, now: number): boolean {
  if (db.prepare('SELECT 1 FROM messages WHERE message_key = ?').get(message) !== undefined) return false
  db.prepare('INSERT INTO messages (message_key, first_seen_at) VALUES (?, ?)').run(message, now)
  return true
}

interface BlockMerge {
  readonly delta: MergeResult
}

/**
 * 合并一个段落。
 *
 * 首读与回读按轮次判断：同一轮读完后的尾部进度仍算读入；段落状态被丢弃后重建出新的轮次，
 * 才把增量与时间记回读。纯时间条目沿用发送时的轮次与库里的完成状态。
 * @param db - 数据库连接，调用方负责事务。
 * @param block - 这一批里该段落的增量。
 * @param day - 上报归属的日期。
 * @param now - 合并时刻，毫秒。
 * @returns 该段落贡献的增量。
 */
function mergeBlock(db: DatabaseSync, block: IngestBlock, day: string, now: number): BlockMerge {
  const row = readBlock(db, block.key)

  if (row === undefined) {
    // 只有时间的条目可能来自只看了一眼的段落，不建记录也不计消息数。
    if (block.delta === 0) return { delta: { ...emptyDelta(), activeReadMs: block.activeMs } }
    const readChars = Math.min(block.delta, block.chars)
    const completed = readChars >= COMPLETE_RATIO * block.chars
    // 一条消息可能有多个段落，消息数只在它第一次产生读入时计一次。
    const messages = claimMessage(db, block.message, now) ? 1 : 0
    db.prepare(
      'INSERT INTO blocks (key, message_key, chars, read_chars, completed, completed_chars, revisits, round_id, session_id, project, first_seen_day, last_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)',
    ).run(block.key, block.message, block.chars, readChars, completed ? 1 : 0, completed ? block.chars : 0, block.roundId, block.sessionId, block.project, day, now)
    return {
      delta: {
        ...emptyDelta(),
        readChars,
        completedChars: completed ? block.chars : 0,
        messages,
        activeReadMs: block.activeMs,
      },
    }
  }

  const rereadRound = row.completed === 1 && (row.round_id !== block.roundId || row.revisits > 0)
  const timeDelta = (): MergeResult => rereadRound
    ? { ...emptyDelta(), activeRereadMs: block.activeMs }
    : { ...emptyDelta(), activeReadMs: block.activeMs }

  if (block.delta === 0) {
    db.prepare('UPDATE blocks SET last_at = ? WHERE key = ?').run(now, block.key)
    return { delta: timeDelta() }
  }

  const chars = Math.max(row.chars, block.chars)
  if (rereadRound) {
    const revisits = row.round_id === block.roundId ? 0 : 1
    db.prepare('UPDATE blocks SET revisits = revisits + ?, round_id = ?, project = CASE WHEN ? = \'\' THEN project ELSE ? END, last_at = ? WHERE key = ?')
      .run(revisits, block.roundId, block.project, block.project, now, block.key)
    return { delta: { ...timeDelta(), rereadChars: block.delta, revisits } }
  }

  // 未读完，或读完后的同轮尾部：都算读入并受字符数截断。
  const readChars = Math.min(row.read_chars + block.delta, chars)
  const completed = row.completed === 1 || readChars >= COMPLETE_RATIO * chars
  const completedChars = row.completed === 1 ? row.completed_chars : completed ? chars : 0
  // 项目标识可能这次才有值（界面刚加载完会话列表），空值不要覆盖已有的。
  db.prepare('UPDATE blocks SET chars = ?, read_chars = ?, completed = ?, completed_chars = ?, round_id = ?, project = CASE WHEN ? = \'\' THEN project ELSE ? END, last_at = ? WHERE key = ?')
    .run(chars, readChars, completed ? 1 : 0, completedChars, block.roundId, block.project, block.project, now, block.key)
  return {
    delta: {
      ...timeDelta(),
      readChars: readChars - row.read_chars,
      completedChars: row.completed === 1 ? 0 : completed ? chars - row.completed_chars : 0,
    },
  }
}
/**
 * 记录一个已处理的批次，同时说明这个 id 是否已经出现过。
 * @param db - 数据库连接，调用方负责事务。
 * @param batchId - 批次标识。
 * @param now - 处理时刻，毫秒。
 * @returns 该批次此前是否已处理过。
 */
function claimBatch(db: DatabaseSync, batchId: string, now: number): boolean {
  if (db.prepare('SELECT 1 FROM batches WHERE id = ?').get(batchId) !== undefined) return true
  db.prepare('INSERT INTO batches (id, at) VALUES (?, ?)').run(batchId, now)
  return false
}

function applyProduced(db: DatabaseSync, batch: IngestBatch): void {
  const statement = db.prepare(
    `INSERT INTO produced_messages (message_key, chars) VALUES (?, ?)
     ON CONFLICT(message_key) DO UPDATE SET chars = CASE WHEN excluded.chars > chars THEN excluded.chars ELSE chars END`,
  )
  for (const produced of batch.produced) statement.run(produced.message, produced.chars)
}

function addDay(db: DatabaseSync, day: string, result: MergeResult, batch: IngestBatch): void {
  db.prepare(
    'INSERT INTO days (day) VALUES (?) ON CONFLICT(day) DO NOTHING',
  ).run(day)
  db.prepare(
    `UPDATE days SET read_chars = read_chars + ?, completed_chars = completed_chars + ?, reread_chars = reread_chars + ?,
     typed_chars = typed_chars + ?, active_read_ms = active_read_ms + ?, active_reread_ms = active_reread_ms + ?,
     active_typing_ms = active_typing_ms + ?, messages = messages + ?, revisits = revisits + ?, switches = switches + ?
     WHERE day = ?`,
  ).run(
    result.readChars, result.completedChars, result.rereadChars, batch.typedChars,
    result.activeReadMs, result.activeRereadMs, batch.activeTypingMs,
    result.messages, result.revisits, batch.switches, day,
  )
}

function addSlot(db: DatabaseSync, day: string, slot: number, result: MergeResult, batch: IngestBatch): void {
  db.prepare(
    'INSERT INTO slots (day, slot) VALUES (?, ?) ON CONFLICT(day, slot) DO NOTHING',
  ).run(day, slot)
  db.prepare(
    `UPDATE slots SET read_chars = read_chars + ?, reread_chars = reread_chars + ?, typed_chars = typed_chars + ?,
     active_read_ms = active_read_ms + ?, active_reread_ms = active_reread_ms + ?, active_typing_ms = active_typing_ms + ?,
     switches = switches + ? WHERE day = ? AND slot = ?`,
  ).run(
    result.readChars, result.rereadChars, batch.typedChars,
    result.activeReadMs, result.activeRereadMs, batch.activeTypingMs,
    batch.switches, day, slot,
  )
}

/**
 * 合并一批上报。同一批次重复到达时不做增量写入。
 * @param db - 数据库连接。
 * @param batch - 已校验的上报。
 * @param now - 处理时刻，毫秒。
 * @returns 这批带来的增量。
 */
export function mergeBatch(db: DatabaseSync, batch: IngestBatch, now: number): MergeResult {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (claimBatch(db, batch.batchId, now)) {
      db.exec('COMMIT')
      return emptyDelta()
    }
    const total = { ...emptyDelta() }
    for (const block of batch.blocks) {
      const part = mergeBlock(db, block, batch.day, now)
      total.readChars += part.delta.readChars
      total.completedChars += part.delta.completedChars
      total.rereadChars += part.delta.rereadChars
      total.revisits += part.delta.revisits
      total.messages += part.delta.messages
      total.activeReadMs += part.delta.activeReadMs
      total.activeRereadMs += part.delta.activeRereadMs
    }
    applyProduced(db, batch)
    // 会话目录可能比段落晚到。把同会话里还空着的行补上，否则那些段落永远归不到项目。
    const projects = new Map<string, string>()
    for (const block of batch.blocks) {
      if (block.project !== '') projects.set(block.sessionId, block.project)
    }
    for (const [sessionId, project] of projects) {
      db.prepare("UPDATE blocks SET project = ? WHERE session_id = ? AND project = ''").run(project, sessionId)
    }
    addDay(db, batch.day, total, batch)
    addSlot(db, batch.day, batch.slot, total, batch)
    db.exec('COMMIT')
    return total
  } catch (error) {
    // BEGIN 本身可能因写锁超时而失败，此时没有活动事务，ROLLBACK 会再抛一个错误
    // 把真正的原因盖掉。
    try { db.exec('ROLLBACK') } catch { /* 没有活动事务可回滚 */ }
    throw error
  }
}