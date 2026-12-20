/**
 * 默认的时间来源：返回当前时间（毫秒）。测试中可替换为假的时钟。
 * @type {{ now: () => number }}
 */
export const systemClock = { now: () => Date.now() };
