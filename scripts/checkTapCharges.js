// READ-ONLY report: finds orders marked failed/pending in our DB whose Tap
// charge is actually CAPTURED (customer was charged but order not paid).
// Usage (on VPS, from backend folder):  node scripts/checkTapCharges.js
// Changes nothing in the database.
require('dotenv').config();
const { Op } = require('sequelize');
const { Order, GuestOrder, User } = require('../src/models');
const { getTapConfig, retrieveCharge } = require('../src/utils/tap');

const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const { mode, secretKey } = await getTapConfig();
  if (!secretKey) { console.error('No Tap secret key configured'); process.exit(1); }
  console.log(`Tap mode: ${mode}\n`);

  const where = { payment_status: { [Op.in]: ['failed', 'pending'] }, tap_charge_id: { [Op.ne]: null } };
  const orders = await Order.findAll({ where, order: [['created_at', 'DESC']] });
  const guests = await GuestOrder.findAll({ where, order: [['created_at', 'DESC']] });

  const rows = [
    ...orders.map(o => ({ kind: 'order', o })),
    ...guests.map(o => ({ kind: 'guest', o })),
  ];

  const counts = {};
  const captured = [];

  for (const { kind, o } of rows) {
    const { ok, data } = await retrieveCharge(secretKey, o.tap_charge_id);
    const status = ok ? String(data.status || '?').toUpperCase() : `HTTP_ERR`;
    counts[status] = (counts[status] || 0) + 1;
    if (status === 'CAPTURED') {
      let who = kind === 'guest' ? `${o.name} ${o.phone}` : '';
      if (kind === 'order') {
        const u = await User.findByPk(o.user_id);
        who = `${u?.name || '?'} ${u?.phone || ''}`;
      }
      captured.push({
        kind, id: o.id, order_number: o.order_number, total: o.total,
        charge: o.tap_charge_id, customer: who, created_at: o.created_at,
      });
    }
    await sleep(150); // be gentle with Tap's API
  }

  console.log('Tap status counts for failed/pending orders:', counts, '\n');
  console.log(`CAPTURED but not marked paid: ${captured.length}`);
  console.table(captured);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
