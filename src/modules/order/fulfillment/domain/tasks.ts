// Câu của nguồn nhắc `package.needs_open` (Documents/21 §14.2). Thuần, không I/O.
import type { OpenPurpose } from './open-purpose.ts';

const OPEN_DETAIL: Record<OpenPurpose, string> = {
  cancel: 'Kiện cần mở: đơn đã huỷ, dỡ hàng về kệ',
  edit: 'Kiện cần mở: sàn huỷ bớt món, bỏ món ra',
  resplit: 'Kiện cần mở: sàn chia lại kiện',
  stocktake: 'Kiện cần mở: kiểm kê đếm thiếu hàng trong kiện',
  remap: 'Kiện cần mở: đổi liên kết SKU, thay món trong kiện',
};

export function needsOpenDetail(purpose: OpenPurpose | null): string {
  return purpose ? OPEN_DETAIL[purpose] : 'Kiện cần mở';
}
