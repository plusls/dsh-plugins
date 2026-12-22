/**
 * 阅读单位换算：把可见文字折算成 huk。
 *
 * 1 huk 等于 1 个中文汉字或 1 个英文单词。空白、标点、代码符号不计，
 * 连续拉丁字母或数字算一个单词，标识符里的下划线和英文缩写里的撇号不拆词。
 * 只做纯计算，浏览器采样和 Host 产出统计共用这一套口径。
 *
 * @module huks
 */

/** 中文汉字按字计数，拉丁字母和数字按词计数。 */
const HUK_PATTERN =
  /\p{Script=Han}|[\p{Script=Latin}\p{Number}]+(?:(?:_|['’])[\p{Script=Latin}\p{Number}]+)*/gu

/**
 * 把一段可见文字换算成 huk 数。
 *
 * 调用方需要先用可见性规则过滤掉表格、公式、隐藏元素等不统计的内容。
 * @param text - 可见文字。
 * @returns huk 数，空串或只有符号时返回 0。
 */
export function countHuks(text: string): number {
  return text.match(HUK_PATTERN)?.length ?? 0
}
