// Kết quả kiểm gian hàng bán được và cổng "Hoàn tất thiết lập gian hàng" (onboarding bán được, 09/12/2026).
import { describe, expect, it } from 'vitest';
import {
  type ReadinessCheck,
  readinessVerdict,
  type SellingReadiness,
  sellingReadinessOf,
  setupGate,
} from '#src/modules/channel/channel/domain/selling-readiness.ts';

const check = (code: ReadinessCheck['code'], ok: boolean): ReadinessCheck => ({ code, ok, message: `${code} ${ok}`, fixUrl: ok ? null : 'https://x' });
const result = (checks: ReadinessCheck[], error: SellingReadiness['error'] = null): SellingReadiness => ({ checkedAt: '2026-12-09T10:00:00.000Z', checks, error });
const SHOP = '00000000-0000-4000-8000-000000000001';

describe('readinessVerdict', () => {
  it('chưa kiểm là unknown', () => expect(readinessVerdict(null)).toBe('unknown'));
  it('mọi mục đạt là ok; Lazada không có mục cũng ok', () => {
    expect(readinessVerdict(result([check('shop_not_eligible', true), check('no_warehouse', true)]))).toBe('ok');
    expect(readinessVerdict(result([]))).toBe('ok');
  });
  it('có mục hỏng là failed', () => expect(readinessVerdict(result([check('no_warehouse', false)]))).toBe('failed'));
  it('không hỏi được sàn là unknown', () => expect(readinessVerdict(result([], { message: 'sàn lỗi' }))).toBe('unknown'));
});

describe('sellingReadinessOf', () => {
  it('đọc đúng bản đã lưu', () => {
    const r = result([check('no_warehouse', false)], null);
    expect(sellingReadinessOf(JSON.parse(JSON.stringify(r)))).toEqual(r);
  });
  it('hình dạng lạ thì null, mục lạ thì bỏ', () => {
    expect(sellingReadinessOf(null)).toBeNull();
    expect(sellingReadinessOf({ checks: [] })).toBeNull();
    expect(sellingReadinessOf({ checkedAt: 'x', checks: [{ code: 'la', ok: true, message: 'm' }, check('no_warehouse', true)] })).toEqual({
      checkedAt: 'x',
      checks: [check('no_warehouse', true)],
      error: null,
    });
  });
});

describe('setupGate', () => {
  it('chưa có phí đang áp dụng: fee_not_configured, chỉ tới bước phí', () => {
    expect(setupGate(SHOP, false, result([]))).toMatchObject({
      code: 'fee_not_configured',
      details: { shopId: SHOP, target: { kind: 'shop', field: 'fee_config' } },
    });
  });
  it('phí trước, rồi mới tới sàn chưa bán được', () => {
    expect(setupGate(SHOP, false, result([check('no_warehouse', false)]))?.code).toBe('fee_not_configured');
  });
  it('sàn báo hỏng: shop_not_ready_to_sell kèm đúng các mục hỏng', () => {
    const gate = setupGate(SHOP, true, result([check('shop_not_eligible', true), check('no_warehouse', false)]));
    expect(gate).toMatchObject({ code: 'shop_not_ready_to_sell', details: { shopId: SHOP, checks: [check('no_warehouse', false)] } });
  });
  it('sàn lỗi, chưa kiểm hay đạt hết: không chặn', () => {
    expect(setupGate(SHOP, true, result([], { message: 'sàn lỗi' }))).toBeNull();
    expect(setupGate(SHOP, true, null)).toBeNull();
    expect(setupGate(SHOP, true, result([check('shop_not_eligible', true)]))).toBeNull();
  });
});
