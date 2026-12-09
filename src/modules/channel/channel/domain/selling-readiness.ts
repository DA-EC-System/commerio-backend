// Gian hàng đã bán được trên sàn chưa (onboarding bán được, đợt 09/12/2026): kết quả kiểm của adapter lưu ở
// `channel.shops.selling_readiness`. Hàm thuần: đọc an toàn jsonb, suy kết luận.

/** Mã kiểm của sàn; cùng mã lỗi đẩy listing khi sàn từ chối (`tiktok-listing.ts`). */
export const READINESS_CODES = ['shop_not_eligible', 'no_warehouse'] as const;
export type ReadinessCode = (typeof READINESS_CODES)[number];

/** Một mục kiểm; `message` là câu cho người bán, wizard hiện nguyên văn. */
export interface ReadinessCheck {
  code: ReadinessCode;
  ok: boolean;
  message: string;
  /** Chỗ sửa ngoài app (Seller Center); null khi không có. */
  fixUrl: string | null;
}

/** Kết quả lần kiểm gần nhất. `error`: không hỏi được sàn (lỗi tạm, mất uỷ quyền): chỉ cảnh báo, không chặn. */
export interface SellingReadiness {
  checkedAt: string;
  checks: ReadinessCheck[];
  error: { message: string } | null;
}

/** `failed`: sàn trả rõ là chưa đạt (chặn hoàn tất thiết lập); `unknown`: chưa kiểm hoặc không hỏi được sàn. */
export type ReadinessVerdict = 'ok' | 'failed' | 'unknown';

export function readinessVerdict(r: SellingReadiness | null): ReadinessVerdict {
  if (!r) return 'unknown';
  if (r.checks.some((c) => !c.ok)) return 'failed';
  return r.error ? 'unknown' : 'ok';
}

export const failedChecks = (r: SellingReadiness | null): ReadinessCheck[] => (r ? r.checks.filter((c) => !c.ok) : []);

const isCode = (v: unknown): v is ReadinessCode => typeof v === 'string' && (READINESS_CODES as readonly string[]).includes(v);

/** Đọc cột jsonb; hình dạng lạ thì coi như chưa kiểm (null), mục lạ thì bỏ. */
export function sellingReadinessOf(raw: unknown): SellingReadiness | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.checkedAt !== 'string' || !Array.isArray(r.checks)) return null;
  const checks = r.checks.flatMap((c): ReadinessCheck[] => {
    if (!c || typeof c !== 'object') return [];
    const x = c as Record<string, unknown>;
    if (!isCode(x.code) || typeof x.ok !== 'boolean' || typeof x.message !== 'string') return [];
    return [{ code: x.code, ok: x.ok, message: x.message, fixUrl: typeof x.fixUrl === 'string' ? x.fixUrl : null }];
  });
  const e = r.error as Record<string, unknown> | null | undefined;
  return { checkedAt: r.checkedAt, checks, error: e && typeof e.message === 'string' ? { message: e.message } : null };
}

/** Lý do chặn "Hoàn tất thiết lập gian hàng" (409), theo thứ tự: chưa có cấu hình phí đang áp dụng, rồi sàn báo chưa bán được. */
export type SetupGate =
  | { code: 'fee_not_configured'; message: string; details: { shopId: string; target: { kind: 'shop'; field: 'fee_config' } } }
  | { code: 'shop_not_ready_to_sell'; message: string; details: { shopId: string; checks: ReadinessCheck[] } };

/** Hàm thuần: `null` là hoàn tất được. Lỗi gọi sàn (`error`) không chặn. */
export function setupGate(shopId: string, feeActive: boolean, readiness: SellingReadiness | null): SetupGate | null {
  if (!feeActive) {
    return {
      code: 'fee_not_configured',
      message: 'Gian hàng chưa có cấu hình phí sàn đang áp dụng. Soạn cấu hình phí ở bước Phí sàn (cần CEO duyệt) rồi hoàn tất',
      details: { shopId, target: { kind: 'shop', field: 'fee_config' } },
    };
  }
  const failed = failedChecks(readiness);
  if (failed.length) {
    return {
      code: 'shop_not_ready_to_sell',
      message: `Gian hàng chưa bán được trên sàn: ${failed.map((c) => c.message).join(' ')}`,
      details: { shopId, checks: failed },
    };
  }
  return null;
}
