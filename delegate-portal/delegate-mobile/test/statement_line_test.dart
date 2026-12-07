import 'package:flutter_test/flutter_test.dart';

import 'package:edari_delegate/core/utils/statement_helpers.dart';
import 'package:edari_delegate/models/models.dart';

StatementLine line(Map<String, dynamic> json) => StatementLine.fromJson(json);

void main() {
  test('return invoice on credit side opens by seq', () {
    final l = line({
      'credit': 300,
      'hasInvoice': true,
      'isReturnInvoice': true,
      'billSeq': '101',
      'clickable': true,
    });
    expect(l.isInvoiceLine, isTrue);
    expect(l.invoiceLookup?.ref, '101');
    expect(l.invoiceLookup?.by, 'seq');
    expect(txTypeLabel(l), 'مردود');
  });

  test('modified invoice credit adjustment opens the invoice', () {
    final l = line({
      'credit': 200,
      'hasInvoice': true,
      'isInvoiceAdjustment': true,
      'billSeq': '106',
      'clickable': true,
    });
    expect(l.isInvoiceLine, isTrue);
    expect(l.invoiceLookup?.ref, '106');
    expect(txTypeLabel(l), 'تعديل فاتورة');
  });

  test('server clickable=false hides the button', () {
    final l = line({'debit': 500, 'hasInvoice': true, 'billSeq': '9', 'clickable': false});
    expect(l.invoiceLookup, isNull);
  });

  test('older servers without clickable keep debit-only sales rule', () {
    final sale = line({'debit': 500, 'hasInvoice': true, 'billSeq': '9'});
    final credit = line({'credit': 500, 'hasInvoice': true, 'billSeq': '9'});
    expect(sale.isInvoiceLine, isTrue);
    expect(credit.isInvoiceLine, isFalse);
  });
}
