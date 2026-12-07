// 现场时间解释：所有面板/网关报来的时间都只给区间，不给绝对时刻。
// clocks 字段是 [-e, +e]，表示真实时刻落在 [t-e, t+e]。

export function errorFor(clocks, device) {
  const clock = clocks?.[device] ?? clocks?.[device?.replace(/^panel-/, '')] ?? [0, 0];
  return [Number(clock[0] ?? 0), Number(clock[1] ?? 0)];
}

export function intervalFor(clocks, device, at) {
  const [low, high] = errorFor(clocks, device);
  return { lo: Number(at) + low, hi: Number(at) + high };
}

export function spanInterval(clocks, device, span) {
  const [low, high] = errorFor(clocks, device);
  return { lo: Number(span[0]) + low, hi: Number(span[1]) + high };
}

export function overlaps(left, right) {
  return left.lo <= right.hi && right.lo <= left.hi;
}

export function overlap(left, right) {
  if (!overlaps(left, right)) return null;
  return { lo: Math.max(left.lo, right.lo), hi: Math.min(left.hi, right.hi) };
}

export function contains(outer, inner) {
  return inner.lo >= outer.lo && inner.hi <= outer.hi;
}

export function intersectMany(intervals) {
  if (!intervals.length) return null;
  let lo = -Infinity;
  let hi = Infinity;
  for (const span of intervals) {
    lo = Math.max(lo, span.lo);
    hi = Math.min(hi, span.hi);
  }
  return lo <= hi ? { lo, hi } : null;
}

export function describeInterval(span) {
  if (!span) return '无重叠';
  return span.lo === span.hi ? `[${span.lo}]` : `[${span.lo},${span.hi}]`;
}

// 观察是否落在某个时间窗口内（两者按区间相交判定）。
export function windowContains(window, span) {
  return overlaps(window, span);
}
