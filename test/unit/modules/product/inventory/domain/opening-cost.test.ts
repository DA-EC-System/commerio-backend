import { describe, expect, it } from 'vitest';
import { missingOpeningCosts, openingMoveCost } from '#src/modules/product/inventory/domain/opening-cost.ts';

describe('missingOpeningCosts', () => {
  it('báo lỗi theo dòng khi số đếm > 0 mà chưa có giá vốn', () => {
    expect(
      missingOpeningCosts([
        { countedQty: 3, unitCost: '50000.00' },
        { countedQty: 2, unitCost: null },
      ]),
    ).toEqual({ 'lines.1.unitCost': expect.any(String) });
  });

  it('dòng đếm 0 hoặc chưa đếm không cần giá vốn', () => {
    expect(
      missingOpeningCosts([
        { countedQty: 0, unitCost: null },
        { countedQty: null, unitCost: null },
      ]),
    ).toEqual({});
  });

  it('giá 0 đồng là đã nhập', () => {
    expect(missingOpeningCosts([{ countedQty: 5, unitCost: '0' }])).toEqual({});
  });
});

describe('openingMoveCost', () => {
  it('phần tồn tăng mang giá vốn đã nhập', () => {
    expect(openingMoveCost(4, '12000.00')).toBe('12000.00');
  });

  it('phần đếm thiếu hoặc không đổi không mang giá, giá vốn bình quân giữ nguyên', () => {
    expect(openingMoveCost(-2, '12000.00')).toBeNull();
    expect(openingMoveCost(0, '12000.00')).toBeNull();
  });
});
