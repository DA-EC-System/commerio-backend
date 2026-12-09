// Mã chặn của công ty, gian hàng phải có bước wizard lo (onboarding bán được, 09/12/2026; Documents/21 §18.10).
// Khoá onboarding đọc từ `insight/onboarding`: thêm mã chặn `company`/`shop` mà wizard không có bước thì test này đỏ.
import { describe, expect, it } from 'vitest';
import { BLOCKER_SETUP_SCOPE } from '#src/modules/channel/channel/domain/blocker.ts';
import { ONBOARDING_KEYS } from '#src/modules/insight/onboarding/domain/items.ts';

describe('BLOCKER_SETUP_SCOPE', () => {
  const entries = Object.entries(BLOCKER_SETUP_SCOPE);

  it.each(entries.filter(([, v]) => v.setupScope !== 'product'))('%s có bước onboarding lo', (_code, v) => {
    expect(v.coveredBy).toBeDefined();
    expect(ONBOARDING_KEYS as readonly string[]).toContain(v.coveredBy);
  });

  it('mã của sản phẩm không trỏ bước onboarding', () => {
    for (const [, v] of entries.filter(([, x]) => x.setupScope === 'product')) expect(v.coveredBy).toBeUndefined();
  });

  it('phí sàn do bước fee_config lo, điều kiện bán của sàn do connect_shop lo', () => {
    expect(BLOCKER_SETUP_SCOPE.fee_not_configured).toEqual({ setupScope: 'shop', coveredBy: 'fee_config' });
    expect(BLOCKER_SETUP_SCOPE.shop_not_eligible.coveredBy).toBe('connect_shop');
    expect(BLOCKER_SETUP_SCOPE.no_warehouse.coveredBy).toBe('connect_shop');
  });
});
