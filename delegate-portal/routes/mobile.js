const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../lib/db');
const { authAgent, signAgent } = require('../lib/auth');
const { mapAgentProfile, isSecondary, getPrimaryAgentId } = require('../lib/agent-hierarchy');
const {
  canAgentAccess,
  getChildren,
  getLeafDescendants,
  getGroupPath,
  getStatementForAccount,
  agentAllowedSeqs
} = require('../lib/accounts');
const {
  debtStatusFromBalance,
  balanceSummaryLabel,
  resolveDebtFromAccount,
  resolveOfficialNet
} = require('../lib/statement-utils');
const { getInvoiceForExport, canAgentAccessInvoice } = require('../lib/invoices');
const { buildStatementPdf, buildInvoicePdf } = require('../lib/pdf-export');
const { queryAgentSalesReport } = require('../lib/sales-reports');
const { attachGovernorates, assignGovernorates, canEditGovernorates } = require('../lib/customer-governorates');

const router = express.Router();

router.post('/login', (req, res) => {
  const { username, password } = req.body || {};
  const agent = db.prepare('SELECT * FROM agents WHERE username = ? AND active = 1').get(username);
  if (!agent || !bcrypt.compareSync(password, agent.password_hash)) {
    return res.status(401).json({ ok: false, error: 'بيانات الدخول غير صحيحة' });
  }
  const token = signAgent({ id: agent.id, username: agent.username, name: agent.name });
  res.json({ ok: true, token, agent: mapAgentProfile(agent) });
});

router.get('/me', authAgent, (req, res) => {
  const row = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.agent.id);
  res.json({ ok: true, agent: mapAgentProfile(row) });
});

function mapBranchAccount(c, { rootSeq = '', includeGroupPath = false } = {}) {
  const net = resolveOfficialNet(c);
  return {
    seq: c.seq,
    num: c.num,
    name1: c.name1,
    name2: c.name2,
    address: c.address,
    remarks: c.remarks,
    bal: net,
    edariBal: c.bal,
    tot1: c.tot1,
    tot2: c.tot2,
    subCount: c.sub_count,
    groupPath: includeGroupPath && rootSeq ? getGroupPath(c.seq, rootSeq) : '',
    debtAmount: resolveDebtFromAccount(c),
    debtStatus: debtStatusFromBalance(net),
    summary: balanceSummaryLabel(net)
  };
}

router.get('/trees', authAgent, (req, res) => {
  let treeAgentId = req.agent.id;
  if (isSecondary(req.agent.id)) {
    const ownRoots = db.prepare('SELECT account_seq FROM agent_trees WHERE agent_id = ?').all(req.agent.id);
    if (!ownRoots.length) {
      const parentId = getPrimaryAgentId(req.agent.id);
      if (parentId) treeAgentId = parentId;
    }
  }
  const roots = db.prepare(`
    SELECT at.account_seq AS seq FROM agent_trees at WHERE at.agent_id = ?
  `).all(treeAgentId);

  const trees = roots.map((r) => {
    const acc = db.prepare('SELECT * FROM accounts WHERE seq = ?').get(r.seq);
    if (!acc) return null;
    const childCount = db.prepare(
      'SELECT COUNT(*) AS c FROM accounts WHERE master_seq = ?'
    ).get(r.seq).c;
    const leafChildren = getLeafDescendants(r.seq).length;
    return {
      seq: acc.seq,
      num: acc.num,
      name1: acc.name1,
      bal: acc.bal,
      subCount: acc.sub_count,
      directChildren: childCount,
      leafChildren,
      debtStatus: debtStatusFromBalance(acc.bal)
    };
  }).filter(Boolean);

  res.json({ ok: true, trees });
});

router.get('/accounts/:seq', authAgent, (req, res) => {
  if (!canAgentAccess(req.agent.id, req.params.seq)) {
    return res.status(403).json({ ok: false, error: 'لا تملك صلاحية هذا الحساب' });
  }
  const acc = db.prepare('SELECT * FROM accounts WHERE seq = ?').get(String(req.params.seq));
  if (!acc) return res.status(404).json({ ok: false, error: 'الحساب غير موجود' });
  const net = resolveOfficialNet(acc);
  res.json({
    ok: true,
    account: {
      ...acc,
      bal: net,
      edariBal: acc.bal,
      debtAmount: resolveDebtFromAccount(acc),
      debtStatus: debtStatusFromBalance(net),
      summary: balanceSummaryLabel(net)
    }
  });
});

router.get('/accounts/:seq/children', authAgent, (req, res) => {
  if (!canAgentAccess(req.agent.id, req.params.seq)) {
    return res.status(403).json({ ok: false, error: 'لا تملك صلاحية هذا الحساب' });
  }
  const rootSeq = String(req.params.seq);
  const view = String(req.query.view || '').trim().toLowerCase();
  const useLeaves = view === 'leaves';
  const rows = useLeaves ? getLeafDescendants(rootSeq) : getChildren(rootSeq);
  const children = rows.map((c) => mapBranchAccount(c, {
    rootSeq,
    includeGroupPath: useLeaves
  }));
  res.json({
    ok: true,
    children: attachGovernorates(req.agent.id, children),
    view: useLeaves ? 'leaves' : 'direct',
    canEditGovernorates: canEditGovernorates(req.agent.id)
  });
});

router.get('/accounts/:seq/pickable-customers', authAgent, (req, res) => {
  try {
    const { listPickableCustomers, searchPickableCustomers } = require('../lib/customer-requests');
    const q = String(req.query.q || '').trim();
    const customers = q.length >= 2
      ? searchPickableCustomers(req.agent.id, req.params.seq, q)
      : listPickableCustomers(req.agent.id, req.params.seq);
    res.json({ ok: true, customers: attachGovernorates(req.agent.id, customers) });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.get('/accounts/:seq/statement.pdf', authAgent, async (req, res) => {
  if (!canAgentAccess(req.agent.id, req.params.seq)) {
    return res.status(403).json({ ok: false, error: 'لا تملك صلاحية هذا الحساب' });
  }
  const stmt = getStatementForAccount(req.params.seq);
  if (!stmt) return res.status(404).json({ ok: false, error: 'الحساب غير موجود' });
  try {
    const buffer = await buildStatementPdf(stmt, { sinceLastMatch: stmt.sinceLastMatch });
    const num = stmt.account?.num || req.params.seq;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="statement-${num}.pdf"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.get('/accounts/:seq/statement', authAgent, (req, res) => {
  if (!canAgentAccess(req.agent.id, req.params.seq)) {
    return res.status(403).json({ ok: false, error: 'لا تملك صلاحية هذا الحساب' });
  }
  try {
    const stmt = getStatementForAccount(req.params.seq);
    if (!stmt) return res.status(404).json({ ok: false, error: 'الحساب غير موجود' });
    res.json({ ok: true, ...stmt });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'فشل تحميل كشف الحساب' });
  }
});

async function sendInvoicePdf(req, res) {
  const ref = String(req.params.ref || '').trim();
  const by = String(req.query.by || 'auto').trim();
  const accSeq = String(req.query.acc || '').trim();
  if (!ref) {
    return res.status(400).json({ ok: false, error: 'رقم الفاتورة غير صالح' });
  }
  if (!canAgentAccessInvoice(req.agent.id, ref, { by, accSeq })) {
    return res.status(403).json({ ok: false, error: 'لا تملك صلاحية هذه الفاتورة' });
  }
  const prefer = String(req.query.kind || '').trim() === 'return' ? 'return' : '';
  const data = getInvoiceForExport(ref, by, accSeq, { prefer });
  if (!data) {
    return res.status(404).json({ ok: false, error: 'الفاتورة غير موجودة — قد تحتاج مزامنة جديدة' });
  }
  try {
    const buffer = await buildInvoicePdf(data);
    const num = data.invoice?.num || ref;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="invoice-${num}.pdf"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message || 'فشل إنشاء PDF' });
  }
}

router.get('/invoices/:ref.pdf', authAgent, sendInvoicePdf);
router.get('/invoices/:ref/pdf', authAgent, sendInvoicePdf);

router.get('/invoices/:ref', authAgent, (req, res) => {
  const ref = String(req.params.ref || '').trim();
  const by = String(req.query.by || 'auto').trim();
  const accSeq = String(req.query.acc || '').trim();
  if (!ref) {
    return res.status(400).json({ ok: false, error: 'رقم الفاتورة غير صالح' });
  }
  if (!canAgentAccessInvoice(req.agent.id, ref, { by, accSeq })) {
    return res.status(403).json({ ok: false, error: 'لا تملك صلاحية هذه الفاتورة' });
  }
  const prefer = String(req.query.kind || '').trim() === 'return' ? 'return' : '';
  const data = getInvoiceForExport(ref, by, accSeq, { prefer });
  if (!data) {
    return res.status(404).json({ ok: false, error: 'الفاتورة غير موجودة — قد تحتاج مزامنة جديدة' });
  }
  res.json({ ok: true, ...data });
});

router.get('/reports/sales', authAgent, (req, res) => {
  try {
    const treeSeq = String(req.query.treeSeq || '').trim();
    const dateFrom = String(req.query.dateFrom || '').trim();
    const dateTo = String(req.query.dateTo || '').trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    const data = queryAgentSalesReport(req.agent.id, { treeSeq, dateFrom, dateTo, limit, offset });
    res.json({ ok: true, ...data });
  } catch (err) {
    const status = /صلاحية|اختيار/.test(err.message || '') ? 400 : 500;
    res.status(status).json({ ok: false, error: err.message || 'فشل تحميل التقرير' });
  }
});

router.get('/search', authAgent, (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ ok: true, results: [] });

  const { searchPendingPickableForAgent } = require('../lib/customer-requests');
  const allowed = agentAllowedSeqs(req.agent.id);
  const qDigits = q.replace(/\D/g, '');
  const like = `%${q}%`;
  const rows = db.prepare(`
    SELECT seq, num, name1, name2, address, remarks, bal, tot1, tot2, master_seq, sub_count FROM accounts
    WHERE (num LIKE ? OR name1 LIKE ? OR name2 LIKE ? OR address LIKE ? OR remarks LIKE ?)
    ORDER BY sub_count ASC, num LIMIT 80
  `).all(like, like, like, like, like).filter((r) => {
    if (!allowed.has(String(r.seq))) return false;
    if (qDigits.length >= 4) {
      const hay = `${r.name1 || ''}${r.name2 || ''}${r.address || ''}${r.remarks || ''}${r.num || ''}`.replace(/\D/g, '');
      if (hay.includes(qDigits)) return true;
    }
    const hayText = `${r.name1 || ''} ${r.name2 || ''} ${r.address || ''} ${r.remarks || ''} ${r.num || ''}`.toLowerCase();
    return hayText.includes(q.toLowerCase());
  });

  const posted = rows.slice(0, 50).map((r) => {
    const net = resolveOfficialNet(r);
    return {
      ...r,
      bal: net,
      edariBal: r.bal,
      debtAmount: resolveDebtFromAccount(r),
      debtStatus: debtStatusFromBalance(net),
      summary: balanceSummaryLabel(net)
    };
  });
  const pending = searchPendingPickableForAgent(req.agent.id, q).slice(0, 20);
  const seenRequestIds = new Set();
  const merged = [...posted];
  for (const item of pending) {
    if (!item.requestId || seenRequestIds.has(item.requestId)) continue;
    seenRequestIds.add(item.requestId);
    merged.push(item);
  }

  res.json({
    ok: true,
    results: attachGovernorates(req.agent.id, merged.slice(0, 60))
  });
});

/** تصنيف زبون أو أكثر حسب المحافظة (المندوب الرئيسي فقط). governorateCode = null يزيل التصنيف. */
router.put('/customer-governorates', authAgent, (req, res) => {
  const { seqs, governorateCode } = req.body || {};
  try {
    const result = assignGovernorates(req.agent.id, seqs, governorateCode ?? null);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(err.status || 400).json({ ok: false, error: err.message });
  }
});

module.exports = router;
