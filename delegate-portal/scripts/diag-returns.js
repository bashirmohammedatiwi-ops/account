/**
 * فحص للقراءة فقط: فواتير المردود والمعدّلة في قاعدة البوابة.
 * التشغيل داخل الحاوية: node scripts/diag-returns.js
 */
require('dotenv').config();
const path = require('path');
const Database = require('better-sqlite3');

const dbPath = path.resolve(process.env.DATABASE_PATH || './data/portal.db');
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const one = (sql, ...args) => db.prepare(sql).get(...args);
const all = (sql, ...args) => db.prepare(sql).all(...args);
const NOT_VOUCHER = `IFNULL(j.exp1, '') NOT LIKE '%سند%' AND IFNULL(j.exp1, '') NOT LIKE '%دفعة%' AND IFNULL(j.exp1, '') NOT LIKE '%مطابقة%'`;

console.log('DB:', dbPath);
console.log('\nالفواتير حسب النوع (kind):');
for (const r of all(`
  SELECT kind, COUNT(*) AS n,
    SUM(CASE WHEN EXISTS (SELECT 1 FROM invoice_lines l WHERE l.bill_seq = i.seq) THEN 1 ELSE 0 END) AS with_lines,
    SUM(CASE WHEN total < 0 THEN 1 ELSE 0 END) AS negative_total
  FROM invoices i GROUP BY kind ORDER BY kind
`)) console.log(`  kind=${r.kind}: ${r.n} فاتورة · ${r.with_lines} ببنود · ${r.negative_total} بإجمالي سالب`);

const returnJournal = one(`
  SELECT COUNT(*) AS n FROM journal j
  JOIN invoices i ON i.seq = j.bill_seq
  WHERE j.is_debit = 0 AND CAST(i.kind AS INTEGER) IN (2, 5) AND ${NOT_VOUCHER}
`).n;
const returnWithOtherTwo = one(`
  SELECT COUNT(*) AS n FROM journal j
  JOIN invoices i ON i.seq = j.bill_seq
  WHERE j.is_debit = 0 AND CAST(i.kind AS INTEGER) IN (2, 5) AND ${NOT_VOUCHER} AND IFNULL(i.acc_seq, '') <> j.acc_seq
`).n;
const returnTextless = one(`
  SELECT COUNT(*) AS n FROM journal j
  JOIN invoices i ON i.seq = j.bill_seq
  WHERE j.is_debit = 0 AND CAST(i.kind AS INTEGER) IN (2, 5) AND ${NOT_VOUCHER}
    AND NOT ((j.exp1 LIKE '%مردود%' OR j.exp1 LIKE '%مرتجع%') AND (j.exp1 LIKE '%فات%' OR j.exp1 LIKE '%مبيع%'))
`).n;
const creditOnSales = one(`
  SELECT COUNT(*) AS n FROM journal j
  JOIN invoices i ON i.seq = j.bill_seq
  WHERE j.is_debit = 0 AND CAST(i.kind AS INTEGER) NOT IN (2, 5) AND ${NOT_VOUCHER}
`).n;
const missingInvoice = one(`
  SELECT COUNT(*) AS n FROM journal j
  WHERE IFNULL(j.bill_seq, '') <> '' AND j.bill_seq <> '0'
    AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.seq = j.bill_seq)
    AND CAST(IFNULL(j.bill_kind, '') AS TEXT) IN ('2', '5')
`).n;

console.log('\nحركات المردود في الكشوف:');
console.log(`  حركات دائن مرتبطة بفاتورة مردود: ${returnJournal}`);
console.log(`  منها بنص لا يذكر «فاتورة/مبيعات» (كانت لا تظهر كمردود): ${returnTextless}`);
console.log(`  منها رأس الفاتورة (Two) على حساب آخر (كانت لا تُفتح): ${returnWithOtherTwo}`);
console.log(`  حركات دائن على فواتير بيع (تعديل/تخفيض فاتورة): ${creditOnSales}`);
console.log(`  حركات BillKind مردود بلا فاتورة مُزامنة (تحتاج مزامنة): ${missingInvoice}`);
db.close();
