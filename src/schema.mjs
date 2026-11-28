// 站点级配置：实体表结构、插入列与引擎兜底的库存下界。
// 实体按柜号（slots.id）、格名和类别（class）标识。

export const SCHEMA = {
  tables: [
    {
      name: 'slots',
      singular: 'slot',
      insertColumns: ['id', 'class', 'group', 'quantity'],
      keyField: 'id',
    },
    {
      name: 'reservations',
      singular: 'reservation',
      insertColumns: ['name', 'group'],
      keyField: 'id',
    },
  ],
};

// 把 defaults.json 的一局夹具转成 Store 需要的表数据。
export function fixtureFromDefault(fixture) {
  return {
    slots: fixture.slots,
    reservations: fixture.reservations ?? [],
  };
}
