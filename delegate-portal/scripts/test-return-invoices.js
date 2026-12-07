/**
 * اختبار فواتير المردود والفواتير المعدّلة في كشف المندوب — على قاعدة مؤقتة (لا يمس البيانات الحقيقية).
 * التشغيل: node scripts/test-return-invoices.js
 */
const path = require('path');
const fs = require('fs');
const root = path.join(__dirname, '..');
const dbFile = path.join(require('os').tmpdir(), `rt-${Date.now()}.db`);
process.env.DATABASE_PATH = dbFile;
const db = require(path.join(root, 'lib/db'));
const inv = require(path.join(root, 'lib/invoices'));
const { buildStatementLines } = require(path.join(root, 'lib/statement-utils'));

const acc = (seq, master, name) => db.prepare(`INSERT INTO accounts (seq,num,name1,master_seq,sub_count) VALUES (?,?,?,?,0)`).run(seq, seq, name, master);
acc('5000', '0', 'tree'); acc('5001', '5000', 'customer C'); acc('6001', '5000', 'customer O'); acc('9999', '0', 'cash');
let jseq = 1;
const J = (accSeq, debit, am, exp1, billSeq = '', billNum = '', billKind = '') => db.prepare(
  `INSERT INTO journal (seq,acc_seq,tx_date,am,is_debit,exp1,exp2,bill_num,bill_seq,bill_kind) VALUES (?,?,?,?,?,?,?,?,?,?)`
).run(String(jseq++), accSeq, `2026-03-${String(jseq).padStart(2, '0')}`, am, debit ? 1 : 0, exp1, '', billNum, billSeq, billKind);
const I = (seq, num, kind, two, total) => db.prepare(
  `INSERT INTO invoices (seq,num,kind,inv_date,total,payment,discount,line_count,remarks,acc_seq) VALUES (?,?,?,?,?,?,0,1,'',?)`
).run(seq, num, String(kind), '2026-03-01', total, total, two);
const L = (billSeq, quant, price) => db.prepare(
  `INSERT INTO invoice_lines (bill_seq,bill_no,mat,mat_name,quant,price,line_total,kind) VALUES (?,1,'1','item',?,?,?, '1')`
).run(billSeq, quant, price, quant * price);

// 1 sale
I('100', '10', 1, '5001', 1000); L('100', 10, 100); J('5001', 1, 1000, 'فاتورة مبيعات 10', '100', '10', '1');
// 2 return, text without فاتورة/مبيعات
I('101', '11', 2, '5001', 300); L('101', 3, 100); J('5001', 0, 300, 'مرتجع 11', '101', '11', '2');
// 3 return, empty text, negative totals
I('102', '12', 5, '5001', -500); L('102', -5, 100); J('5001', 0, 500, '', '102', '12', '5');
// 4 sale + return with same number, return row has no bill_seq
I('103', '20', 1, '5001', 2000); L('103', 20, 100); J('5001', 1, 2000, 'فاتورة مبيعات 20', '103', '20', '1');
I('104', '20', 2, '5001', 400); L('104', 4, 100); J('5001', 0, 400, 'مردود مبيعات فاتورة 20', '', '20', '');
// 5 return whose header Two is another account
I('105', '13', 2, '9999', 250); L('105', 2.5, 100); J('5001', 0, 250, 'مردود مبيعات 13', '105', '13', '2');
// 6 modified sale invoice: debit + credit adjustment linked to it
I('106', '14', 1, '5001', 800); L('106', 8, 100); J('5001', 1, 1000, 'فاتورة مبيعات 14', '106', '14', '1'); J('5001', 0, 200, 'تعديل فاتورة 14', '106', '14', '1');
// 7a voucher whose BillSeq collides with a return invoice seq
J('5001', 0, 700, 'سند قبض 77', '101', '77', '2');
// 7b credit row pointing to another customer's return (num mismatch)
I('107', '99', 2, '6001', 900); L('107', 9, 100); J('5001', 0, 900, 'دفعة نقدية', '107', '55', '');
// 7c reconciliation
J('5001', 0, 100, 'مطابقة', '', '', '');

const rows = db.prepare(`SELECT * FROM journal WHERE acc_seq='5001'`).all();
const { lines } = buildStatementLines(rows, { openingBalance: 0 });
const results = [];
const check = (name, cond) => { results.push([cond ? 'PASS' : 'FAIL', name]); };
const bySeq = Object.fromEntries(lines.map((l) => [String(l.seq), l]));
const open = (l) => l.billSeq ? inv.getInvoiceForExport(l.billSeq, 'seq', '5001') : (l.billNum ? inv.getInvoiceForExport(l.billNum, 'num', '5001') : null);

check('1 sale clickable', bySeq['1'].hasInvoice && bySeq['1'].clickable && open(bySeq['1'])?.invoice?.num === '10');
check('2 return "مرتجع 11" detected', bySeq['2'].isReturnInvoice && bySeq['2'].clickable);
check('2 return opens kind 2', open(bySeq['2'])?.invoice?.kind === '2');
check('3 return with empty text detected', bySeq['3'].isReturnInvoice && bySeq['3'].clickable);
const r3 = open(bySeq['3']);
check('3 negative return shows positive total 500', r3?.invoice?.total === 500 && r3?.lines?.[0]?.quant === 5);
check('4 same-number return opens return invoice', bySeq['5'].isReturnInvoice && open(bySeq['5'])?.invoice?.seq === '104');
check('4 sale with same number opens sale', open(bySeq['4'])?.invoice?.seq === '103');
check('4 by-num with kind=return opens return', inv.getInvoiceForExport('20', 'num', '5001', { prefer: 'return' })?.invoice?.seq === '104');
check('5 return with other Two detected + opens', bySeq['6'].isReturnInvoice && open(bySeq['6'])?.invoice?.seq === '105');
check('6 modified: debit opens', open(bySeq['7'])?.invoice?.seq === '106');
check('6 modified: credit adjustment clickable', bySeq['8'].hasInvoice && bySeq['8'].clickable && !bySeq['8'].isReturnInvoice);
check('7a voucher not return / not invoice', !bySeq['9'].isReturnInvoice && !bySeq['9'].hasInvoice);
check('7b other customer return not linked', !bySeq['10'].isReturnInvoice && !bySeq['10'].hasInvoice);
check('7b other customer invoice not openable', inv.getInvoiceForExport('107', 'seq', '5001') === null);
check('7c reconciliation', bySeq['11'].isReconciliation && !bySeq['11'].hasInvoice);
for (const [s, n] of results) console.log(s, n);
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(failed ? 'SOME FAILED' : 'ALL PASS');
process.exitCode = failed ? 1 : 0;
db.close();
for (const f of [dbFile, dbFile + '-wal', dbFile + '-shm']) fs.rmSync(f, { force: true });
