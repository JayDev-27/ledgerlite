import { describe, it, expect } from 'vitest';
import { parseStatementCsv } from '@/lib/csv/statement';

/** Realistic Indian bank exports: every row must land on the right side of the ledger. */
describe('Bank statements — debits and credits never mix', () => {
  it('HDFC: two-digit years, Withdrawal Amt./Deposit Amt. columns', () => {
    const csv = [
      'Date,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance',
      '01/11/26,SALARY CREDIT ACME LTD,REF1,01/11/26,,85000.00,"1,25,000.00"',
      '02/11/26,UPI-SWIGGY-DINNER,REF2,02/11/26,420.00,,"1,24,580.00"',
      '05/11/26,NEFT-RENT NOV,REF3,05/11/26,"35,000.00",,"89,580.00"',
      '07/11/26,INTEREST PAID,REF4,07/11/26,,312.50,"89,892.50"',
    ].join('\n');
    const rows = parseStatementCsv(csv)!.rows;
    expect(rows.map((r) => [r.date, r.direction, r.amount])).toEqual([
      ['2026-11-01', 'credit', 85000],
      ['2026-11-02', 'debit', 420],
      ['2026-11-05', 'debit', 35000],
      ['2026-11-07', 'credit', 312.5],
    ]);
  });

  it('SBI: "1 Nov 2026" dates with Debit/Credit columns', () => {
    const csv = [
      'Txn Date,Value Date,Description,Ref No./Cheque No.,Debit,Credit,Balance',
      '1 Nov 2026,1 Nov 2026,BY TRANSFER-NEFT SALARY,X1,,60000,70000',
      '3 Nov 2026,3 Nov 2026,TO TRANSFER-UPI AMAZON,X2,1299,,68701',
    ].join('\n');
    const rows = parseStatementCsv(csv)!.rows;
    expect(rows.map((r) => [r.date, r.direction, r.amount])).toEqual([
      ['2026-11-01', 'credit', 60000],
      ['2026-11-03', 'debit', 1299],
    ]);
  });

  it('ICICI: Transaction Remarks with "Withdrawal Amount (INR )" headers and 05-Nov-26 dates', () => {
    const csv = [
      'S No.,Value Date,Transaction Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )',
      '1,05-Nov-26,05-Nov-26,-,UPI/ZOMATO/ORDER,560.00,0.00,9440.00',
      '2,06-Nov-26,06-Nov-26,-,REFUND ZOMATO,0.00,560.00,10000.00',
    ].join('\n');
    const rows = parseStatementCsv(csv)!.rows;
    expect(rows.map((r) => [r.date, r.direction, r.amount, r.merchant])).toEqual([
      ['2026-11-05', 'debit', 560, 'UPI/ZOMATO/ORDER'],
      ['2026-11-06', 'credit', 560, 'REFUND ZOMATO'],
    ]);
  });

  it('single Amount column with Dr/Cr markers', () => {
    const csv = [
      'Date,Description,Amount,Balance',
      '10/11/2026,ATM CASH,2000.00 Dr,8000.00',
      '11/11/2026,IMPS FROM FRIEND,1500.00 Cr,9500.00',
    ].join('\n');
    const rows = parseStatementCsv(csv, { currency: 'INR' })!.rows;
    expect(rows.map((r) => [r.date, r.direction, r.amount])).toEqual([
      ['2026-11-10', 'debit', 2000],
      ['2026-11-11', 'credit', 1500],
    ]);
  });

  it('a 600-row statement keeps every debit and credit separate with exact totals', () => {
    const lines = ['Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance'];
    let balance = 500000;
    let debits = 0;
    let credits = 0;
    for (let i = 0; i < 600; i++) {
      const day = String((i % 28) + 1).padStart(2, '0');
      if (i % 5 === 0) {
        const amt = 1000 + i;
        balance += amt;
        credits += amt;
        lines.push(`${day}/10/26,NEFT CREDIT ${i},,${amt.toFixed(2)},${balance.toFixed(2)}`);
      } else {
        const amt = 100 + (i % 97);
        balance -= amt;
        debits += amt;
        lines.push(`${day}/10/26,UPI PAYMENT ${i},${amt.toFixed(2)},,${balance.toFixed(2)}`);
      }
    }
    const rows = parseStatementCsv(lines.join('\n'))!.rows;
    expect(rows).toHaveLength(600);
    expect(rows.every((r) => r.direction !== 'unknown' && /^2026-10-\d{2}$/.test(r.date))).toBe(true);
    const sum = (d: string) => rows.filter((r) => r.direction === d).reduce((s, r) => s + r.amount, 0);
    expect(sum('credit')).toBe(credits);
    expect(sum('debit')).toBe(debits);
    expect(rows.filter((r) => r.direction === 'credit')).toHaveLength(120);
  });
});
