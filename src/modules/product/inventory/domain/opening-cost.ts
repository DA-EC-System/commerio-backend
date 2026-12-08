// Giá vốn đầu kỳ của phiếu kiểm kê đầu kỳ (Documents/25 mục 7.1, Documents/21 mục 15.2 "Giá vốn đầu kỳ", Thành chốt 03/12/2026).
// Hàm thuần: không I/O.

export interface OpeningCostLine {
  countedQty: number | null;
  /** Chuỗi thập phân như cột `numeric`; `null` là chưa nhập. */
  unitCost: string | null;
}

/** Dòng có số đếm > 0 mà chưa có giá vốn. Dòng đếm 0 hay chưa đếm không cần giá. */
export function isOpeningCostMissing(l: OpeningCostLine): boolean {
  return (l.countedQty ?? 0) > 0 && l.unitCost === null;
}

/** Lỗi theo dòng khi gửi duyệt, ghi sổ: dòng thiếu giá vốn theo `isOpeningCostMissing`. */
export function missingOpeningCosts(lines: readonly OpeningCostLine[]): Record<string, string> {
  const errors: Record<string, string> = {};
  lines.forEach((l, i) => {
    if (isOpeningCostMissing(l)) errors[`lines.${i}.unitCost`] = 'Nhập giá vốn đầu kỳ cho dòng có số đếm';
  });
  return errors;
}

/** Giá của move kiểm kê đầu kỳ: phần tồn tăng tính giá vốn như một lần nhập; phần đếm thiếu không đổi giá vốn. */
export function openingMoveCost(delta: number, unitCost: string | null): string | null {
  return delta > 0 ? unitCost : null;
}
