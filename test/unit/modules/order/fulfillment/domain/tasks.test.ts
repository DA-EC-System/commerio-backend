import { describe, expect, it } from 'vitest';
import { OPEN_PURPOSES } from '#src/modules/order/fulfillment/domain/open-purpose.ts';
import { needsOpenDetail } from '#src/modules/order/fulfillment/domain/tasks.ts';

describe('needsOpenDetail (package.needs_open)', () => {
  it('mỗi mục đích mở có một câu riêng', () => {
    const details = OPEN_PURPOSES.map(needsOpenDetail);
    expect(new Set(details).size).toBe(OPEN_PURPOSES.length);
    expect(needsOpenDetail('stocktake')).toBe('Kiện cần mở: kiểm kê đếm thiếu hàng trong kiện');
  });

  it('kiện không ghi mục đích thì câu chung', () => {
    expect(needsOpenDetail(null)).toBe('Kiện cần mở');
  });
});
