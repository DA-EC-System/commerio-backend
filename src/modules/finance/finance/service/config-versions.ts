// Phiên bản cấu hình tiền (#118, #230, Documents/21 §21.4): soạn, chạy thử, gửi duyệt, duyệt (người thứ hai), tự áp
// dụng đúng ngày bằng việc nền, hết hiệu lực (`superseded`) khi bản sau cùng ô có hiệu lực. Sổ tiền (#116) chọn phiên
// bản theo ngày kiện giao bằng `getEffectiveConfig`. Bản có ngày hiệu lực đã qua (hồi tố, bản sửa lỗi) khi sang
// `active` thì ghi dòng `adjustment` cho các kiện trong khoảng hồi tố (25 §10.4, `postRetroactive`).
import { Decimal } from 'decimal.js';
import { withCompany, withSessionLock } from '../../../../shared/db/client.ts';
import { AppError } from '../../../../shared/errors/app-error.ts';
import { moduleOfPermission } from '../../../../shared/auth/authorize.ts';
import { logger } from '../../../../shared/logger.ts';
import { assertTransition, canSelfApprove, getStatusHistory, publishEvent, recordTransition } from '../../../core/index.ts';
import {
  addDays,
  type ConfigAction,
  type ConfigKind,
  configLabel,
  type QuickKind,
  type ConfigPayload,
  configMachine,
  type ConfigStatus,
  feePctOf,
  outputVatPctOf,
  parsePayload,
  pickEffective,
  placeInTimeline,
  taxPctOf,
  vnDate,
} from '../domain/config-version.ts';
import {
  configDraftsOfDelivered,
  type Draft,
  type FeeCategoryPathsOf,
  type FeeLine,
  feeLinesOf,
  type LedgerKind,
  netRevenuePortions,
  outputVatOf,
  postReturned,
  RETRO_KINDS,
  sumDrafts,
} from '../domain/ledger.ts';
import {
  type ConfigFilter,
  type ConfigRow,
  findCell,
  findConfig,
  findConfigs,
  findDueScheduledAnyCompany,
  insertConfig,
  lockCells,
  netRevenueLinesSince,
  retroSources,
  type RetroSource,
  setEffectiveTo,
  sumLedgerSince,
  updateConfig,
} from '../repository/config-versions.ts';
import { insertEntries, packageLinesOf } from '../repository/ledger.ts';
import { type FeeTemplateRow, findFeeTemplate } from '../repository/fee-templates.ts';
import type { FinanceContext, ShopInfo } from './settlement-views.ts';
import { isUuid, notFound, type Page, paginate, userRef } from './views.ts';

const ENTITY = 'config_versions';
const LIVE: readonly ConfigStatus[] = ['scheduled', 'active'];

export interface Caller {
  companyId: string;
  accountId: string;
  permissions: readonly string[];
  enabledModules: readonly string[];
}

export interface ConfigInput {
  kind: ConfigKind;
  shopId?: string;
  payload: unknown;
  effectiveFrom: string;
  supersedesId?: string;
  isCorrection?: boolean;
  retroactiveFrom?: string;
  templateId?: string;
}

const invalid = (errors: Record<string, string>) => new AppError(422, 'validation_failed', 'Dữ liệu gửi lên không hợp lệ', { errors });
const conflict = (row: ConfigRow) => new AppError(409, 'version_conflict', 'Phiên bản cấu hình đã được người khác sửa', { current: row.version });
const overlap = () => new AppError(409, 'config_overlap', 'Đã có phiên bản cùng gian hàng, cùng loại, cùng ngày hiệu lực');

function checkPayload(kind: ConfigKind, payload: unknown): ConfigPayload {
  const parsed = parsePayload(kind, payload);
  if (parsed.success) return parsed.data;
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) errors[['payload', ...issue.path.map(String)].join('.')] ??= issue.message;
  throw invalid(errors);
}

/** Biểu phí mẫu nguồn của bản (§21.6) và cờ mẫu đã đổi sau đó (chỉ bản `active`). */
async function templateRef(row: ConfigRow, templates: Map<string, Promise<FeeTemplateRow | undefined>>) {
  if (!row.sourceTemplateId) return { sourceTemplate: null, templateOutdated: false };
  const id = row.sourceTemplateId;
  if (!templates.has(id)) templates.set(id, findFeeTemplate(id));
  const t = await templates.get(id)!;
  if (!t) return { sourceTemplate: null, templateOutdated: false };
  return {
    sourceTemplate: { id: t.id, platform: t.platform, shopType: t.shopType, version: row.sourceTemplateVersion! },
    templateOutdated: row.status === 'active' && t.version > row.sourceTemplateVersion!,
  };
}

/**
 * Gian hàng của phí sàn phải là gian hàng của công ty (`ctx.shopsOf` của channel chạy trong `withCompany`, RLS); không
 * có thì 422 `errors.shopId`. Thiếu cổng channel (module tách riêng) thì không kiểm.
 */
async function checkShop(ctx: FinanceContext, shopId: string): Promise<ShopInfo | undefined> {
  if (!ctx.shopsOf) return undefined;
  const shop = (await ctx.shopsOf([shopId])).get(shopId);
  if (!shop) throw invalid({ shopId: 'Không tìm thấy gian hàng' });
  return shop;
}

/** Biểu phí mẫu chọn khi soạn phải có và cùng sàn với gian hàng (§21.6); sai thì 422 `errors.templateId`. */
async function checkTemplate(templateId: string, shop: ShopInfo | undefined): Promise<FeeTemplateRow> {
  const template = isUuid(templateId) ? await findFeeTemplate(templateId) : undefined;
  if (!template) throw invalid({ templateId: 'Không tìm thấy biểu phí mẫu' });
  if (shop && shop.platform !== template.platform) throw invalid({ templateId: 'Biểu phí mẫu của sàn khác gian hàng' });
  return template;
}

/**
 * `categoryRates` của phí sàn trỏ category có trong cây đã đồng bộ của sàn của gian hàng (Documents/21 §21.4); sai thì
 * 422 theo ô. Thiếu cổng channel (test đơn vị, module tách riêng) thì không kiểm.
 */
async function checkCategoryRates(ctx: FinanceContext, shopId: string | null, payload: ConfigPayload): Promise<void> {
  const rates = (payload as ConfigPayload<'fee'>).categoryRates;
  if (!rates?.length || !shopId || !ctx.knownPlatformCategories || !ctx.shopsOf) return;
  const shop = (await ctx.shopsOf([shopId])).get(shopId);
  if (!shop) return;
  const known = await ctx.knownPlatformCategories(shop.platform, rates.map((r) => r.externalCategoryId));
  const errors: Record<string, string> = {};
  rates.forEach((r, i) => {
    if (!known.has(r.externalCategoryId)) errors[`payload.categoryRates.${i}.externalCategoryId`] = 'Không có category này trong danh mục của sàn';
  });
  if (Object.keys(errors).length) throw invalid(errors);
}

/** `FinanceConfig` của §21.4. `statusHistory` chỉ có ở bản chi tiết (R7). */
async function view(
  row: ConfigRow,
  names = new Map<string, Promise<{ id: string; name: string } | null>>(),
  templates = new Map<string, Promise<FeeTemplateRow | undefined>>(),
) {
  return {
    id: row.id,
    kind: row.kind,
    shopId: row.shopId,
    payload: row.payload as ConfigPayload,
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo,
    supersedesId: row.supersedesId,
    isCorrection: row.isCorrection,
    retroactiveFrom: row.retroactiveFrom,
    status: row.status,
    statusReason: row.statusReason,
    createdBy: await userRef(row.createdBy, names),
    approvedBy: await userRef(row.approvedBy, names),
    selfApproved: row.selfApproved,
    dryRun: (row.dryRunResult as DryRun | null) ?? null,
    ...(await templateRef(row, templates)),
    createdAt: row.createdAt.toISOString(),
    version: row.version,
  };
}

async function detail(row: ConfigRow) {
  return { ...(await view(row)), statusHistory: await getStatusHistory(ENTITY, row.id) };
}

async function load(id: string, lock?: 'update'): Promise<ConfigRow> {
  const row = isUuid(id) ? await findConfig(id, lock) : undefined;
  if (!row) throw notFound('phiên bản cấu hình');
  return row;
}

export function listConfigs(companyId: string, q: ConfigFilter & Page) {
  return withCompany(companyId, async () => {
    const { slice, ...pageInfo } = paginate(await findConfigs(q), q, () => []);
    const names = new Map();
    const templates = new Map();
    return { items: await Promise.all(slice.map((r) => view(r, names, templates))), ...pageInfo };
  });
}

export function getConfig(companyId: string, id: string) {
  return withCompany(companyId, async () => detail(await load(id)));
}

export function createConfig(ctx: FinanceContext, caller: Caller, input: ConfigInput) {
  return withCompany(caller.companyId, async () => {
    const errors: Record<string, string> = {};
    if ((input.kind === 'fee') !== !!input.shopId) errors.shopId = input.kind === 'fee' ? 'Phí sàn cần gian hàng' : 'Chỉ phí sàn mới gắn gian hàng';
    if (input.retroactiveFrom && !input.isCorrection) errors.retroactiveFrom = 'Chỉ bản sửa lỗi mới ghi hồi tố';
    if (input.isCorrection && !input.supersedesId) errors.supersedesId = 'Bản sửa lỗi cần bản bị sửa';
    if (input.supersedesId && !input.isCorrection) errors.supersedesId = 'Chỉ bản sửa lỗi mới ghi bản bị sửa';
    if (input.templateId && input.kind !== 'fee') errors.templateId = 'Chỉ phí sàn mới dựng từ biểu phí mẫu';
    if (Object.keys(errors).length) throw invalid(errors);
    const payload = checkPayload(input.kind, input.payload);
    const shop = input.shopId ? await checkShop(ctx, input.shopId) : undefined;
    await checkCategoryRates(ctx, input.shopId ?? null, payload);
    const template = input.templateId ? await checkTemplate(input.templateId, shop) : undefined;
    if (input.supersedesId) {
      const target = isUuid(input.supersedesId) ? await findConfig(input.supersedesId) : undefined;
      if (!target || target.kind !== input.kind || target.shopId !== (input.shopId ?? null))
        throw invalid({ supersedesId: 'Bản bị sửa không có hoặc khác loại, khác gian hàng' });
      await checkCorrection(target, input.effectiveFrom);
    }
    const row = await insertConfig({
      companyId: caller.companyId,
      kind: input.kind,
      shopId: input.shopId ?? null,
      payload,
      effectiveFrom: input.effectiveFrom,
      supersedesId: input.supersedesId ?? null,
      isCorrection: input.isCorrection ?? false,
      retroactiveFrom: input.retroactiveFrom ?? null,
      sourceTemplateId: template?.id ?? null,
      sourceTemplateVersion: template?.version ?? null,
      createdBy: caller.accountId,
    });
    await recordTransition({ entityType: ENTITY, entityId: row.id, from: null, to: 'draft', action: 'create', actorId: caller.accountId });
    return detail(row);
  });
}

/** Sửa nội dung, ngày hiệu lực; chỉ bản nháp. Sửa thì kết quả chạy thử cũ hết giá trị. */
export function updateDraft(ctx: FinanceContext, caller: Caller, id: string, input: { version: number; payload: unknown; effectiveFrom: string }) {
  return withCompany(caller.companyId, async () => {
    const row = await load(id, 'update');
    if (row.version !== input.version) throw conflict(row);
    if (row.status !== 'draft') throw new AppError(409, 'invalid_transition', 'Chỉ sửa được phiên bản nháp', { current: row.status });
    const payload = checkPayload(row.kind, input.payload);
    await checkCategoryRates(ctx, row.shopId, payload);
    if (row.supersedesId) await checkCorrectionOf(row, input.effectiveFrom);
    const updated = await updateConfig(row.id, row, { payload, effectiveFrom: input.effectiveFrom, dryRunResult: null });
    if (!updated) throw conflict(row);
    return detail(updated);
  });
}

/**
 * Bản sửa lỗi (25 §10.4 "phiên bản sửa lỗi, ghi rõ thay cho bản nào"; E148 "Tạo phiên bản sửa lỗi cùng ngày hiệu lực"):
 * chỉ thay bản đã áp dụng (`active`, `superseded`) chưa có bản sửa lỗi nào khác đã áp, và cùng ngày hiệu lực với bản
 * đó. Bản đã duyệt mà chưa tới ngày (`scheduled`) thì huỷ rồi soạn bản mới (§10.4 "Phiên bản đã duyệt không sửa được;
 * muốn đổi thì tạo phiên bản mới", huỷ được trước ngày hiệu lực). Kiểm lúc tạo, sửa nháp, gửi duyệt, duyệt.
 */
async function checkCorrection(target: ConfigRow, effectiveFrom: string, selfId?: string): Promise<void> {
  if (target.status !== 'active' && target.status !== 'superseded')
    throw new AppError(422, 'invalid_correction_target', 'Chỉ sửa lỗi được bản đã áp dụng; bản chưa tới ngày hiệu lực thì huỷ rồi soạn bản mới', {
      errors: { supersedesId: 'Bản bị sửa chưa áp dụng' },
    });
  const applied = await findCell(target.kind, target.shopId, ['active', 'superseded']);
  if (applied.some((v) => v.supersedesId === target.id && v.id !== selfId))
    throw new AppError(422, 'invalid_correction_target', 'Bản này đã có bản sửa lỗi áp dụng; hãy sửa lỗi bản đó', {
      errors: { supersedesId: 'Bản bị sửa đã có bản sửa lỗi' },
    });
  if (target.effectiveFrom !== effectiveFrom)
    throw new AppError(422, 'correction_date_mismatch', 'Bản sửa lỗi phải cùng ngày hiệu lực với bản bị sửa', {
      errors: { effectiveFrom: `Bản sửa lỗi phải có hiệu lực từ ${target.effectiveFrom}` },
    });
}

async function checkCorrectionOf(row: ConfigRow, effectiveFrom = row.effectiveFrom!): Promise<void> {
  const target = await findConfig(row.supersedesId!);
  if (!target) throw invalid({ supersedesId: 'Bản bị sửa không có' });
  await checkCorrection(target, effectiveFrom, row.id);
}

export interface DryRun {
  at: string;
  rows: {
    shopId: string;
    shopName: string | null;
    /** Tổng phí % theo hoa hồng mặc định (`categoryRates` không tính, Documents/21 §21.4). */
    feePct: number | null;
    /** Số dòng hoa hồng theo category của bản này; null khi không phải phí sàn. */
    categoryCount: number | null;
    taxPct: number | null;
    /** Cần giá theo sàn của C2 (#104): null tới khi có. */
    listingsRepriced: number | null;
    belowFloor: number | null;
  }[];
  profit30: { now: number; next: number };
}

/**
 * Chạy thử, không ghi sổ: lãi 30 ngày gần nhất theo sổ tiền (`now`) và lãi nếu áp phiên bản này cho cả 30 ngày
 * (`next`). Phí sàn đổi bao nhiêu phần trăm thì lãi đổi bấy nhiêu phần trăm doanh thu. Thuế đi cùng một hàm với lãi
 * theo đơn: thuế sàn khấu trừ như `configDraftsOfDelivered` (hộ kinh doanh, cá nhân), GTGT đầu ra bỏ khỏi doanh thu
 * thuần như `outputVatOf` (doanh nghiệp), theo phiên bản áp ở ngày giao của từng phần dòng (`netRevenuePortions`).
 */
async function computeDryRun(ctx: FinanceContext, row: ConfigRow, now: Date): Promise<DryRun> {
  const today = vnDate(now);
  const shopFilter = row.kind === 'fee' ? row.shopId! : undefined;
  const from = addDays(today, -30);
  const { total, revenue } = await sumLedgerSince(from, shopFilter);
  const { live, estimates } = await netRevenueLinesSince(from, shopFilter);
  const groups = netRevenuePortions(live, estimates);
  const configAt = memoConfig();
  const taxAt = async (day: string, proposed: boolean) => {
    const regime = (await configAt('tax_regime', null, day))?.payload;
    const rules = (await configAt('tax_rules', null, day))?.payload;
    if (!proposed) return { regime, rules };
    if (row.kind === 'tax_regime') return { regime: row.payload as ConfigPayload<'tax_regime'>, rules };
    if (row.kind === 'tax_rules') return { regime, rules: row.payload as ConfigPayload<'tax_rules'> };
    return { regime, rules };
  };
  /** GTGT đầu ra trong một nhóm dòng (doanh nghiệp) và thuế sàn khấu trừ trên doanh thu (hộ, cá nhân). */
  const taxOf = (g: { kind: LedgerKind; amount: string }, t: { regime?: ConfigPayload<'tax_regime'>; rules?: ConfigPayload<'tax_rules'> }) => ({
    vat: outputVatOf({ kind: g.kind, amount: g.amount, outputVatPct: outputVatPctOf(t.regime, t.rules) }),
    withheld: g.kind === 'revenue' ? sumDrafts(configDraftsOfDelivered(g.amount, { regime: version(t.regime), rules: version(t.rules) }, 0)).negated() : new Decimal(0),
  });
  // `now` giữ số của sổ (thuế khấu trừ đã là dòng, kể cả số thật sau quyết toán), chỉ bỏ GTGT đầu ra. `next` thêm phần
  // thuế khấu trừ đổi đi nếu áp bản này.
  let current = new Decimal(total);
  let next = new Decimal(total);
  for (const g of groups) {
    const was = taxOf(g, await taxAt(g.day, false));
    const will = taxOf(g, await taxAt(g.day, true));
    current = current.minus(was.vat);
    next = next.minus(will.vat).minus(will.withheld.minus(was.withheld));
  }
  let feePct: number | null = null;
  let taxPct: number | null = null;
  if (row.kind === 'fee') {
    const cur = await effectiveIn('fee', row.shopId, today);
    feePct = feePctOf(row.payload as ConfigPayload<'fee'>);
    const was = cur ? feePctOf(cur.payload as ConfigPayload<'fee'>) : 0;
    next = next.minus(new Decimal(revenue).times(feePct - was).div(100));
  } else if (row.kind === 'tax_rules') {
    taxPct = taxPctOf(row.payload as ConfigPayload<'tax_rules'>);
  }
  const rows: DryRun['rows'] = [];
  if (row.shopId) {
    const shop = ctx.shopsOf ? (await ctx.shopsOf([row.shopId])).get(row.shopId) : undefined;
    rows.push({
      shopId: row.shopId,
      shopName: shop?.shopName ?? null,
      feePct,
      categoryCount: row.kind === 'fee' ? ((row.payload as ConfigPayload<'fee'>).categoryRates?.length ?? 0) : null,
      taxPct,
      listingsRepriced: null,
      belowFloor: null,
    });
  }
  return { at: now.toISOString(), rows, profit30: { now: current.round().toNumber(), next: next.round().toNumber() } };
}

/** Bọc payload thành `Version` cho hàm ghi sổ (id không dùng khi chỉ tính tổng). */
const version = <P>(payload: P | undefined) => (payload ? { id: '', payload } : undefined);

export function dryRunConfig(ctx: FinanceContext, caller: Caller, id: string, version: number, now = new Date()) {
  return withCompany(caller.companyId, async () => {
    const row = await load(id, 'update');
    if (row.version !== version) throw conflict(row);
    if (row.status !== 'draft') throw new AppError(409, 'invalid_transition', 'Chỉ chạy thử phiên bản nháp', { current: row.status });
    const updated = await updateConfig(row.id, row, { dryRunResult: await computeDryRun(ctx, row, now) });
    if (!updated) throw conflict(row);
    return detail(updated);
  });
}

/** Bản đang áp cho một ngày trong ô (trong `withCompany` của bên gọi). */
async function effectiveIn(kind: ConfigKind, shopId: string | null, day: string): Promise<ConfigRow | undefined> {
  return pickEffective(await findCell(kind, shopId, ['active', 'superseded']), day);
}

/**
 * Phiên bản áp cho một ngày (sổ tiền #116 chọn theo ngày kiện giao; mỗi dòng sổ lưu `id` đã dùng). Gọi trong
 * `withCompany` của bên gọi. Không có bản nào thì `undefined`.
 */
export async function getEffectiveConfig<K extends ConfigKind>(
  kind: K,
  shopId: string | null,
  day: string,
): Promise<{ id: string; payload: ConfigPayload<K>; createdBy: string | null } | undefined> {
  const row = await effectiveIn(kind, shopId, day);
  return row && { id: row.id, payload: row.payload as ConfigPayload<K>, createdBy: row.createdBy };
}

/**
 * Ô phải khoá riêng khi đổi trạng thái một bản: ô của nó; bản nhóm thuế khoá cả hai ô thuế vì thuế khấu trừ, GTGT đầu
 * ra tính từ cả loại hình và quy tắc (áp hai bản thuế song song thì bản sau quét hồi tố thấy bản trước).
 */
const cellsOf = (row: ConfigRow): (readonly [ConfigKind, string | null])[] =>
  row.kind === 'tax_regime' || row.kind === 'tax_rules'
    ? [
        ['tax_regime', null],
        ['tax_rules', null],
      ]
    : [[row.kind, row.shopId]];

/** Nhãn nhật ký của phiên bản (#352): tên gian hàng qua `ctx.shopsOf`, gian hàng không còn thì bỏ tên. */
async function configLabelOf(ctx: FinanceContext, row: ConfigRow): Promise<string> {
  const shop = row.shopId && ctx.shopsOf ? (await ctx.shopsOf([row.shopId])).get(row.shopId) : undefined;
  return configLabel(row.kind, shop?.shopName ?? null, row.effectiveFrom);
}

/** Thao tác người dùng theo máy trạng thái (§21.4). Duyệt bản đã tới ngày thì áp dụng ngay. */
export function actOnConfig(
  ctx: FinanceContext,
  caller: Caller,
  id: string,
  action: ConfigAction,
  input: { version: number; reason?: string },
  now = new Date(),
) {
  return overlapAsConflict(actOnConfigTx(ctx, caller, id, action, input, now));
}

/** Lỗi `config_versions_no_overlap` (23P01) còn lọt qua kiểm tra của service thì trả 409 `config_overlap`, không 500. */
async function overlapAsConflict<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    const pg = (e: unknown) => e as { code?: string; constraint?: string; cause?: unknown } | undefined;
    const cause = pg(err)?.code ? pg(err) : pg(pg(err)?.cause);
    if (cause?.code === '23P01' && cause.constraint === 'config_versions_no_overlap') throw overlap();
    throw err;
  }
}

function actOnConfigTx(ctx: FinanceContext, caller: Caller, id: string, action: ConfigAction, input: { version: number; reason?: string }, now: Date) {
  return withCompany(caller.companyId, async () => {
    const row = await load(id);
    await lockCells(cellsOf(row));
    const locked = await load(id, 'update');
    if (locked.version !== input.version) throw conflict(locked);
    const today = vnDate(now);
    const { to, selfApproved } = assertTransition(configMachine, locked.status, action, {
      actor: { accountId: caller.accountId, permissions: caller.permissions, enabledModules: caller.enabledModules },
      record: { createdBy: locked.createdBy, effectiveFrom: locked.effectiveFrom, today },
      reason: input.reason ?? null,
      canSelfApprove: action === 'approve' ? await canSelfApprove(caller.accountId) : false,
      view: await view(locked),
    });
    if (action === 'submit' && !locked.dryRunResult)
      throw new AppError(422, 'dry_run_required', 'Cần chạy thử trước khi gửi duyệt');
    if ((action === 'submit' || action === 'approve') && locked.supersedesId) await checkCorrectionOf(locked);

    let effectiveTo: string | null = null;
    if (action === 'submit' || action === 'approve') {
      const placed = placeInTimeline(await findCell(locked.kind, locked.shopId, LIVE), {
        effectiveFrom: locked.effectiveFrom!,
        supersedesId: locked.supersedesId,
      });
      if (placed.overlap) throw overlap();
      if (action === 'approve') {
        effectiveTo = placed.effectiveTo;
        if (placed.predecessor) await setEffectiveTo(placed.predecessor.id, addDays(locked.effectiveFrom!, -1));
      }
    }
    const reason = input.reason?.trim() || null;
    // Duyệt bản đã tới ngày thì áp ngay. Bản bị sửa lỗi (E148) phải rời dòng thời gian trước khi bản này vào
    // `scheduled`, không thì hai khoảng ngày chồng nhau vi phạm `config_versions_no_overlap`.
    const activateNow = action === 'approve' && locked.effectiveFrom! <= today;
    const superseded = activateNow ? await supersedeOld(locked) : null;
    const updated = await updateConfig(locked.id, locked, {
      status: to,
      statusReason: reason ?? locked.statusReason,
      ...(action === 'approve' && { approvedBy: caller.accountId, approvedAt: now, selfApproved, effectiveTo }),
      ...(action === 'request_changes' && { dryRunResult: null }),
    });
    if (!updated) throw conflict(locked);
    await recordTransition({
      entityType: ENTITY,
      entityId: locked.id,
      from: locked.status,
      to,
      action,
      actorId: caller.accountId,
      reason,
      selfApproved,
      audit: { entityType: 'finance.config_versions', label: await configLabelOf(ctx, locked) },
    });
    // Sau khi bản này rời `scheduled`: nới bản trước khi bản này còn trong ràng buộc `config_versions_no_overlap` là chồng ngày.
    if (action === 'cancel' && locked.status === 'scheduled') await reopenPredecessor(locked);

    const result = activateNow ? await activate(updated, today, superseded, ctx.feeCategoryPathsOf) : updated;
    return detail(result);
  });
}

/** Huỷ bản đã duyệt: bản đứng trước (đã bị cắt ngày kết thúc vì bản này) chạy tiếp tới bản sau nữa. */
async function reopenPredecessor(cancelled: ConfigRow): Promise<void> {
  const live = (await findCell(cancelled.kind, cancelled.shopId, LIVE)).filter((v) => v.id !== cancelled.id);
  const before = live.find((v) => v.effectiveTo === addDays(cancelled.effectiveFrom!, -1));
  if (before) await setEffectiveTo(before.id, cancelled.effectiveTo);
}

/**
 * `scheduled` → `active` (hệ thống), trong giao dịch và khoá ô của bên gọi. Bản `active` cùng ô đã kết thúc trước ngày
 * này, và bản bị sửa lỗi, sang `superseded`. Ngày hiệu lực đã qua thì ghi điều chỉnh hồi tố (`postRetroactive`). Phát
 * `finance.fee_config_activated`.
 */
async function activate(row: ConfigRow, today: string, retired: string | null = null, categoryPathsOf?: FeeCategoryPathsOf): Promise<ConfigRow> {
  const superseded = (await supersedeOld(row)) ?? retired;
  const active = await updateConfig(row.id, row, { status: 'active' });
  if (!active) throw conflict(row);
  await recordTransition({ entityType: ENTITY, entityId: row.id, from: 'scheduled', to: 'active', action: 'activate', actorId: null });
  await supersedeEnded(row, today);
  await postRetroactive(active, today, categoryPathsOf);
  await publishEvent({
    type: 'finance.fee_config_activated',
    aggregateId: row.id,
    payload: { configVersionId: row.id, kind: row.kind, shopId: row.shopId, effectiveFrom: row.effectiveFrom!, supersededId: superseded },
  });
  // Bản vừa áp có thể đã sang `superseded` ngay (`supersedeEnded`): trả trạng thái mới nhất.
  return (await findConfig(row.id)) ?? active;
}

/**
 * Bản `active` cùng ô đã kết thúc trước ngày hiệu lực của `row`, và bản `row` sửa lỗi, sang `superseded` (hệ thống).
 * Trả id bản cuối cùng đã chuyển, không có thì null.
 */
async function supersedeOld(row: ConfigRow): Promise<string | null> {
  let superseded: string | null = null;
  for (const old of await findCell(row.kind, row.shopId, ['active'])) {
    const ended = old.effectiveTo !== null && old.effectiveTo < row.effectiveFrom!;
    if (!ended && old.id !== row.supersedesId) continue;
    // Bản sửa lỗi cùng ngày hiệu lực: bản cũ không còn ngày nào, giữ khoảng một ngày cho CHECK `config_versions_range`.
    const effectiveTo = old.effectiveTo ?? (old.effectiveFrom! < row.effectiveFrom! ? addDays(row.effectiveFrom!, -1) : old.effectiveFrom);
    const done = await updateConfig(old.id, old, { status: 'superseded', effectiveTo });
    if (done) {
      await recordTransition({ entityType: ENTITY, entityId: old.id, from: 'active', to: 'superseded', action: 'supersede', actorId: null });
      superseded = old.id;
    }
  }
  return superseded;
}

/**
 * Sau khi một bản sang `active`: bản `active` nào của ô đã kết thúc trước hôm nay (bản sau đã áp, vd bản hồi tố xếp
 * trước một bản đang áp) thì sang `superseded`, ghi nhật ký `supersede` (25 §10.4 "Phiên bản sau đã có hiệu lực").
 */
async function supersedeEnded(row: ConfigRow, today: string): Promise<void> {
  const active = await findCell(row.kind, row.shopId, ['active']);
  for (const old of active) {
    if (old.effectiveTo === null || old.effectiveTo >= today) continue;
    if (!active.some((v) => v.id !== old.id && v.effectiveFrom! > old.effectiveTo! && v.effectiveFrom! <= today)) continue;
    if (await updateConfig(old.id, old, { status: 'superseded' }))
      await recordTransition({ entityType: ENTITY, entityId: old.id, from: 'active', to: 'superseded', action: 'supersede', actorId: null });
  }
}

/** Nhóm dòng sổ mỗi loại cấu hình sinh ra (`RETRO_KINDS`); ngưỡng lệch, biên tối thiểu không sinh dòng nên không hồi tố. */
const RETRO_GROUP: Partial<Record<ConfigKind, { group: keyof typeof RETRO_KINDS; configKinds: readonly ConfigKind[] }>> = {
  fee: { group: 'fee', configKinds: ['fee'] },
  tax_regime: { group: 'tax', configKinds: ['tax_regime', 'tax_rules'] },
  tax_rules: { group: 'tax', configKinds: ['tax_regime', 'tax_rules'] },
};
const KIND_LABEL: Record<ConfigKind, string> = {
  fee: 'phí sàn',
  tax_regime: 'loại hình kinh doanh',
  tax_rules: 'biểu thuế',
  mismatch_threshold: 'ngưỡng chênh lệch đối soát',
  min_margin: 'lãi tối thiểu trên giá vốn',
  account_map: 'tài khoản kế toán',
};
const SOURCE_LABEL = { fee: { package: 'phí sàn', package_return: 'phí khi hàng hoàn' }, tax: { package: 'thuế sàn khấu trừ', package_return: '' } };
const vnd = (d: Decimal.Value) => new Decimal(d).toFixed(0);

/**
 * Luật hồi tố (25 §10.4, T1; E134, E148): bản vừa sang `active` có ngày hiệu lực không sau hôm nay thì với mọi kiện
 * giao, kiện hoàn của ô trong khoảng [ngày hiệu lực, min(ngày hết, hôm nay)], tính lại khoản theo cấu hình bằng phiên
 * bản đang áp ở ngày phát sinh (lúc này là bản mới) rồi so với số đã ghi (dòng ước tính cùng loại cộng điều chỉnh hồi
 * tố trước đó cùng nhóm). Lệch thì thêm một dòng `adjustment` ước tính, ghi lý do; không sửa dòng cũ. Ngày của dòng
 * là ngày ghi. GTGT đầu ra không có dòng sổ: lãi đọc theo phiên bản của ngày nên tự đổi theo bản mới.
 */
async function postRetroactive(row: ConfigRow, today: string, categoryPathsOf?: FeeCategoryPathsOf): Promise<number> {
  const scope = RETRO_GROUP[row.kind];
  if (!scope || row.effectiveFrom! > today) return 0;
  const range = { from: row.effectiveFrom!, to: row.effectiveTo !== null && row.effectiveTo < today ? row.effectiveTo : today };
  const shopId = row.kind === 'fee' ? row.shopId! : undefined;
  const entries: Parameters<typeof insertEntries>[0] = [];
  const configAt = memoConfig();
  for (const type of ['package', 'package_return'] as const) {
    const kinds = RETRO_KINDS[scope.group][type];
    if (!kinds.length) continue;
    const sources = await retroSources(type, range, kinds, scope.configKinds, shopId);
    const feeLinesAt = memoFeeLines(categoryPathsOf, type === 'package' ? sources : []);
    for (const src of sources) {
      const expected = sumDrafts(await expectedCharges(configAt, scope.group, type, src, feeLinesAt));
      const delta = expected.minus(src.charged);
      if (delta.isZero()) continue;
      entries.push({
        companyId: row.companyId,
        kind: 'adjustment',
        amount: delta.toFixed(2),
        isEstimate: true,
        occurredOn: today,
        orderId: src.orderId,
        packageId: src.packageId,
        shopId: src.shopId,
        sourceType: type,
        sourceId: src.sourceId,
        configVersionId: row.id,
        reason:
          `Hồi tố theo phiên bản ${KIND_LABEL[row.kind]} hiệu lực từ ${row.effectiveFrom}: ${SOURCE_LABEL[scope.group][type]} ngày ` +
          `${src.day} đã ghi ${vnd(src.charged)} đ, theo phiên bản mới ${vnd(expected)} đ`,
      });
    }
  }
  for (let i = 0; i < entries.length; i += insertBatch) await insertEntries(entries.slice(i, i + insertBatch));
  return entries.length;
}

/** Dòng mỗi lần chèn: giữ số tham số của một câu lệnh dưới giới hạn 65.535 của PostgreSQL (mỗi dòng ~14 cột). */
let insertBatch = 1000;

/** Chỉ cho test: hạ cỡ lô để chạy nhánh chia lô mà không dựng hơn 1.000 kiện. Trả cỡ cũ. */
export function setRetroInsertBatchForTest(size: number): number {
  const was = insertBatch;
  insertBatch = size;
  return was;
}

type ConfigAt = <K extends ConfigKind>(kind: K, shopId: string | null, day: string) => ReturnType<typeof getEffectiveConfig<K>>;

/** `getEffectiveConfig` nhớ theo (loại, gian hàng, ngày) trong một lượt: nhiều kiện cùng ngày chỉ đọc một lần. */
function memoConfig(): ConfigAt {
  const cache = new Map<string, Promise<unknown>>();
  return (<K extends ConfigKind>(kind: K, shopId: string | null, day: string) => {
    const key = `${kind}:${shopId ?? '-'}:${day}`;
    if (!cache.has(key)) cache.set(key, getEffectiveConfig(kind, shopId, day));
    return cache.get(key) as ReturnType<typeof getEffectiveConfig<K>>;
  }) as ConfigAt;
}

type FeeLinesAt = (src: RetroSource) => Promise<FeeLine[] | undefined>;

/**
 * Dòng hàng kèm chuỗi category của kiện giao trong lượt hồi tố (hoa hồng theo category, Documents/21 §21.4, cùng
 * `feeLinesOf` với lúc ghi sổ kiện giao). Đọc một lần cho mọi kiện của lượt, chỉ khi có bản phí cần (`categoryRates`).
 * Thiếu cổng channel thì không có dòng (hoa hồng mặc định).
 */
function memoFeeLines(categoryPathsOf: FeeCategoryPathsOf | undefined, sources: readonly RetroSource[]): FeeLinesAt {
  let loaded: Promise<Map<string, FeeLine[]>> | undefined;
  const load = async () => {
    const lines = await packageLinesOf(sources.map((s) => s.packageId).filter((id): id is string => !!id));
    const byShop = new Map<string, Set<string>>();
    for (const s of sources) {
      if (!s.packageId || !s.shopId) continue;
      const ids = byShop.get(s.shopId) ?? new Set<string>();
      for (const l of lines.get(s.packageId) ?? []) if (l.variantId) ids.add(l.variantId);
      byShop.set(s.shopId, ids);
    }
    const paths = new Map<string, Awaited<ReturnType<FeeCategoryPathsOf>>>();
    for (const [shopId, ids] of byShop) if (ids.size) paths.set(shopId, await categoryPathsOf!(shopId, [...ids]));
    return new Map(
      sources
        .filter((s) => s.packageId && lines.has(s.packageId))
        .map((s) => [s.sourceId, feeLinesOf(lines.get(s.packageId!)!, s.shopId ? paths.get(s.shopId) : undefined)]),
    );
  };
  return async (src) => {
    if (!categoryPathsOf || !src.packageId) return undefined;
    loaded ??= load();
    return (await loaded).get(src.sourceId);
  };
}

/** Khoản theo cấu hình của một nguồn, tính bằng phiên bản đang áp ở ngày phát sinh của nguồn đó. */
async function expectedCharges(
  configAt: ConfigAt,
  group: keyof typeof RETRO_KINDS,
  type: 'package' | 'package_return',
  src: RetroSource,
  feeLinesAt: FeeLinesAt,
): Promise<Draft[]> {
  if (group === 'fee') {
    const fee = await configAt('fee', src.shopId, src.day);
    if (type !== 'package') return postReturned(fee);
    const lines = fee?.payload.categoryRates?.length ? await feeLinesAt(src) : undefined;
    return configDraftsOfDelivered(src.revenue, { fee }, src.quantity, lines);
  }
  const regime = await configAt('tax_regime', null, src.day);
  const rules = await configAt('tax_rules', null, src.day);
  return configDraftsOfDelivered(src.revenue, { regime, rules }, src.quantity);
}

/** Áp dụng các bản đã tới ngày của mọi công ty; mỗi bản một giao dịch, lỗi của một bản không chặn bản khác. */
export async function activateDueConfigs(now = new Date(), categoryPathsOf?: FeeCategoryPathsOf): Promise<number> {
  let done = 0;
  for (const due of await findDueScheduledAnyCompany(vnDate(now), 50)) {
    try {
      await withCompany(due.companyId, async () => {
        const row = await findConfig(due.id);
        if (!row) return;
        await lockCells(cellsOf(row));
        const locked = await findConfig(due.id, 'update');
        if (locked?.status !== 'scheduled' || locked.effectiveFrom! > vnDate(now)) return;
        await activate(locked, vnDate(now), null, categoryPathsOf);
        done++;
      });
    } catch (err) {
      logger.error({ err, configId: due.id }, 'áp dụng phiên bản cấu hình lỗi, thử lại lượt sau');
    }
  }
  return done;
}

const ACTIVATION_LOCK = 'finance.config_activation';

/** Một lượt áp dụng trên mọi bản sao worker (việc nền ở `background.ts`): lượt khác đang chạy thì `busy`. */
export function activateDueConfigsOnce(categoryPathsOf?: FeeCategoryPathsOf) {
  return withSessionLock(ACTIVATION_LOCK, () => activateDueConfigs(new Date(), categoryPathsOf));
}


/** Chuỗi JSON có khoá sắp xếp: so nội dung `payload` (jsonb trả khoá theo thứ tự khác lúc gửi). */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

const configPending = async (row: ConfigRow) =>
  new AppError(409, 'config_pending', 'Đã có bản cấu hình đang chờ duyệt; CEO duyệt hoặc trả về bản đó trước', { current: await view(row) });

/**
 * `POST /finance/configs/quick` (Documents/21 §21.4; thiết lập ban đầu, bước thuế và bước Phí sàn): trong một giao dịch
 * đi đúng các bước của máy trạng thái, không ghi thẳng `status`: tạo nháp hiệu lực hôm nay → chạy thử → gửi duyệt →
 * duyệt nếu người gọi duyệt được (có `finance.config.approve` và được tự duyệt: CEO hoặc công ty một người); không thì
 * dừng ở `pending_approval`. Quyết định trước khi duyệt, không bắt lỗi của bước duyệt (lỗi làm lùi cả giao dịch).
 *
 * Khoá ô trước mọi bước (hai lời gọi song song không tạo hai bản). Trong ô:
 * - bản `scheduled` đã tới ngày mà việc nền chưa áp thì áp trước (cùng đường `activateDueConfigs`);
 * - bản `pending_approval`: cùng nội dung thì trả nó (gọi lại), khác thì 409 `config_pending` kèm `current`;
 * - bản đang áp hôm nay cùng nội dung (và cùng biểu phí mẫu): trả nó, không tạo bản mới (không tính lại giá vô ích);
 * - bản đang áp có hiệu lực từ hôm nay, khác nội dung: bản mới là bản sửa lỗi của nó (E148, cùng ngày hiệu lực);
 * - bản đang áp từ ngày trước: bản mới thay từ hôm nay như duyệt thường.
 */
export function quickConfig(
  ctx: FinanceContext,
  caller: Caller,
  input: { kind: QuickKind; shopId?: string; payload: unknown; templateId?: string },
  now = new Date(),
) {
  return overlapAsConflict(
    withCompany(caller.companyId, async () => {
      const { kind } = input;
      const shopId = input.shopId ?? null;
      if ((kind === 'fee') !== !!shopId) throw invalid({ shopId: kind === 'fee' ? 'Phí sàn cần gian hàng' : 'Chỉ phí sàn mới gắn gian hàng' });
      if (input.templateId && kind !== 'fee') throw invalid({ templateId: 'Chỉ phí sàn mới dựng từ biểu phí mẫu' });
      const payload = checkPayload(kind, input.payload);
      if (shopId) await checkShop(ctx, shopId);
      const today = vnDate(now);
      await lockCells(kind === 'fee' ? [['fee', shopId]] : [['tax_regime', null], ['tax_rules', null]]);

      for (const due of await findCell(kind, shopId, ['scheduled'])) {
        if (due.effectiveFrom! > today) continue;
        const locked = await findConfig(due.id, 'update');
        if (locked?.status === 'scheduled') await activate(locked, today, null, ctx.feeCategoryPathsOf);
      }

      const same = (row: ConfigRow) =>
        canonical(row.payload) === canonical(payload) && (kind !== 'fee' || row.sourceTemplateId === (input.templateId ?? null));
      const pending = (await findCell(kind, shopId, ['pending_approval']))[0];
      if (pending) {
        if (same(pending)) return detail(pending);
        throw await configPending(pending);
      }
      const applied = await effectiveIn(kind, shopId, today);
      if (applied?.status === 'active' && same(applied)) return detail(applied);
      const correctionOf = applied?.effectiveFrom === today ? applied.id : undefined;

      let row = await createConfig(ctx, caller, {
        kind,
        ...(shopId ? { shopId } : {}),
        payload,
        effectiveFrom: today,
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(correctionOf ? { isCorrection: true, supersedesId: correctionOf } : {}),
      });
      row = await dryRunConfig(ctx, caller, row.id, row.version, now);
      row = await actOnConfig(ctx, caller, row.id, 'submit', { version: row.version }, now);
      const approve = 'finance.config.approve';
      const canApprove =
        caller.permissions.includes(approve) &&
        caller.enabledModules.includes(moduleOfPermission(approve)) &&
        (await canSelfApprove(caller.accountId));
      if (canApprove) row = await actOnConfig(ctx, caller, row.id, 'approve', { version: row.version }, now);
      return row;
    }),
  );
}

/**
 * Cổng §11.3 cho insight/onboarding: có bản đang áp hôm nay của `tax_regime`, `tax_rules` (cấp công ty) và `fee` của
 * `shopId` (cùng cách channel xét "đã cấu hình" khi đăng bán: `getEffectiveConfig` theo ngày giờ Việt Nam); `pending` là
 * các bản `pending_approval` của các ô đó. Gọi trong `withCompany` của bên gọi.
 */
export async function activeConfigState(
  opts: { shopId?: string | null } = {},
  now = new Date(),
): Promise<{ taxRegime: boolean; taxRules: boolean; fee: boolean; pending: { kind: QuickKind; id: string }[] }> {
  const day = vnDate(now);
  const shopId = opts.shopId ?? null;
  const cells: [QuickKind, string | null][] = [
    ['tax_regime', null],
    ['tax_rules', null],
    ...(shopId ? [['fee', shopId] as [QuickKind, string]] : []),
  ];
  const pending: { kind: QuickKind; id: string }[] = [];
  for (const [kind, shop] of cells) for (const row of await findCell(kind, shop, ['pending_approval'])) pending.push({ kind, id: row.id });
  return {
    taxRegime: !!(await effectiveIn('tax_regime', null, day)),
    taxRules: !!(await effectiveIn('tax_rules', null, day)),
    fee: shopId ? !!(await effectiveIn('fee', shopId, day)) : false,
    pending,
  };
}
