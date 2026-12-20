/**
 * 上报合并：把浏览器发来的段落状态并入按内容身份存放的记录，并算出这次让各个指标增加了多少。
 *
 * 段落进度是绝对值，Host 取历史最大值，所以同一内容在不同会话、不同设备或 fork 分支里
 * 只会被算作一份首读。已经完成的段落再收到不能抬高首读上限的进度，就算回读。
 * 活跃时间按段落合并前的完成状态归类：已完成且这一批没有新增首读的记为回读时间。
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
  readonly first_seen_day: string
  readonly last_at: number
}

/** 一次段落合并对会话贡献的增量，按天写入 session_days。 */
interface SessionAdds {
  readonly readChars: number
  readonly completedChars: number
  readonly messages: number
}

function emptyDelta(): MergeResult {
  return {
    readChars: 0,
    completedChars: 0,
    rereadChars: 0,
    revisits: 0,
    messages: 0,
    activeReadMs: 0,
    activeRereadMs: 0,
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
 * @param key - 段落身份。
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
    first_seen_day: textField(row, 'first_seen_day'),
    last_at: numberField(row, 'last_at'),
  }
}

/**
 * 判断一条消息是否已经计过消息数。用独立的 messages 表而不是 blocks 表，
 * 因为 blocks 会被清理，清理之后同一条消息会被重新计一次。
 * @param db - 数据库连接。
 * @param message - 内容身份。
 * @param now - 记录时刻，毫秒。
 * @returns 这是不是这条消息第一次产生读入。
 */
function claimMessage(db: DatabaseSync, message: string, now: number): boolean {
  if (db.prepare('SELECT 1 FROM messages WHERE message_key = ?').get(message) !== undefined)
    return false
  db.prepare('INSERT INTO messages (message_key, first_seen_at) VALUES (?, ?)').run(message, now)
  return true
}

/**
 * 把段落贡献累计到会话维度。会话表只存项目与最近活动时间，贡献按天上限保留，
 * 排行查询只取最近两周的日期行。
 * @param db - 数据库连接，调用方负责事务。
 * @param sessionId - 会话标识；为空时不记录。
 * @param project - 会话工作目录，可能为空。
 * @param day - 贡献归属的日期键。
 * @param now - 活动时刻，毫秒。
 * @param adds - 本次贡献；全为 0 时只刷新已有记录的最后活动时间。
 */
function addSession(
  db: DatabaseSync,
  sessionId: string,
  project: string,
  day: string,
  now: number,
  adds: SessionAdds,
): void {
  if (sessionId === '') return
  db.prepare(
    `INSERT INTO sessions (session_id, project, last_at) VALUES (?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       project = CASE WHEN excluded.project = '' THEN project ELSE excluded.project END,
       last_at = excluded.last_at`,
  ).run(sessionId, project, now)
  const total = adds.readChars + adds.completedChars + adds.messages
  if (total === 0) {
    db.prepare('UPDATE session_days SET last_at = ? WHERE session_id = ? AND day = ?').run(
      now,
      sessionId,
      day,
    )
    return
  }
  db.prepare(
    `INSERT INTO session_days (session_id, day, read_chars, completed_chars, messages, last_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id, day) DO UPDATE SET
       read_chars = read_chars + excluded.read_chars,
       completed_chars = completed_chars + excluded.completed_chars,
       messages = messages + excluded.messages,
       last_at = excluded.last_at`,
  ).run(sessionId, day, adds.readChars, adds.completedChars, adds.messages, now)
}
interface BlockMerge {
  readonly delta: MergeResult
}

/**
 * 合并一个段落。首读进度取全局最大值，完成状态只在第一次达标时记一次；
 * 完成后的增量记回读，时间按合并前的完成状态归类。
 * @param db - 数据库连接，调用方负责事务。
 * @param block - 这一批里该段落的增量与绝对进度。
 * @param day - 上报归属的日期。
 * @param now - 合并时刻，毫秒。
 * @returns 该段落贡献的增量。
 */
function mergeBlock(db: DatabaseSync, block: IngestBlock, day: string, now: number): BlockMerge {
  const row = readBlock(db, block.key)

  if (row === undefined) {
    // 只有时间、没有新进度的条目不建记录：时间只计入当天汇总。
    const readChars = block.delta === 0 ? 0 : Math.min(block.progress, block.chars)
    if (readChars <= 0) return { delta: { ...emptyDelta(), activeReadMs: block.activeMs } }
    const completed = readChars >= COMPLETE_RATIO * block.chars
    // 一条消息可能有多个段落，消息数只在它第一次产生读入时计一次。
    const messages = claimMessage(db, block.message, now) ? 1 : 0
    const completedChars = completed ? block.chars : 0
    db.prepare(
      'INSERT INTO blocks (key, message_key, chars, read_chars, completed, completed_chars, revisits, first_seen_day, last_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)',
    ).run(
      block.key,
      block.message,
      block.chars,
      readChars,
      completed ? 1 : 0,
      completedChars,
      day,
      now,
    )
    addSession(db, block.sessionId, block.project, day, now, {
      readChars,
      completedChars,
      messages,
    })
    return {
      delta: {
        ...emptyDelta(),
        readChars,
        completedChars,
        messages,
        activeReadMs: block.activeMs,
      },
    }
  }

  const completedBefore = row.completed === 1
  const chars = Math.max(row.chars, block.chars)
  const progress = Math.min(block.progress, chars)
  const readAdd = Math.max(0, progress - row.read_chars)
  const newRead = row.read_chars + readAdd
  const completed = completedBefore || newRead >= COMPLETE_RATIO * chars
  const completedChars = completedBefore ? row.completed_chars : completed ? chars : 0
  const completedAdd = completedBefore ? 0 : completedChars
  const rereadAdd = completedBefore ? Math.max(0, block.delta - readAdd) : 0
  // 重读次数由客户端标记「本状态第一次产生正进度」决定，重复投递做不到重复计。
  const visits = completedBefore && block.firstProgress && block.delta > 0 ? 1 : 0
  db.prepare(
    'UPDATE blocks SET chars = ?, read_chars = ?, completed = ?, completed_chars = ?, revisits = revisits + ?, last_at = ? WHERE key = ?',
  ).run(chars, newRead, completed ? 1 : 0, completedChars, visits, now, block.key)
  addSession(db, block.sessionId, block.project, day, now, {
    readChars: readAdd,
    completedChars: completedAdd,
    messages: 0,
  })
  // 已完成且这一批没有新增首读进度时，时间记到回读。
  const rereadTime = completedBefore && readAdd === 0
  return {
    delta: {
      ...emptyDelta(),
      readChars: readAdd,
      completedChars: completedAdd,
      rereadChars: rereadAdd,
      revisits: visits,
      activeReadMs: rereadTime ? 0 : block.activeMs,
      activeRereadMs: rereadTime ? block.activeMs : 0,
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
  db.prepare('INSERT INTO days (day) VALUES (?) ON CONFLICT(day) DO NOTHING').run(day)
  db.prepare(
    `UPDATE days SET read_chars = read_chars + ?, completed_chars = completed_chars + ?, reread_chars = reread_chars + ?,
     typed_chars = typed_chars + ?, active_read_ms = active_read_ms + ?, active_reread_ms = active_reread_ms + ?,
     active_typing_ms = active_typing_ms + ?, messages = messages + ?, revisits = revisits + ?, switches = switches + ?
     WHERE day = ?`,
  ).run(
    result.readChars,
    result.completedChars,
    result.rereadChars,
    batch.typedChars,
    result.activeReadMs,
    result.activeRereadMs,
    batch.activeTypingMs,
    result.messages,
    result.revisits,
    batch.switches,
    day,
  )
}

function addSlot(
  db: DatabaseSync,
  day: string,
  slot: number,
  result: MergeResult,
  batch: IngestBatch,
): void {
  db.prepare('INSERT INTO slots (day, slot) VALUES (?, ?) ON CONFLICT(day, slot) DO NOTHING').run(
    day,
    slot,
  )
  db.prepare(
    `UPDATE slots SET read_chars = read_chars + ?, reread_chars = reread_chars + ?, typed_chars = typed_chars + ?,
     active_read_ms = active_read_ms + ?, active_reread_ms = active_reread_ms + ?, active_typing_ms = active_typing_ms + ?,
     switches = switches + ? WHERE day = ? AND slot = ?`,
  ).run(
    result.readChars,
    result.rereadChars,
    batch.typedChars,
    result.activeReadMs,
    result.activeRereadMs,
    batch.activeTypingMs,
    batch.switches,
    day,
    slot,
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
    // 会话目录可能比段落晚到。把同会话里还空着的项目补上，否则排行永远归不到项目。
    const projects = new Map<string, string>()
    for (const block of batch.blocks) {
      if (block.project !== '') projects.set(block.sessionId, block.project)
    }
    for (const [sessionId, project] of projects) {
      db.prepare("UPDATE sessions SET project = ? WHERE session_id = ? AND project = ''").run(
        project,
        sessionId,
      )
    }
    addDay(db, batch.day, total, batch)
    addSlot(db, batch.day, batch.slot, total, batch)
    db.exec('COMMIT')
    return total
  } catch (error) {
    // BEGIN 本身可能因写锁超时而失败，此时没有活动事务，ROLLBACK 会再抛一个错误
    // 把真正的原因盖掉。
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 没有活动事务可回滚 */
    }
    throw error
  }
}
