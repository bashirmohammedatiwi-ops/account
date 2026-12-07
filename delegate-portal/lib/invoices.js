const db = require('./db');
const { canAgentAccess } = require('./accounts');
const { invoiceKindLabel, isReturnInvoiceKind } = require('./invoice-kinds');

function normalizeBillSeq(value) {
  const s = String(value ?? '').trim();
  if (/^PY[0-9A-Za-z]+:/i.test(s)) return s;
  const seq = s.replace(/[^0-9]/g, '');
  return seq && seq !== '0' ? seq : '';
}

function pySeqSuffix(value) {
  const s = String(value ?? '').trim();
  const py = s.match(/^PY[0-9A-Za-z]+:(.+)$/i);
  if (py) {
    const n = String(py[1]).replace(/[^0-9]/g, '');
    return n && n !== '0' ? n : '';
  }
  const digits = s.replace(/[^0-9]/g, '');
  return digits && digits !== '0' ? digits : '';
}

/** مراجع الفاتورة كما يرسلها التطبيق: PY2025:99 أو 202599 بعد حذف الحروف. */
function invoiceSeqCandidates(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return [];
  const out = [];
  const add = (v) => {
    const s = String(v || '').trim();
    if (s && !out.includes(s)) out.push(s);
  };
  add(raw);
  if (/^PY[0-9A-Za-z]+:/i.test(raw)) {
    add(pySeqSuffix(raw));
    return out;
  }
  const digits = raw.replace(/[^0-9]/g, '');
  add(digits);
  const glued = digits.match(/^(20\d{2})(\d+)$/);
  if (glued) add(`PY${glued[1]}:${glued[2]}`);
  return out;
}

function looksLikeGluedPrevYearRef(value) {
  const digits = String(value ?? '').replace(/[^0-9]/g, '');
  const glued = digits.match(/^(20\d{2})(\d+)$/);
  return Boolean(glued && glued[2]);
}

function journalYearScope(row) {
  const seq = String(row?.seq ?? row?.Seq ?? '').trim();
  const match = seq.match(/^(PY[0-9A-Za-z]+):/i);
  return match ? match[1] : '';
}

function yearScopeFromRef(ref) {
  const match = String(ref ?? '').trim().match(/^(PY[0-9A-Za-z]+):/i);
  return match ? match[1] : '';
}

function accountIsWithin(childSeq, ancestorSeq) {
  const acc = normalizeAccSeq(ancestorSeq);
  let cur = normalizeAccSeq(childSeq);
  if (!acc || !cur) return false;
  const parentStmt = db.prepare('SELECT master_seq FROM accounts WHERE seq = ?');
  for (let depth = 0; depth < 12 && cur; depth += 1) {
    if (cur === acc) return true;
    cur = normalizeAccSeq(parentStmt.get(cur)?.master_seq);
  }
  return false;
}

/** ملكية حسب حقل Two في رأس الفاتورة فقط. */
function invoiceHeaderBelongsToAccount(invoiceRow, accSeq) {
  const acc = normalizeAccSeq(accSeq);
  if (!acc) return true;
  const cur = normalizeAccSeq(invoiceRow?.acc_seq);
  if (!cur) return true;
  return accountIsWithin(cur, acc);
}

/** حسابات الكشف التي ترتبط حركاتها بهذه الفاتورة (BillSeq في File12n). */
function journalAccountsForInvoice(invoiceRow) {
  const seq = String(invoiceRow?.seq ?? '').trim();
  if (!seq) return [];
  const scope = yearScopeFromRef(seq);
  const rows = scope
    ? db.prepare(`
        SELECT acc_seq, bill_num, exp1 FROM journal
        WHERE bill_seq = ? OR (bill_seq = ? AND seq LIKE ?)
      `).all(seq, pySeqSuffix(seq), `${scope}:%`)
    : db.prepare(`
        SELECT acc_seq, bill_num, exp1 FROM journal
        WHERE bill_seq = ? AND IFNULL(seq, '') NOT LIKE 'PY%'
      `).all(seq);
  const invNum = normalizeBillNum(invoiceRow?.num);
  const out = new Set();
  for (const r of rows) {
    // قيد سند/دفعة بتسلسل مصادف لا يثبت ملكية الفاتورة — نشترط تطابق الرقم وغياب نص السند.
    const rowNum = normalizeBillNum(r.bill_num);
    if (!rowNum || !invNum || rowNum !== invNum) continue;
    const text = String(r.exp1 || '');
    if (/(?:سند|تسديد|دفعة|مطابقة|تصفير|ترصيد)/i.test(text) && !/(?:فات|مبيع|مردود|مرتجع)/i.test(text)) continue;
    const acc = normalizeAccSeq(r.acc_seq);
    if (acc) out.add(acc);
  }
  return [...out];
}

/**
 * هل الفاتورة تخص حساب الكشف (نفسه أو أحد فروعه)؟
 * أرقام الفواتير وتسلسلاتها تتكرر بين السنوات والزبائن — هذا يمنع فتح فاتورة زبون آخر.
 * المرجع: حقل Two في رأس الفاتورة، أو قيد في كشف الحساب نفسه مربوط بتسلسل الفاتورة
 * (فواتير المردود والفواتير المعدّلة قد يكون Two فيها حساباً آخر بينما القيد على الزبون).
 */
function invoiceBelongsToAccount(invoiceRow, accSeq) {
  if (invoiceHeaderBelongsToAccount(invoiceRow, accSeq)) return true;
  return journalAccountsForInvoice(invoiceRow).some((jAcc) => accountIsWithin(jAcc, accSeq));
}

/** كل الصفوف المحتملة لمرجع تسلسلي، بالترتيب: المطابق تماماً أولاً ثم صيغة «سنة+رقم» القديمة. */
function invoiceRowCandidatesByRef(billSeq) {
  const raw = String(billSeq ?? '').trim();
  if (!raw) return [];
  const out = [];
  const push = (row) => {
    if (row && !out.some((r) => String(r.seq) === String(row.seq))) out.push(row);
  };
  if (/^PY[0-9A-Za-z]+:/i.test(raw)) {
    push(db.prepare('SELECT * FROM invoices WHERE seq = ?').get(raw));
    const scope = yearScopeFromRef(raw);
    const suffix = pySeqSuffix(raw);
    if (scope && suffix) push(db.prepare('SELECT * FROM invoices WHERE seq = ?').get(`${scope}:${suffix}`));
    return out;
  }
  const digits = raw.replace(/[^0-9]/g, '');
  if (!digits) return out;
  push(db.prepare(`SELECT * FROM invoices WHERE seq = ? AND IFNULL(seq, '') NOT LIKE 'PY%'`).get(digits));
  // «2025123» من نسخ قديمة = PY2025:123 — إلا إن كان تسلسلاً حقيقياً لفاتورة في السنة الحالية
  // (تسلسلات السنة الحالية تكبر مع الوقت فتشبه صيغة السنة+الرقم).
  const glued = digits.match(/^(20\d{2})(\d+)$/);
  const isCurrentYearSeq = Boolean(db.prepare(
    `SELECT 1 FROM journal WHERE bill_seq = ? AND IFNULL(seq, '') NOT LIKE 'PY%' LIMIT 1`
  ).get(digits));
  if (glued && !isCurrentYearSeq) push(db.prepare('SELECT * FROM invoices WHERE seq = ?').get(`PY${glued[1]}:${glued[2]}`));
  return out;
}

function findInvoiceRowByRef(billSeq, accSeq = '') {
  if (normalizeAccSeq(accSeq)) {
    return invoiceRowCandidatesByRef(billSeq).find((row) => invoiceBelongsToAccount(row, accSeq)) || null;
  }
  const raw = String(billSeq ?? '').trim();
  if (!raw) return null;
  if (/^PY[0-9A-Za-z]+:/i.test(raw)) {
    const exact = db.prepare('SELECT * FROM invoices WHERE seq = ?').get(raw);
    if (exact) return exact;
    const scope = yearScopeFromRef(raw);
    const suffix = pySeqSuffix(raw);
    if (!scope || !suffix) return null;
    return db.prepare('SELECT * FROM invoices WHERE seq = ?').get(`${scope}:${suffix}`) || null;
  }
  const digits = raw.replace(/[^0-9]/g, '');
  if (!digits) return null;
  const current = db.prepare(`
    SELECT * FROM invoices WHERE seq = ? AND IFNULL(seq, '') NOT LIKE 'PY%'
  `).get(digits);
  if (current) return current;
  const glued = digits.match(/^(20\d{2})(\d+)$/);
  if (!glued) return null;
  const isCurrentYearSeq = Boolean(db.prepare(
    `SELECT 1 FROM journal WHERE bill_seq = ? AND IFNULL(seq, '') NOT LIKE 'PY%' LIMIT 1`
  ).get(digits));
  if (isCurrentYearSeq) return null;
  return db.prepare('SELECT * FROM invoices WHERE seq = ?').get(`PY${glued[1]}:${glued[2]}`) || null;
}

function normalizeBillNum(value) {
  const num = String(value ?? '').replace(/[^0-9]/g, '');
  return num && num !== '0' ? num : '';
}

function extractBillNumFromText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const patterns = [
    /(?:مردود|مرتجع)\s*(?:مبيعات\s*)?(?:بال)?(?:فات?[او]?رة?\s*)?(\d+)/i,
    /(?:مبيعات\s*)?(?:بال)?(?:فات?[او]?رة?|فت?[او]?رة?)\s*(\d+)/i,
    /(?:invoice|bill)\s*#?\s*(\d+)/i
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m?.[1]) return normalizeBillNum(m[1]);
  }
  return '';
}

function isInvoiceText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (isSalesReturnText(s)) return true;
  if (/(?:مبيعات|فات?[او]?رة?|invoice|bill)/i.test(s)) return true;
  return false;
}

function isPaymentOrReconciliationText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (isSalesReturnText(s)) return false;
  return /(?:سند|تسديد|تصغير|تصفير|مطابقة|ترصيد|دفعة|خصم|حسم)/i.test(s);
}

function resolveBillNum(row) {
  const fromField = normalizeBillNum(row.bill_num ?? row.BillNum);
  if (fromField) return fromField;
  const text = movementText(row);
  if (isPaymentOrReconciliationText(text) && !isSalesReturnText(text)) return '';
  if (!isInvoiceText(text)) return '';
  return extractBillNumFromText(text);
}

function normalizeAccSeq(value) {
  const seq = String(value ?? '').replace(/[^0-9]/g, '');
  return seq && seq !== '0' ? seq : '';
}

/**
 * ترتيب حسب النوع: فاتورة البيع والمردود قد يحملان الرقم نفسه في الإداري.
 * prefer = 'return' لحركات الدائن (مردود)، 'sale' لحركات المدين.
 */
function kindOrderSql(prefer) {
  if (prefer === 'return') return `ORDER BY CASE WHEN CAST(kind AS INTEGER) IN (2, 5) THEN 0 ELSE 1 END, seq`;
  if (prefer === 'sale') return `ORDER BY CASE WHEN CAST(kind AS INTEGER) IN (2, 5) THEN 1 ELSE 0 END, seq`;
  return 'ORDER BY seq';
}

function invoiceRowsByNum(num, accSeq, scopePrefix = '', prefer = '') {
  const acc = normalizeAccSeq(accSeq);
  const yearSql = scopePrefix
    ? `seq LIKE ?`
    : `IFNULL(seq, '') NOT LIKE 'PY%'`;
  const order = kindOrderSql(prefer);
  const yearArgs = scopePrefix ? [`${scopePrefix}:%`] : [];
  if (acc) {
    const scoped = db.prepare(`SELECT * FROM invoices WHERE num = ? AND acc_seq = ? AND ${yearSql} ${order}`)
      .all(num, acc, ...yearArgs);
    if (scoped.length) return scoped;
  }
  const any = db.prepare(`SELECT * FROM invoices WHERE num = ? AND ${yearSql} ${order}`).all(num, ...yearArgs);
  // مع حساب محدد: فقط فواتير الحساب أو فروعه — لا نفتح فاتورة زبون آخر بنفس الرقم.
  return acc ? any.filter((row) => invoiceBelongsToAccount(row, acc)) : any;
}

function lookupBillSeqByNum(billNum, accSeq, scopePrefix = '', prefer = '') {
  const num = normalizeBillNum(billNum);
  if (!num) return '';
  const acc = normalizeAccSeq(accSeq);
  const rows = invoiceRowsByNum(num, acc, scopePrefix, prefer);
  if (rows.length) return String(rows[0].seq);
  if (!acc) return '';
  // سلوك قديم: أول فاتورة بالرقم (يتحقق فتحها لاحقاً من ملكية الحساب).
  return String(invoiceRowsByNum(num, '', scopePrefix, prefer)[0]?.seq || '');
}

function isInvoiceMovement(row) {
  const text = movementText(row);
  if (isPaymentOrReconciliationText(text) && !isSalesReturnText(text)) return false;

  if (normalizeBillSeq(row.bill_seq ?? row.billSeq)) {
    if (isPaymentOrReconciliationText(text) && !/(?:فات|مبيع)/i.test(text)) return false;
    return true;
  }
  if (normalizeBillNum(row.bill_num ?? row.BillNum)) return true;
  if (!isInvoiceText(text)) return false;
  return Boolean(extractBillNumFromText(text));
}

function isDebitJournalRow(row) {
  const dept = row?.is_debit ?? row?.Dept;
  return dept === 1 || dept === true || dept === 'True' || dept === '1';
}

function movementText(row) {
  return String(row?.exp1 ?? row?.Exp1 ?? row?.description ?? row?.remarks ?? row?.Remarks ?? '').trim();
}

function isSalesReturnText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/مردود|مرتجع/i.test(s) && /(?:فات|مبيع)/i.test(s)) return true;
  return /مردود\s*مبيعات/i.test(s);
}

/**
 * الفاتورة المرتبطة بحركة الكشف — فقط إن كانت فعلاً فاتورة هذا الحساب.
 * يمنع تصادم BillSeq لسند مع تسلسل فاتورة لزبون آخر.
 */
function linkedInvoiceRow(row) {
  const billSeq = resolveBillSeq(row);
  if (!billSeq) return null;
  const invoice = findInvoiceRowByRef(billSeq);
  if (!invoice) return null;
  const rowNum = normalizeBillNum(row.bill_num ?? row.BillNum);
  const invNum = normalizeBillNum(invoice.num);
  if (rowNum && invNum && rowNum !== invNum) return null;
  const acc = normalizeAccSeq(row.acc_seq ?? row.Acc ?? row.accSeq);
  if (!acc) return invoice;
  if (invoiceHeaderBelongsToAccount(invoice, acc)) return invoice;
  // Two مختلف (مردود/معدّلة): نقبل إن طابق رقم القيد رقم الفاتورة.
  if (rowNum && invNum && rowNum === invNum) return invoice;
  return null;
}

function hasReturnWord(text) {
  return /مردود|مرتجع|ارجاع|إرجاع|راجع/i.test(String(text || ''));
}

/** مردود مبيعات — حركة دائن بنص المردود، أو مرتبطة بفاتورة نوعها مرتجع (2/5). */
function isSalesReturnMovement(row) {
  if (isDebitJournalRow(row)) return false;

  const text = movementText(row);
  if (isSalesReturnText(text)) return true;
  if (isPaymentOrReconciliationText(text)) return false;

  const billKind = row.bill_kind ?? row.BillKind;
  const hasBillRef = Boolean(normalizeBillSeq(row.bill_seq ?? row.billSeq) || normalizeBillNum(row.bill_num ?? row.BillNum));
  if (isReturnInvoiceKind(billKind) && hasBillRef && hasReturnWord(text)) return true;

  const invoice = linkedInvoiceRow(row);
  return Boolean(invoice && isReturnInvoiceKind(invoice.kind));
}

function isSalesInvoiceMovement(row) {
  return isDebitJournalRow(row) && isInvoiceMovement(row) && !isSalesReturnText(movementText(row));
}

/**
 * حركة دائن مرتبطة بفاتورة بيع (تعديل/تخفيض/حسم على الفاتورة) — تُفتح منها الفاتورة.
 * لا تشمل السندات والمطابقات.
 */
function isInvoiceAdjustmentMovement(row) {
  if (isDebitJournalRow(row)) return false;
  const text = movementText(row);
  if (isPaymentOrReconciliationText(text) && !/(?:فات|مبيع)/i.test(text)) return false;
  if (/(?:سند|تسديد|دفعة)/i.test(text)) return false;
  const invoice = linkedInvoiceRow(row);
  return Boolean(invoice && !isReturnInvoiceKind(invoice.kind));
}

function resolveBillSeq(row) {
  const scope = journalYearScope(row);
  let direct = normalizeBillSeq(row.bill_seq ?? row.billSeq);
  if (scope) {
    if (direct && !/^PY/i.test(direct)) {
      const suffix = pySeqSuffix(direct);
      direct = suffix ? `${scope}:${suffix}` : '';
    }
    if (direct) return direct;
    const accSeq = normalizeAccSeq(row.acc_seq ?? row.Acc ?? row.accSeq);
    return lookupBillSeqByNum(resolveBillNum(row), accSeq, scope, rowKindPreference(row));
  }
  if (direct && !/^PY/i.test(direct)) return direct;
  const accSeq = normalizeAccSeq(row.acc_seq ?? row.Acc ?? row.accSeq);
  return lookupBillSeqByNum(resolveBillNum(row), accSeq, '', rowKindPreference(row));
}

function rowKindPreference(row) {
  if (isDebitJournalRow(row)) return 'sale';
  const billKind = row.bill_kind ?? row.BillKind;
  if (isReturnInvoiceKind(billKind) || hasReturnWord(movementText(row))) return 'return';
  return '';
}

function roundAmount(n) {
  const x = Number(n);
  if (Number.isNaN(x)) return 0;
  return Math.round(x * 100) / 100;
}

/** مبلغ السطر — نثق بقيمة Edari إلا إذا خالفت الكمية × السعر */
function lineTotal(quant, price, stored) {
  const q = Number(quant || 0);
  const p = Number(price || 0);
  const computed = roundAmount(q * p);
  const storedN = roundAmount(stored);
  if (storedN > 0 && computed > 0 && Math.abs(storedN - computed) > 1) {
    return computed;
  }
  if (storedN > 0) return storedN;
  return computed;
}

function isActiveInvoiceLine(line) {
  const quant = Number(line?.quant ?? 0);
  const bonus = Number(line?.bonus ?? 0);
  const price = Number(line?.price ?? 0);
  const total = Number(line?.lineTotal ?? line?.line_total ?? 0);
  const name = String(line?.matName ?? line?.mat_name ?? '').trim();
  const mat = String(line?.mat ?? '').trim();
  return quant !== 0 || bonus !== 0 || price !== 0 || total !== 0 || Boolean(name) || Boolean(mat);
}

function filterActiveInvoiceLines(lines = []) {
  return (lines || []).filter(isActiveInvoiceLine);
}

/**
 * إجمالي الفاتورة من مجموع البنود؛ الصافي = الإجمالي − الحسومات.
 * لا نستخدم Payment كصافي إلا إن طابق (إجمالي − خصم) لتجنب أخطاء Edari.
 */
function resolveInvoiceTotals(header, lines = []) {
  const discount = roundAmount(Math.max(0, Number(header?.discount ?? 0)));
  const headerTotal = roundAmount(Math.max(0, Number(header?.total ?? 0)));
  const headerPayment = roundAmount(Math.max(0, Number(header?.payment ?? 0)));
  const headerLineCount = Number(header?.line_count ?? 0);

  const activeLines = filterActiveInvoiceLines(lines);
  const linesSum = roundAmount(
    activeLines.reduce((s, l) => s + roundAmount(l.lineTotal ?? 0), 0)
  );

  let total = headerTotal;
  if (linesSum > 0) {
    total = linesSum;
    if (
      headerTotal > 0
      && headerLineCount > 0
      && activeLines.length < headerLineCount
      && headerTotal > linesSum
    ) {
      total = headerTotal;
    } else if (headerTotal > 0 && Math.abs(headerTotal - linesSum) <= Math.max(1, headerTotal * 0.002)) {
      total = headerTotal;
    }
  } else if (!total && linesSum > 0) {
    total = linesSum;
  }

  const netFromFormula = roundAmount(Math.max(0, total - discount));
  let netPay = netFromFormula;
  if (headerPayment > 0 && Math.abs(headerPayment - netFromFormula) <= 1) {
    netPay = headerPayment;
  }

  return { total, discount, netPay, payment: headerPayment, linesSum };
}

function mapInvoiceRow(row, account, totals) {
  if (!row) return null;
  const t = totals || resolveInvoiceTotals(row, []);
  return {
    seq: row.seq,
    year: (String(row.seq || '').match(/^PY(20\d{2}):/i) || [])[1] || '',
    num: row.num,
    kind: row.kind,
    kindLabel: invoiceKindLabel(row.kind),
    isReturn: isReturnInvoiceKind(row.kind),
    date: row.inv_date,
    total: t.total,
    payment: t.payment,
    discount: t.discount,
    netPay: t.netPay,
    lineCount: row.line_count,
    remarks: row.remarks,
    accSeq: row.acc_seq,
    accountNum: account?.num || '',
    accountName: account?.name1 || ''
  };
}

function mapInvoiceLineRow(row) {
  const quant = Number(row.quant || 0);
  const price = Number(row.price || 0);
  const bonus = Number(row.bonus || 0);
  return {
    billNo: row.bill_no,
    mat: row.mat,
    matNum: row.mat_num || row.mat || '',
    matName: row.mat_name || '',
    quant,
    bonus,
    price,
    lineTotal: lineTotal(quant, price, row.line_total),
    remarks: row.remarks || '',
    kind: row.kind
  };
}

function prepareInvoiceLinesFromDb(rows = []) {
  return [...rows].sort((a, b) => {
    const ba = Number(a.bill_no || 0);
    const bb = Number(b.bill_no || 0);
    if (ba !== bb) return ba - bb;
    return Number(a.id || 0) - Number(b.id || 0);
  });
}

function repairInvoiceLineBillNumbers(billSeq) {
  const seq = normalizeBillSeq(billSeq);
  if (!seq) return;

  const rows = db.prepare(`
    SELECT id, bill_no FROM invoice_lines WHERE bill_seq = ? ORDER BY id
  `).all(seq);
  if (rows.length < 2) return;

  const billNos = rows.map((row) => Number(row.bill_no || 0));
  const zeroCount = billNos.filter((n) => !n).length;
  const uniqueCount = new Set(billNos.filter((n) => n > 0)).size;
  const needsRepair = zeroCount > 0 || uniqueCount < rows.length;
  if (!needsRepair) return;

  const update = db.prepare('UPDATE invoice_lines SET bill_no = ? WHERE id = ?');
  const tx = db.transaction(() => {
    rows.forEach((row, index) => update.run(index + 1, row.id));
  });
  tx();
}

/** المردود قد يُخزَّن بإشارة سالبة في بعض نسخ الإداري — نعرضه بقيم موجبة. */
function absFields(row, keys) {
  const out = { ...row };
  for (const key of keys) {
    if (out[key] != null && out[key] !== '') out[key] = Math.abs(Number(out[key]) || 0);
  }
  return out;
}

function loadInvoiceDetail(rawInvoice) {
  if (!rawInvoice) return null;
  const isReturn = isReturnInvoiceKind(rawInvoice.kind);
  const invoice = isReturn ? absFields(rawInvoice, ['total', 'payment', 'discount']) : rawInvoice;
  const seq = String(invoice.seq);
  const account = invoice.acc_seq
    ? db.prepare('SELECT seq, num, name1 FROM accounts WHERE seq = ?').get(String(invoice.acc_seq))
    : null;
  repairInvoiceLineBillNumbers(seq);
  const rawLines = db.prepare(`
    SELECT * FROM invoice_lines WHERE bill_seq = ? ORDER BY bill_no, id
  `).all(seq).map((line) => (isReturn ? absFields(line, ['quant', 'price', 'bonus', 'line_total']) : line));
  const mappedLines = filterActiveInvoiceLines(
    prepareInvoiceLinesFromDb(rawLines).map(mapInvoiceLineRow)
  );
  const totals = resolveInvoiceTotals(invoice, mappedLines);
  return {
    invoice: mapInvoiceRow(invoice, account, totals),
    lines: mappedLines
  };
}

function getInvoiceByBillSeq(billSeq, accSeq = '') {
  const invoice = findInvoiceRowByRef(billSeq, accSeq);
  if (!invoice) return null;
  return loadInvoiceDetail(invoice);
}

function getInvoiceByNum(billNum, accSeq, scopePrefix = '', prefer = '') {
  const num = normalizeBillNum(billNum);
  if (!num) return null;
  const rows = invoiceRowsByNum(num, accSeq, scopePrefix, prefer);
  if (!rows.length) return null;
  let fallback = null;
  for (const row of rows) {
    const detail = loadInvoiceDetail(row);
    if (!fallback) fallback = detail;
    if (detail?.lines?.length) return detail;
  }
  return fallback;
}

function getInvoiceByRef(ref) {
  return getInvoiceForExport(ref, 'auto');
}

function getInvoiceForExport(ref, mode = 'auto', accSeq, options = {}) {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  const prefer = options.prefer === 'return' || options.prefer === 'sale' ? options.prefer : '';
  if (mode === 'seq') return getInvoiceByBillSeq(raw, accSeq);
  // «PY2025:5000» = الرقم 5000 ضمن سنة 2025 — لا نضم أرقام السنة إلى رقم الفاتورة.
  const scope = yearScopeFromRef(raw);
  const numRef = scope ? pySeqSuffix(raw) : raw;
  if (mode === 'num') return getInvoiceByNum(numRef, accSeq, scope, prefer);

  if (findInvoiceRowByRef(raw, accSeq)) {
    return getInvoiceByBillSeq(raw, accSeq);
  }
  const byNum = getInvoiceByNum(numRef, accSeq, scope, prefer);
  if (byNum) return byNum;
  return getInvoiceByBillSeq(raw, accSeq);
}

function canAgentAccessInvoice(agentId, ref, options = {}) {
  const raw = String(ref ?? '').trim();
  if (!raw) return false;
  const accHint = normalizeAccSeq(options.accSeq);
  const seqKeys = invoiceSeqCandidates(raw);
  const suffix = pySeqSuffix(raw);
  if (suffix && !seqKeys.includes(suffix)) seqKeys.push(suffix);

  for (const seq of seqKeys) {
    if (accHint) {
      const journalScoped = db.prepare(
        'SELECT acc_seq FROM journal WHERE bill_seq = ? AND acc_seq = ? LIMIT 1'
      ).get(seq, accHint);
      if (journalScoped && canAgentAccess(agentId, journalScoped.acc_seq)) return true;
      const journalPy = db.prepare(
        `SELECT acc_seq FROM journal WHERE acc_seq = ? AND (bill_seq = ? OR bill_seq LIKE 'PY%:' || ?) LIMIT 1`
      ).get(accHint, seq, suffix || seq);
      if (journalPy && canAgentAccess(agentId, journalPy.acc_seq)) return true;
    }
    const journalRows = db.prepare(
      `SELECT DISTINCT acc_seq FROM journal WHERE bill_seq = ? OR bill_seq LIKE 'PY%:' || ?`
    ).all(seq, suffix || seq);
    for (const row of journalRows) {
      if (row?.acc_seq && canAgentAccess(agentId, row.acc_seq)) return true;
    }

    const invoice = findInvoiceRowByRef(seq);
    if (invoice?.acc_seq && canAgentAccess(agentId, invoice.acc_seq)) return true;
  }

  // «PY2025:5000»: الرقم بعد البادئة فقط.
  const num = yearScopeFromRef(raw) ? pySeqSuffix(raw) : normalizeBillNum(raw);
  if (num) {
    if (accHint) {
      const journalScoped = db.prepare(
        'SELECT acc_seq FROM journal WHERE bill_num = ? AND acc_seq = ? LIMIT 1'
      ).get(num, accHint);
      if (journalScoped && canAgentAccess(agentId, journalScoped.acc_seq)) return true;

      const invoiceScoped = db.prepare(
        'SELECT acc_seq FROM invoices WHERE num = ? AND acc_seq = ? LIMIT 1'
      ).get(num, accHint);
      if (invoiceScoped?.acc_seq && canAgentAccess(agentId, invoiceScoped.acc_seq)) return true;
    }

    const journalRows = db.prepare(
      'SELECT DISTINCT acc_seq FROM journal WHERE bill_num = ?'
    ).all(num);
    for (const row of journalRows) {
      if (row?.acc_seq && canAgentAccess(agentId, row.acc_seq)) return true;
    }

    const invoiceRows = db.prepare(
      'SELECT DISTINCT acc_seq FROM invoices WHERE num = ?'
    ).all(num);
    for (const row of invoiceRows) {
      if (row?.acc_seq && canAgentAccess(agentId, row.acc_seq)) return true;
    }
  }

  return false;
}

module.exports = {
  invoiceKindLabel,
  normalizeBillSeq,
  invoiceSeqCandidates,
  journalYearScope,
  yearScopeFromRef,
  normalizeBillNum,
  normalizeAccSeq,
  extractBillNumFromText,
  resolveBillNum,
  isInvoiceMovement,
  isSalesInvoiceMovement,
  isSalesReturnMovement,
  isInvoiceAdjustmentMovement,
  isSalesReturnText,
  invoiceBelongsToAccount,
  isReturnInvoiceKind,
  resolveBillSeq,
  getInvoiceByBillSeq,
  getInvoiceByNum,
  getInvoiceByRef,
  getInvoiceForExport,
  canAgentAccessInvoice,
  mapInvoiceRow,
  mapInvoiceLineRow,
  resolveInvoiceTotals,
  lineTotal,
  isActiveInvoiceLine,
  filterActiveInvoiceLines,
  roundAmount
};
