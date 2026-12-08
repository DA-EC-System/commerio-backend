import { lastTransitionsAt } from '../../../core/index.ts';
import { DAY_MS, type TaskSource, withinRow } from '../../../../shared/tasks.ts';
import { needsOpenDetail } from '../domain/tasks.ts';
import { lostReportedPackages, openUnmatchedParcels, packagesDueToShip, packagesNeedingOpen } from '../repository/tasks.ts';

// Nguồn nhắc của giao vận (Documents/21 §14.2). Mọi nguồn cần `fulfillment.order.process`.
const GROUP = 'Giao vận';
const PERMISSION = 'fulfillment.order.process';

export const fulfillmentTasks: readonly TaskSource[] = [
  {
    kind: 'package.ship_by',
    group: GROUP,
    permission: PERMISSION,
    refType: 'package',
    async collect() {
      const rows = await packagesDueToShip();
      return rows.map((p) => ({ refId: p.id, title: p.code, detail: 'Kiện phải bàn giao trước hạn của sàn', anchor: p.createdAt, dueAt: p.shipBy }));
    },
  },
  {
    kind: 'package.lost_reported',
    group: GROUP,
    permission: PERMISSION,
    refType: 'package',
    async collect() {
      const rows = await lostReportedPackages();
      return rows.map((p) => withinRow(p.id, p.code, 'Kiện báo thất lạc, chờ người khác xác nhận', p.lostReportedAt!, DAY_MS));
    },
  },
  {
    kind: 'package.needs_open',
    group: GROUP,
    permission: PERMISSION,
    refType: 'package',
    async collect() {
      const rows = await packagesNeedingOpen();
      // Mốc: lần đổi trạng thái gần nhất (§14.2); kiện chưa đổi lần nào thì lúc lập.
      const changed = await lastTransitionsAt('packages', rows.map((p) => p.id));
      return rows.map((p) => withinRow(p.id, p.code, needsOpenDetail(p.openPurpose), changed.get(p.id) ?? p.createdAt, DAY_MS));
    },
  },
  {
    kind: 'return.unmatched',
    group: GROUP,
    permission: PERMISSION,
    refType: 'return_parcel',
    async collect() {
      const rows = await openUnmatchedParcels();
      return rows.map((p) => withinRow(p.id, p.code, 'Kiện hàng trả không khớp yêu cầu nào', p.createdAt, DAY_MS));
    },
  },
];
