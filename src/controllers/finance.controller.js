const { Op, fn, col, literal } = require('sequelize');
const {
  FinanceAccount, JournalEntry, JournalLine, UnregisteredSale,
  Order, GuestOrder, Coupon, CouponQrCode, Admin, sequelize,
} = require('../models');

// ── Seed default chart of accounts if empty ──────────────────────────────────
const DEFAULT_ACCOUNTS = [
  { code: '1100', name: 'Cash & Bank',           type: 'asset',    sub_type: 'current_asset' },
  { code: '1200', name: 'Accounts Receivable',   type: 'asset',    sub_type: 'current_asset' },
  { code: '1300', name: 'Coupon Inventory',      type: 'asset',    sub_type: 'current_asset' },
  { code: '2100', name: 'Accounts Payable',      type: 'liability',sub_type: 'current_liability' },
  { code: '2200', name: 'Vendor Payouts',        type: 'liability',sub_type: 'current_liability' },
  { code: '3100', name: 'Owner Equity',          type: 'equity',   sub_type: 'equity' },
  { code: '4100', name: 'Coupon Sales Revenue',  type: 'revenue',  sub_type: 'operating_revenue' },
  { code: '4200', name: 'Unregistered Sales',    type: 'revenue',  sub_type: 'operating_revenue' },
  { code: '4300', name: 'Delivery Fees Income',  type: 'revenue',  sub_type: 'other_revenue' },
  { code: '5100', name: 'Cost of Coupons',       type: 'expense',  sub_type: 'cost_of_goods' },
  { code: '5200', name: 'Delivery Expenses',     type: 'expense',  sub_type: 'operating_expense' },
  { code: '5300', name: 'Platform Expenses',     type: 'expense',  sub_type: 'operating_expense' },
  { code: '5400', name: 'Refunds Issued',        type: 'expense',  sub_type: 'operating_expense' },
];

async function ensureDefaultAccounts() {
  const count = await FinanceAccount.count();
  if (count === 0) {
    await FinanceAccount.bulkCreate(DEFAULT_ACCOUNTS);
  }
}

// ── Chart of Accounts ─────────────────────────────────────────────────────────
exports.listAccounts = async (req, res) => {
  try {
    await ensureDefaultAccounts();
    const accounts = await FinanceAccount.findAll({ order: [['code','ASC']] });
    res.json({ success: true, data: accounts });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

exports.createAccount = async (req, res) => {
  try {
    const account = await FinanceAccount.create(req.body);
    res.json({ success: true, data: account });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

exports.updateAccount = async (req, res) => {
  try {
    const account = await FinanceAccount.findByPk(req.params.id);
    if (!account) return res.status(404).json({ success: false, message: 'Not found' });
    await account.update(req.body);
    res.json({ success: true, data: account });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

exports.deleteAccount = async (req, res) => {
  try {
    const account = await FinanceAccount.findByPk(req.params.id);
    if (!account) return res.status(404).json({ success: false, message: 'Not found' });
    await account.destroy();
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

// ── Journal Entries ───────────────────────────────────────────────────────────
exports.listJournalEntries = async (req, res) => {
  try {
    const { from, to, source, page = 1, limit = 50 } = req.query;
    const where = {};
    if (from || to) {
      where.date = {};
      if (from) where.date[Op.gte] = from;
      if (to)   where.date[Op.lte] = to;
    }
    if (source) where.source = source;

    const offset = (page - 1) * limit;
    const { count, rows } = await JournalEntry.findAndCountAll({
      where, offset, limit: parseInt(limit),
      include: [
        { model: JournalLine, as: 'lines', include: [{ model: FinanceAccount, as: 'account' }] },
        { model: Admin, as: 'creator', attributes: ['id','name'] },
      ],
      order: [['date','DESC'],['id','DESC']],
    });
    res.json({ success: true, data: rows, meta: { total: count, page: +page, limit: +limit } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

exports.createJournalEntry = async (req, res) => {
  const t = await sequelize.transaction();
  try {
    const { date, reference, description, source = 'manual', source_id, lines } = req.body;
    // Validate balanced entry
    const totalDebit  = lines.reduce((s, l) => s + parseFloat(l.debit  || 0), 0);
    const totalCredit = lines.reduce((s, l) => s + parseFloat(l.credit || 0), 0);
    if (Math.abs(totalDebit - totalCredit) > 0.001) {
      await t.rollback();
      return res.status(400).json({ success: false, message: 'Entry is not balanced (debit ≠ credit)' });
    }
    const entry = await JournalEntry.create({
      date, reference, description, source, source_id,
      created_by: req.admin?.id,
    }, { transaction: t });
    for (const l of lines) {
      await JournalLine.create({
        entry_id: entry.id,
        account_id: l.account_id,
        debit:  parseFloat(l.debit  || 0),
        credit: parseFloat(l.credit || 0),
        description: l.description || null,
      }, { transaction: t });
      // Update account running balance: debit increases asset/expense, credit increases liability/equity/revenue
      const account = await FinanceAccount.findByPk(l.account_id, { transaction: t });
      if (account) {
        const isDebitNormal = ['asset','expense'].includes(account.type);
        const delta = isDebitNormal
          ? parseFloat(l.debit || 0) - parseFloat(l.credit || 0)
          : parseFloat(l.credit || 0) - parseFloat(l.debit || 0);
        await account.increment('balance', { by: delta, transaction: t });
      }
    }
    await t.commit();
    const created = await JournalEntry.findByPk(entry.id, {
      include: [{ model: JournalLine, as: 'lines', include: [{ model: FinanceAccount, as: 'account' }] }],
    });
    res.json({ success: true, data: created });
  } catch (e) { await t.rollback(); res.status(500).json({ success: false, message: e.message }); }
};

exports.deleteJournalEntry = async (req, res) => {
  const t = await sequelize.transaction();
  try {
    const entry = await JournalEntry.findByPk(req.params.id, {
      include: [{ model: JournalLine, as: 'lines' }], transaction: t,
    });
    if (!entry) { await t.rollback(); return res.status(404).json({ success: false, message: 'Not found' }); }
    // Reverse account balances
    for (const l of entry.lines) {
      const account = await FinanceAccount.findByPk(l.account_id, { transaction: t });
      if (account) {
        const isDebitNormal = ['asset','expense'].includes(account.type);
        const delta = isDebitNormal
          ? parseFloat(l.debit || 0) - parseFloat(l.credit || 0)
          : parseFloat(l.credit || 0) - parseFloat(l.debit || 0);
        await account.increment('balance', { by: -delta, transaction: t });
      }
    }
    await JournalLine.destroy({ where: { entry_id: entry.id }, transaction: t });
    await entry.destroy({ transaction: t });
    await t.commit();
    res.json({ success: true });
  } catch (e) { await t.rollback(); res.status(500).json({ success: false, message: e.message }); }
};

// ── P&L Statement ──────────────────────────────────────────────────────────────
exports.getPnL = async (req, res) => {
  try {
    const { from, to } = req.query;
    // Revenue from registered orders
    const orderWhere = { payment_status: 'paid' };
    if (from || to) {
      orderWhere.created_at = {};
      if (from) orderWhere.created_at[Op.gte] = new Date(from);
      if (to)   orderWhere.created_at[Op.lte] = new Date(to + 'T23:59:59');
    }
    const [orderRevenue, guestRevenue, deliveryRevenue, refundExpense] = await Promise.all([
      Order.sum('total', { where: orderWhere }) || 0,
      GuestOrder.sum('total', { where: orderWhere }) || 0,
      Order.sum('delivery_fees', { where: orderWhere }) || 0,
      Order.sum('total', { where: { ...orderWhere, payment_status: 'refunded' } }) || 0,
    ]);

    // Revenue from unregistered sales
    const unregWhere = {};
    if (from || to) {
      unregWhere.date = {};
      if (from) unregWhere.date[Op.gte] = from;
      if (to)   unregWhere.date[Op.lte] = to;
    }
    const unregisteredRevenue = await UnregisteredSale.sum('total', { where: unregWhere }) || 0;

    // Manual journal P&L
    const revenueAccounts = await FinanceAccount.findAll({
      where: { type: 'revenue', is_active: true }, order: [['code','ASC']],
    });
    const expenseAccounts = await FinanceAccount.findAll({
      where: { type: 'expense', is_active: true }, order: [['code','ASC']],
    });

    const totalRevenue = parseFloat(orderRevenue) + parseFloat(guestRevenue) + parseFloat(unregisteredRevenue);
    const totalExpenses = expenseAccounts.reduce((s, a) => s + parseFloat(a.balance || 0), 0);
    const netProfit = totalRevenue - totalExpenses;

    res.json({
      success: true,
      data: {
        period: { from: from || null, to: to || null },
        revenue: {
          order_sales:         parseFloat(orderRevenue),
          guest_order_sales:   parseFloat(guestRevenue),
          unregistered_sales:  parseFloat(unregisteredRevenue),
          delivery_income:     parseFloat(deliveryRevenue),
          total:               totalRevenue,
          accounts:            revenueAccounts,
        },
        expenses: {
          refunds:  parseFloat(refundExpense),
          total:    totalExpenses,
          accounts: expenseAccounts,
        },
        net_profit: netProfit,
        profit_margin: totalRevenue > 0 ? ((netProfit / totalRevenue) * 100).toFixed(2) : 0,
      },
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

// ── Balance Sheet ─────────────────────────────────────────────────────────────
exports.getBalanceSheet = async (req, res) => {
  try {
    await ensureDefaultAccounts();
    const accounts = await FinanceAccount.findAll({ where: { is_active: true }, order: [['code','ASC']] });
    const grouped = { asset: [], liability: [], equity: [], revenue: [], expense: [] };
    for (const a of accounts) grouped[a.type].push(a);

    const totalAssets      = grouped.asset.reduce((s,a)     => s + parseFloat(a.balance||0), 0);
    const totalLiabilities = grouped.liability.reduce((s,a) => s + parseFloat(a.balance||0), 0);
    const totalEquity      = grouped.equity.reduce((s,a)    => s + parseFloat(a.balance||0), 0);
    const totalRevenue     = grouped.revenue.reduce((s,a)   => s + parseFloat(a.balance||0), 0);
    const totalExpenses    = grouped.expense.reduce((s,a)   => s + parseFloat(a.balance||0), 0);
    const retainedEarnings = totalRevenue - totalExpenses;

    res.json({
      success: true,
      data: {
        assets:            { accounts: grouped.asset,     total: totalAssets },
        liabilities:       { accounts: grouped.liability, total: totalLiabilities },
        equity:            { accounts: grouped.equity,    total: totalEquity, retained_earnings: retainedEarnings },
        total_equity:      totalEquity + retainedEarnings,
        balanced:          Math.abs(totalAssets - (totalLiabilities + totalEquity + retainedEarnings)) < 0.01,
      },
    });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

// ── Coupon Inventory ──────────────────────────────────────────────────────────
exports.getCouponInventory = async (req, res) => {
  try {
    const coupons = await Coupon.findAll({ order: [['title','ASC']] });
    const rows = await Promise.all(coupons.map(async c => {
      const [unassigned, assigned, used] = await Promise.all([
        CouponQrCode.count({ where: { coupon_id: c.id, status: 'unassigned' } }),
        CouponQrCode.count({ where: { coupon_id: c.id, status: 'assigned'   } }),
        CouponQrCode.count({ where: { coupon_id: c.id, status: 'used'       } }),
      ]);
      const total = unassigned + assigned + used;
      return {
        id:            c.id,
        title:         c.title,
        price:         parseFloat(c.price || 0),
        unassigned,
        assigned,
        used,
        total,
        stock_value:   unassigned * parseFloat(c.price || 0),
        sold_value:    (assigned + used) * parseFloat(c.price || 0),
        low_stock:     unassigned <= 5 && total > 0,
        out_of_stock:  unassigned === 0 && total > 0,
      };
    }));

    const summary = {
      total_coupons:  rows.length,
      total_units:    rows.reduce((s,r) => s + r.total, 0),
      available:      rows.reduce((s,r) => s + r.unassigned, 0),
      sold:           rows.reduce((s,r) => s + r.assigned + r.used, 0),
      stock_value:    rows.reduce((s,r) => s + r.stock_value, 0).toFixed(3),
      sold_value:     rows.reduce((s,r) => s + r.sold_value, 0).toFixed(3),
      low_stock_count: rows.filter(r => r.low_stock).length,
    };

    res.json({ success: true, data: rows, summary });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

// ── Unregistered Sales ────────────────────────────────────────────────────────
exports.listUnregisteredSales = async (req, res) => {
  try {
    const { from, to, page = 1, limit = 50 } = req.query;
    const where = {};
    if (from || to) {
      where.date = {};
      if (from) where.date[Op.gte] = from;
      if (to)   where.date[Op.lte] = to;
    }
    const offset = (page - 1) * limit;
    const { count, rows } = await UnregisteredSale.findAndCountAll({
      where, offset, limit: parseInt(limit),
      include: [{ model: Admin, as: 'creator', attributes: ['id','name'] }],
      order: [['date','DESC'],['id','DESC']],
    });
    const total_amount = await UnregisteredSale.sum('total', { where }) || 0;
    res.json({ success: true, data: rows, meta: { total: count, page: +page, limit: +limit, total_amount } });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

exports.createUnregisteredSale = async (req, res) => {
  try {
    const { date, coupon_name, vendor_name, quantity, unit_price, notes } = req.body;
    const total = parseFloat(quantity) * parseFloat(unit_price);
    const sale = await UnregisteredSale.create({
      date, coupon_name, vendor_name,
      quantity: parseInt(quantity),
      unit_price: parseFloat(unit_price),
      total,
      notes,
      created_by: req.admin?.id,
    });
    res.json({ success: true, data: sale });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

exports.importUnregisteredSales = async (req, res) => {
  try {
    const rows = req.body.rows; // array of { date, coupon_name, vendor_name, quantity, unit_price, notes }
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ success: false, message: 'No rows provided' });
    }
    const records = rows.map(r => ({
      date:        r.date,
      coupon_name: r.coupon_name || r['Coupon Name'] || '',
      vendor_name: r.vendor_name || r['Vendor']      || null,
      quantity:    parseInt(r.quantity    || r['Quantity']   || 1),
      unit_price:  parseFloat(r.unit_price || r['Unit Price'] || 0),
      total:       parseFloat(r.quantity  || 1) * parseFloat(r.unit_price || 0),
      notes:       r.notes || r['Notes'] || null,
      created_by:  req.admin?.id,
    })).filter(r => r.coupon_name && r.unit_price > 0);

    const created = await UnregisteredSale.bulkCreate(records);
    res.json({ success: true, data: created, count: created.length });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};

exports.deleteUnregisteredSale = async (req, res) => {
  try {
    const sale = await UnregisteredSale.findByPk(req.params.id);
    if (!sale) return res.status(404).json({ success: false, message: 'Not found' });
    await sale.destroy();
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, message: e.message }); }
};
