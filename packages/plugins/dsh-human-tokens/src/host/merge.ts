/**
 * 上报合并：把浏览器发来的增量并入累计，并算出这次让各个指标增加了多少。
 *
 * 合并的判据只有一条：这个段落以前读完过没有。读完过的段落，新来的增量算回读；
 * 没读完的算读入，并被该段字符数截断，所以读入量不会超过内容总量。
 *
 * 重读次数另有一个条件：段落的轮次标识变化，说明浏览器丢弃过状态，这是一次新的阅读。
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
 * @returns 这是不是这条消息第一次被读到。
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
 * 合并一个段落。字符与注意力时间按同一个完成状态归类：段落在这批之前已经读完，
 * 这一批的增量与时间都记回读；否则记读入。
 * @param db - 数据库连接，调用方负责事务。
 * @param block - 这一批里该段落的增量。
 * @param day - 上报归属的日期。
 * @param now - 合并时刻，毫秒。
 * @returns 该段落贡献的增量。
 */
function mergeBlock(db: DatabaseSync, block: IngestBlock, day: string, now: number): BlockMerge {
  const row = readBlock(db, block.key)

  if (row === undefined) {
    const readChars = Math.min(block.delta, block.chars)
    const completed = readChars >= COMPLETE_RATIO * block.chars
    // 一条消息可能有多个段落，消息数只在它第一次被读到时计一次。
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

  if (block.delta === 0) {
    // 只有注意力时间的条目：不改变字符与完成状态，只按当前状态记时间。
    if (row === undefined) return { delta: { ...emptyDelta(), activeReadMs: block.activeMs } }
    return {
      delta: row.completed === 1
        ? { ...emptyDelta(), activeRereadMs: block.activeMs }
        : { ...emptyDelta(), activeReadMs: block.activeMs },
    }
  }

  const chars = Math.max(row.chars, block.chars)
  // 轮次标识变化说明浏览器丢弃过这个段落的状态，这是一次新的阅读。
  // 用标识而不是到达时间判断，网络延迟就不会凭空制造或抹掉重读。
  const newRound = row.round_id !== block.roundId

  if (row.completed === 1) {
    const revisits = newRound ? 1 : 0
    db.prepare('UPDATE blocks SET revisits = revisits + ?, round_id = ?, project = CASE WHEN ? = \'\' THEN project ELSE ? END, last_at = ? WHERE key = ?')
      .run(revisits, block.roundId, block.project, block.project, now, block.key)
    return { delta: { ...emptyDelta(), rereadChars: block.delta, revisits, activeRereadMs: block.activeMs } }
  }

  const readChars = Math.min(row.read_chars + block.delta, chars)
  const completed = readChars >= COMPLETE_RATIO * chars
  const completedChars = completed ? chars : row.completed_chars
  // 项目标识可能这次才有值（界面刚加载完会话列表），空值不要覆盖已有的。
  db.prepare('UPDATE blocks SET chars = ?, read_chars = ?, completed = ?, completed_chars = ?, round_id = ?, project = CASE WHEN ? = \'\' THEN project ELSE ? END, last_at = ? WHERE key = ?')
    .run(chars, readChars, completed ? 1 : 0, completedChars, block.roundId, block.project, block.project, now, block.key)
  return {
    delta: {
      ...emptyDelta(),
      readChars: readChars - row.read_chars,
      completedChars: completed ? chars - row.completed_chars : 0,
      activeReadMs: block.activeMs,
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