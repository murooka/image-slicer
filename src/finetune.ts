/**
 * i 番目の分割線を動かせる範囲（両端を含む）。
 * 隣の分割線や画像の端と重ならないよう、1px 以上離す
 */
export function cutBounds(cuts: number[], i: number, height: number): { lo: number; hi: number } {
  return { lo: (cuts[i - 1] ?? 0) + 1, hi: (cuts[i + 1] ?? height) - 1 };
}

/** i 番目の分割線を delta px 動かした位置。cutBounds の範囲に収める */
export function nudgeCut(cuts: number[], i: number, delta: number, height: number): number {
  const { lo, hi } = cutBounds(cuts, i, height);
  return Math.min(hi, Math.max(lo, cuts[i] + delta));
}

/** 拡大図に描く範囲。s* は元画像から切り出す範囲、d* は拡大図の左上からの位置（どちらも元画像の px） */
export interface LoupeRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  dx: number;
  dy: number;
}

/**
 * 分割位置 cutY の付近を cols × rows px の拡大図に描くための範囲を求める。
 *
 * 分割位置（行 cutY - 1 と行 cutY の境目）は常に拡大図の上下の中央に置き、画像の外は描かない。
 * 横は centerX を中心にしつつ、画像からはみ出さないよう寄せる（画像の方が狭ければ中央に置く）。
 * 描く部分がなければ null。
 */
export function loupeRect(
  cutY: number,
  centerX: number,
  width: number,
  height: number,
  cols: number,
  rows: number,
): LoupeRect | null {
  const top = cutY - Math.floor(rows / 2);
  const left =
    width >= cols ? Math.min(width - cols, Math.max(0, Math.round(centerX - cols / 2))) : -Math.floor((cols - width) / 2);
  const sx = Math.max(0, left);
  const sy = Math.max(0, top);
  const sw = Math.min(width, left + cols) - sx;
  const sh = Math.min(height, top + rows) - sy;
  if (sw <= 0 || sh <= 0) return null;
  return { sx, sy, sw, sh, dx: sx - left, dy: sy - top };
}
