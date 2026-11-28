/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatINR, parseAmount, splitEqually } from './money.ts';
import { parseDate, addMonths } from './dates.ts';
import { parseCSV, toCSV, parseExpenseCSV } from './csv.ts';
import { balances, myShare, validateShares } from './split.ts';
import { buildReview, type StatementTxn } from './statementReview.ts';
import { supabaseHost, supabaseUrlProblem } from './supabaseUrl.ts';
import {
  classify,
  detectAccount,
  detectHolder,
  holderVariants,
  parseStatementText,
  statementEndDate,
} from './statementParser.ts';
import {
  daysElapsed,
  isLatest,
  periodContaining,
  periodLabel,
  selectedBucketIndex,
  shiftPeriod,
  trendBuckets,
} from './period.ts';
import {
  fromSharedExpense,
  fromSharedSettlement,
  involvesAccounts,
  missingFriends,
  toSharedExpense,
  toSharedSettlement,
} from './sharing.ts';
import { proposeCategories } from './organise.ts';
import { filterEntries } from './filters.ts';
import { findTransfers, isTransferNote } from './transfers.ts';
import { annotateRefunds, creditLeft, findRefunds, samePayee, spentShare } from './refunds.ts';

test('formatINR uses Indian digit grouping', () => {
  assert.equal(formatINR(1234567), '₹12,34,567');
  assert.equal(formatINR(999), '₹999');
  assert.equal(formatINR(1000.5), '₹1,000.50');
  assert.equal(formatINR(-2500), '-₹2,500');
});

test('parseAmount', () => {
  assert.equal(parseAmount('₹ 1,250.50'), 1250.5);
  assert.equal(parseAmount('Rs. 300'), 300);
  assert.equal(parseAmount('-45'), -45);
  assert.ok(Number.isNaN(parseAmount('abc')));
  assert.ok(Number.isNaN(parseAmount('')));
});

test('splitEqually keeps every paisa', () => {
  assert.deepEqual(splitEqually(100, 3), [33.34, 33.33, 33.33]);
  assert.equal(
    splitEqually(1000, 7)
      .reduce((a, b) => a + b, 0)
      .toFixed(2),
    '1000.00',
  );
});

test('parseDate handles bank formats, day-first', () => {
  assert.equal(parseDate('2026-11-13'), '2026-11-13');
  assert.equal(parseDate('13/11/2026'), '2026-11-13');
  assert.equal(parseDate('03-04-26'), '2026-04-03');
  assert.equal(parseDate('13 Nov 2026'), '2026-11-13');
  assert.equal(parseDate('13-Nov-26'), '2026-11-13');
  assert.equal(parseDate('31/02/2026'), null);
  assert.equal(parseDate('hello'), null);
});

test('addMonths crosses years', () => {
  assert.equal(addMonths('2026-01', -1), '2025-12');
  assert.equal(addMonths('2026-11', 2), '2027-01');
});

test('CSV round trip with quotes, commas and newlines', () => {
  const csv = toCSV(
    ['a', 'b'],
    [
      ['x, y', 'say "hi"'],
      ['line\nbreak', 5],
    ],
  );
  assert.deepEqual(parseCSV(csv), [
    ['a', 'b'],
    ['x, y', 'say "hi"'],
    ['line\nbreak', '5'],
  ]);
});

test('import app export format', () => {
  const r = parseExpenseCSV('Date,Amount,Category,Note\n2026-11-01,250,Food,Lunch\n2026-11-02,abc,Food,x\n');
  assert.deepEqual(r.rows, [{ date: '2026-11-01', amount: 250, category: 'Food', note: 'Lunch' }]);
  assert.equal(r.skipped.length, 1);
});

test('import bank statement: preamble, debit column, credits skipped', () => {
  const csv = [
    'Account Statement,,,,',
    'Txn Date,Narration,Withdrawal Amt.,Deposit Amt.,Balance',
    '05/11/2026,UPI-SWIGGY,"1,240.00",,10000',
    '06/11/2026,SALARY,,50000,60000',
  ].join('\n');
  const r = parseExpenseCSV(csv);
  assert.deepEqual(r.rows, [{ date: '2026-11-05', amount: 1240, category: '', note: 'UPI-SWIGGY' }]);
  assert.equal(r.skipped[0].reason, 'Not a debit');
});

test('myShare', () => {
  assert.equal(myShare({ amount: 500, shares: [] }), 500);
  assert.equal(
    myShare({
      amount: 900,
      shares: [
        { personId: 'me', amount: 300 },
        { personId: 'a', amount: 600 },
      ],
    }),
    300,
  );
});

test('balances: I paid, they paid, settlements', () => {
  const b = balances(
    [
      // I paid 900 for me, A, B equally -> A owes 300, B owes 300
      {
        paidBy: 'me',
        shares: [
          { personId: 'me', amount: 300 },
          { personId: 'A', amount: 300 },
          { personId: 'B', amount: 300 },
        ],
      },
      // A paid 400 split with me -> I owe A 200
      {
        paidBy: 'A',
        shares: [
          { personId: 'me', amount: 200 },
          { personId: 'A', amount: 200 },
        ],
      },
      { paidBy: 'me', shares: [] }, // not split, ignored
    ],
    [{ personId: 'B', amount: 300, direction: 'received' }],
  );
  assert.deepEqual(b, { A: 100, B: 0 });
});

test('validateShares', () => {
  assert.equal(validateShares(100, [{ amount: 50 }, { amount: 50 }]), null);
  assert.match(validateShares(100, [{ amount: 50 }])!, /add up/);
});

test('statement review: debits -> expenses, credits -> credits, transfers -> transfers; duplicates unselected', () => {
  const t = (date: string, amount: number, extra: Partial<StatementTxn> = {}): StatementTxn => ({
    date,
    amount,
    description: 'x',
    direction: 'debit',
    kind: 'spend',
    category: 'cat_other',
    ...extra,
  });
  const r = buildReview(
    [
      t('2026-11-01', 485),
      t('2026-11-02', 85000, { direction: 'credit' }),
      t('2026-11-03', 299, { direction: 'credit' }), // refund; an expense of 299 exists but that's a different type
      t('2026-11-04', 18200, { kind: 'transfer' }),
      t('2026-11-05', 50),
      t('2026-11-05', 50), // second identical tea; only one exists already
    ],
    [
      { date: '2026-11-05', amount: 50, type: 'expense' },
      { date: '2026-11-03', amount: 299, type: 'expense' },
    ],
  );
  assert.equal(r.debits, 4);
  assert.equal(r.credits, 2);
  assert.deepEqual(
    r.rows.map((x) => [x.date, x.amount, x.type, x.selected, x.duplicate]),
    [
      ['2026-11-05', 50, 'expense', false, true],
      ['2026-11-05', 50, 'expense', true, false],
      ['2026-11-04', 18200, 'transfer', true, false],
      ['2026-11-03', 299, 'credit', true, false],
      ['2026-11-02', 85000, 'credit', true, false],
      ['2026-11-01', 485, 'expense', true, false],
    ],
  );
});

test('supabase URL checks catch common setup mistakes', () => {
  assert.equal(supabaseUrlProblem('https://abcdefghijklmnop.supabase.co'), null);
  assert.equal(supabaseUrlProblem('https://abcdefghijklmnop.supabase.co/'), null);
  assert.equal(supabaseUrlProblem(undefined), null);
  assert.match(supabaseUrlProblem('https://your-project-ref.supabase.co')!, /example value/);
  assert.match(supabaseUrlProblem('https://supabase.com/dashboard/project/abcd')!, /dashboard/);
  assert.match(supabaseUrlProblem('https://abcd.supabase.co/rest/v1')!, /remove "\/rest\/v1"/);
  assert.match(supabaseUrlProblem('"https://abcd.supabase.co"')!, /quotes/);
  assert.match(supabaseUrlProblem('https://abcd.supabase.co ')!, /spaces/);
  assert.match(supabaseUrlProblem('http://abcd.supabase.co')!, /https/);
  assert.equal(supabaseUrlProblem('http://127.0.0.1:54321'), null);
  assert.match(supabaseUrlProblem('abcd.supabase.co')!, /not a valid URL/);
  assert.equal(supabaseHost('https://abcd.supabase.co'), 'abcd.supabase.co');
});

// Synthetic statement layouts (invented data) in the shape the Edge Function produces.
const CARD_PAGE = [
  '                                                                  08 JAN 2027                   512.30',
  '             MR TEST USER                                         25 DEC 2026 To 24 JAN 2027         12,345.67',
  '       25 DEC 2026 To 24 JAN 2027                                    12,345.67',
  '                 OPENING BALANCE                                                    18,250.00',
  '       26DEC     TO 4111 1111 1111 1234                                             20,000.00  CR',
  '       23DEC     Blinkit Foods Limit  GURGAON  IND                                    168.00',
  '       24DEC     MW Swiggy Instamart  BENGALURU                                        95.00  CR',
  '       28DEC     RSP*ZOMATO LIMITED  GURUGRAM   HAR                                 1,500.50',
  '       03JAN     UBER INDIA SYSTEMS  THANE   IND                                      175.73',
  '       05JAN     LOTUS HOSPITALITY P BENGALURU  KAR                                 252.00',
  '       24JAN      NET OUTSTANDING BALANCE                                           12,345.67',
  '                  TOTAL PURCHASE OUTSTANDING                                        12,345.67',
  'statement date and are yet to be reflected.    The credit limit and cash withdrawal limit are',
].join('\n');

test('statement parser: credit card layout (HSBC style)', () => {
  const r = parseStatementText([CARD_PAGE]);
  assert.equal(r.layout, 'single-amount');
  assert.deepEqual(
    r.transactions.map((t) => [t.date, t.amount, t.direction, t.description, t.category, t.kind]),
    [
      ['2026-12-26', 20000, 'credit', 'Card bill payment (card ••1234)', 'cat_other', 'transfer'],
      ['2026-12-23', 168, 'debit', 'Blinkit', 'cat_groceries', 'spend'],
      ['2026-12-24', 95, 'credit', 'Swiggy Instamart', 'cat_groceries', 'spend'],
      ['2026-12-28', 1500.5, 'debit', 'Zomato', 'cat_food', 'spend'],
      ['2027-01-03', 175.73, 'debit', 'Uber', 'cat_transport', 'spend'],
      ['2027-01-05', 252, 'debit', 'Lotus Hospitality', 'cat_food', 'spend'],
    ],
  );
  // Card numbers never end up in a description.
  assert.ok(r.transactions.every((t) => !/\d{5,}|\d{4}[ -]\d{4}/.test(t.description))); // at most the last 4 digits
});

test('statement parser: bank layout with Withdrawal / Deposit columns', () => {
  const page = [
    '         HDFC BANK Statement of Account 01/11/2026 to 30/11/2026',
    '         Date        Narration                                           Chq/Ref    Withdrawal Amt.   Deposit Amt.    Balance',
    '         01/11/26    UPI-SWIGGY-SWIGGY8@ICICI-412233                                485.00                            52,015.00',
    '         02/11/26    SALARY NOV 2026 ACME TECH PVT LTD                                                85,000.00       1,37,015.00',
    '         04/11/26    NEFT-HDFC CREDIT CARD BILL PAYMENT                             18,200.00                         1,16,474.50',
    '         06/11/26    ACH D- BESCOM ELECTRICITY                                      1,845.00                          1,14,317.50',
  ].join('\n');
  const r = parseStatementText([page]);
  assert.equal(r.layout, 'columns');
  assert.deepEqual(
    r.transactions.map((t) => [t.date, t.amount, t.direction, t.description, t.kind]),
    [
      ['2026-11-01', 485, 'debit', 'Swiggy', 'spend'],
      ['2026-11-02', 85000, 'credit', 'Salary Nov 2026 Acme Tech', 'spend'],
      ['2026-11-04', 18200, 'debit', 'Card bill payment', 'transfer'],
      ['2026-11-06', 1845, 'debit', 'Electricity bill', 'spend'],
    ],
  );
});

test('statement parser: statement end date', () => {
  assert.deepEqual(statementEndDate('25 SEP 2026 To 24 OCT 2026'), { year: 2026, month: 10 });
  assert.deepEqual(statementEndDate('Statement from 01/11/2026 to 30/11/2026'), { year: 2026, month: 11 });
  assert.deepEqual(statementEndDate('no dates', new Date(2026, 4, 1)), { year: 2026, month: 5 });
});

test('statement parser: merchant names and categories', () => {
  assert.deepEqual(classify('RSP*BLINK COMMERCE PV BANGALORE   KAR'), {
    description: 'Blinkit',
    category: 'cat_groceries',
    transfer: false,
  });
  assert.deepEqual(classify('FSN ECOMMERCE VENTURES Mumbai   IND'), {
    description: 'Nykaa',
    category: 'cat_shopping',
    transfer: false,
  });
  assert.equal(classify('SHARMA RESTAURANT  GURGAON    HAR').category, 'cat_food');
  assert.equal(classify('CAS*CITY PHARMA RETAIL MUMBAI   IND').category, 'cat_health');
  assert.equal(classify('ZERODHA BROKING SIP').transfer, true);
  assert.equal(classify('Some Unknown Shop  PUNE  IND').description, 'Some Unknown Shop');
});

// Synthetic layouts modelled on other banks' card statements (invented data).
const sumOf = (r: ReturnType<typeof parseStatementText>, dir: 'debit' | 'credit') =>
  r.transactions
    .filter((t) => t.direction === dir)
    .reduce((a, t) => a + t.amount, 0)
    .toFixed(2);

test('statement parser: Axis style — amount column chosen over the cashback column, Dr/Cr marks', () => {
  const page = [
    '                                                               Flipkart Axis Bank Credit Card Statement',
    '          15/09/2026 - 13/10/2026      Credit Limit   2,00,000.00',
    '           DATE                       TRANSACTION DETAILS                    MERCHANT CATEGORY      AMOUNT (Rs.)    CASHBACK EARNED',
    '        Card No:          411111******1111                                 Name    Test User',
    '        18/09/2026  PPSL*MYNTRA DESIGNS PR,KARNATAKA                       CLOTH STORES                   1,000.00 Dr       75.00 Cr',
    '        27/09/2026  FLIPKART PAYMENTS,GURGAON                              MISC STORE                       20.00 Dr        0.00 Cr',
    '        30/09/2026  BBPS PAYMENT RECEIVED - AB12CD34EF                                                    5,000.00 Cr       0.00 Dr',
    '        01/10/2026  FLIPKART PAYMENTS,GURGAON                              MISC STORE                      300.00 Cr       15.00 Dr',
    '        09/10/2026  CASHBACK CREDIT SEP26-MYNTRA:75                                                         75.00 Cr       0.00 Dr',
    'Axis Bank Card No. 411111******1111',
  ].join('\n');
  const r = parseStatementText([page]);
  assert.equal(sumOf(r, 'debit'), '1020.00');
  assert.equal(sumOf(r, 'credit'), '5375.00');
  assert.deepEqual(
    r.transactions.map((t) => [t.description, t.direction, t.kind]),
    [
      ['Myntra', 'debit', 'spend'],
      ['Flipkart', 'debit', 'spend'],
      ['Card bill payment', 'credit', 'transfer'],
      ['Flipkart', 'credit', 'spend'], // a refund, not a bill payment
      ['Cashback', 'credit', 'spend'],
    ],
  );
  assert.equal(r.account?.name, 'Axis Card ••1111');
});

test('statement parser: ICICI style — chart labels left of the date, serial numbers before the narration', () => {
  const page = [
    '                         ICICI Bank CREDIT CARD STATEMENT',
    '                                              Date        SerNo.    Transaction Details           Reward    Intl.  #  Amount (in  `  )',
    '                                              4111XXXXXXXX2222',
    '                                              27/10/2026  11111111111  BBPS Payment received        0               10,000.00 CR',
    '            92%                               27/10/2026  22222222222  SWIGGY IN BANGALORE IN       5                   580.00',
    '                                   8%         04/11/2026  33333333333  AMAZON PAY IN E COMMERC BANGALORE  -93       1,234.50 CR',
    'ICICI Bank. Statement period : October 13, 2026 to November 12, 2026',
  ].join('\n');
  const r = parseStatementText([page]);
  assert.deepEqual(
    r.transactions.map((t) => [t.date, t.description, t.amount, t.direction, t.kind]),
    [
      ['2026-10-27', 'Card bill payment', 10000, 'credit', 'transfer'],
      ['2026-10-27', 'Swiggy', 580, 'debit', 'spend'],
      ['2026-11-04', 'Amazon', 1234.5, 'credit', 'spend'],
    ],
  );
  assert.equal(r.account?.id, 'acct_icici_card_2222');
});

test('statement parser: SBI Card style — bare C / D marks, only 2 card digits shown', () => {
  const page = [
    '    GSTIN of SBI Card : 00AAAAA0000A0AA          Credit Limit ( ` )',
    '          TEST USER                                                    Credit Card Number',
    '                                                                      XXXX XXXX XXXX XX42',
    '        Date                            Transaction Details                       Amount  ( ` )',
    '                                   for Statement Period: 04 Oct 26 to 03 Nov 26',
    '      05 Oct 26  AMAZON PAY INDIA PRIVA www.amazon.in IND (Pay in EMIs)            4,000.00  D',
    '      24 Oct 26  REFUND AMAZON PAY INDIA PRIVA Bengaluru  IND                       112.00  C',
    'SBI Card',
  ].join('\n');
  const r = parseStatementText([page]);
  assert.deepEqual(
    r.transactions.map((t) => [t.date, t.amount, t.direction]),
    [
      ['2026-10-05', 4000, 'debit'],
      ['2026-10-24', 112, 'credit'],
    ],
  );
  assert.equal(r.account?.name, 'SBI Card ••42');
});

test('detectAccount: bank and number that appear most often win', () => {
  const text =
    'IndusInd Bank Credit Card No. 4111XXXXXXXX3333\nCredit Limit\nIndusInd Bank\nPay via ICICI Bank\nCard 4111XXXXXXXX3333';
  assert.deepEqual(detectAccount(text), {
    id: 'acct_indusind_card_3333',
    name: 'IndusInd Card ••3333',
    bank: 'IndusInd',
    kind: 'card',
    last4: '3333',
  });
  assert.equal(
    detectAccount('HDFC BANK Statement of Account\nAccount No : XXXXXXXX5678\nHDFC Bank')?.name,
    'HDFC A/c ••5678',
  );
  assert.equal(detectAccount('no bank here'), null);
});

// Synthetic HDFC savings account layout (invented names, numbers and amounts).
const HDFC_PAGE = [
  '                                                                 HDFC BANK  Page No .: 1',
  '        MR   TEST KUMAR',
  '        1 SOME ROAD                                                 Account No  : 50100000001234  OTHER',
  '        From : 01/04/2026         To : 13/11/2026                           Statement of account',
  '         Date                   Narration                      Chq./Ref.No.     Value Dt  Withdrawal Amt.    Deposit Amt.    Closing Balance',
  '       01/04/26  UPI-ASHA DEVI                                  0000609100000001  01/04/26                         10,000.00        29,906.36',
  '               SHARMA-ASHA01@OKAXIS-',
  '                UTIB0000001-609100000001-UPI',
  '       03/04/26  UPI-RAMESH SINGH-900000000011@YBL-UTIB0       0000121030000018  03/04/26          360.00                          29,546.36',
  '                000002-121030000018-UBER',
  '       11/04/26  UPI-DHRAM-BHARATPE.1A2B3C4D5E123456@        0000121427300033  11/04/26           51.00                          29,495.36',
  '                UNITYPE-UTIB0000003-121427300033-PAY',
  '       01/05/26  SI HGALP0000A0000000001 INDUSIN-01/05/26        000000000000000  01/05/26        2,808.00                          26,687.36',
  '       05/05/26  IMPS-619100000004-TEST KUMAR-HSBC-X              0000619100000004  05/05/26       15,000.00                          11,687.36',
  '                XXXXXXX1111-IMPS TRANSACTION',
  '       06/05/26  NEFT CR-YESB0000001-ZERODHA BROKING           Y   0000000000000005  06/05/26                          5,000.00        16,687.36',
  '                LTD-',
  '       07/05/26  ACH C- ACME INFRA PROJECTS-12345678            0000000000000006  07/05/26                            120.00        16,807.36',
  '       30/06/26  INTEREST PAID TILL 30-JUN-2026                   0000000000000007  30/06/26                            210.50        17,017.86',
  '      HDFC BANK LIMITED',
  '      HDFC Bank GSTIN number details',
  '               STATEMENT SUMMARY :-',
].join('\n');

test('statement parser: HDFC savings account layout', () => {
  const r = parseStatementText([HDFC_PAGE]);
  assert.equal(r.layout, 'columns');
  assert.equal(r.account?.name, 'HDFC A/c ••1234');
  assert.deepEqual(
    r.transactions.map((t) => [t.date, t.amount, t.direction, t.description, t.category, t.kind]),
    [
      ['2026-04-01', 10000, 'credit', 'Asha Devi Sharma', 'cat_other', 'spend'], // surname joined from the wrapped line
      ['2026-04-03', 360, 'debit', 'Uber', 'cat_transport', 'spend'], // the UPI note on the wrapped line says UBER
      ['2026-04-11', 51, 'debit', 'Dhram', 'cat_other', 'spend'], // long digits in the narration must not drop the row
      ['2026-05-01', 2808, 'debit', 'Card bill payment (IndusInd)', 'cat_other', 'transfer'],
      ['2026-05-05', 15000, 'debit', 'Own account transfer', 'cat_other', 'transfer'],
      ['2026-05-06', 5000, 'credit', 'Zerodha', 'cat_investments', 'transfer'],
      ['2026-05-07', 120, 'credit', 'Dividend: Acme Infra Projects', 'cat_other', 'spend'],
      ['2026-06-30', 210.5, 'credit', 'Interest', 'cat_other', 'spend'],
    ],
  );
});

test('account holder detection and name variants', () => {
  assert.equal(detectHolder('        MR   TEST KUMAR\n  address'), 'TEST KUMAR');
  assert.deepEqual(holderVariants('TEST KUMAR'), ['TEST KUMAR', 'KUMAR TEST', 'KUMAR T', 'T KUMAR']);
  assert.equal(
    classify('UPI-KUMAR T-TK@OKAXIS-UTIB0000001-123456789012-UPI', 'TEST KUMAR').description,
    'Own account transfer',
  );
  assert.equal(classify('UPI-KUMAR TRADERS-KT@OKAXIS-UTIB0000001-123456789012-UPI', 'TEST KUMAR').transfer, false);
});

// Synthetic HSBC savings account (net banking download) — invented data.
const hsbcPage = (n: number, body: string[]) =>
  [
    '     11/14/26, 10:22 AM                                        Account summary and transactions',
    '                                                                                                                 Balance',
    ...body,
    `     about:blank                                                                                                           ${n}/3`,
  ].join('\n');
const HSBC_BANK = [
  hsbcPage(1, [
    '         HSBC Account Statement',
    '         SAVINGS ACCOUNT - RES                                                                             10,000.00   INR',
    '         MR TEST KUMAR                                                                           Available balance:  10,000.00  INR',
    '         Account number:  011-222333-444',
    '            Date               Description                            Credit                 Debit               Balance',
    '            11/11/2026         TRANSFER                             1,616.00                                   10,000.00',
    '                               TRANSFER',
    '                               UPI20261111000000001',
    '                               631500000001',
    '                               ASHA SHARMA',
    '                               U@0000001',
    '            10/11/2026         TRANSFER                                                   2,100.00              8,384.00',
  ]),
  hsbcPage(2, [
    '                               TRANSFER',
    '                               TO 4111 1111 1111 1234',
    '                               Bill payment',
    '                               HIB- 1111111X1111111',
    '            09/11/2026         TRANSFER                                                     442.00             10,484.00',
    '                               TRANSFER',
    '                               UPI20261109000000002',
    '                               631000000002',
    '                               ZOMATO LIMITED',
    '                               U@0000002',
    '            08/11/2026         TRANSFER                              50,000.00                                 10,926.00',
    '                               TRANSFER',
    '                               ACME000000000001',
    '                               ACMEN00000000000000001',
    '                               NEFT FROM SALARY CREDIT Acme Indi',
    '                               CHAS',
    '                               2026/11/08 010251 ACME000000000001',
  ]),
  hsbcPage(3, [
    '            07/11/2026         TRANSFER                                                  20,000.00            -39,074.00',
    '                               TRANSFER',
    '                               IMPS',
    '                               625100000003',
    '                               TEST KUMAR',
    '                               TEST KUMAR',
    '            06/11/2026         INTEREST                                120.00                                  -19,074.00',
    '                               INTEREST',
    '                               CREDIT INTEREST',
  ]),
];

test('statement parser: HSBC savings account layout (credit column first, details on later lines, page breaks)', () => {
  const r = parseStatementText(HSBC_BANK);
  assert.equal(r.layout, 'columns');
  assert.equal(r.account?.name, 'HSBC A/c ••3444');
  assert.deepEqual(
    r.transactions.map((t) => [t.date, t.amount, t.direction, t.description, t.kind]),
    [
      ['2026-11-11', 1616, 'credit', 'Asha Sharma', 'spend'],
      ['2026-11-10', 2100, 'debit', 'Card bill payment (card ••1234)', 'transfer'], // details are on the next page
      ['2026-11-09', 442, 'debit', 'Zomato', 'spend'],
      ['2026-11-08', 50000, 'credit', 'Salary Credit Acme Indi', 'spend'],
      ['2026-11-07', 20000, 'debit', 'Own account transfer', 'transfer'],
      ['2026-11-06', 120, 'credit', 'Interest', 'spend'],
    ],
  );
});

test('periods: week (Mon–Sun), month, year, custom', () => {
  // 2026-11-16 is a Monday
  assert.deepEqual(periodContaining('week', '2026-11-18'), { kind: 'week', start: '2026-11-16', end: '2026-11-22' });
  assert.deepEqual(periodContaining('week', '2026-11-16'), { kind: 'week', start: '2026-11-16', end: '2026-11-22' });
  assert.deepEqual(periodContaining('week', '2026-11-22'), { kind: 'week', start: '2026-11-16', end: '2026-11-22' });
  assert.deepEqual(periodContaining('month', '2026-02-10'), { kind: 'month', start: '2026-02-01', end: '2026-02-28' });
  assert.deepEqual(periodContaining('year', '2026-07-04'), { kind: 'year', start: '2026-01-01', end: '2026-12-31' });
  assert.equal(shiftPeriod(periodContaining('week', '2026-01-01'), -1).start, '2025-12-22');
  assert.equal(shiftPeriod(periodContaining('month', '2026-01-15'), -1).start, '2025-12-01');
  assert.deepEqual(shiftPeriod({ kind: 'custom', start: '2026-11-01', end: '2026-11-10' }, -1), {
    kind: 'custom',
    start: '2026-10-22',
    end: '2026-10-31',
  });
  assert.equal(periodLabel(periodContaining('week', '2026-11-18')), '16–22 Nov 2026');
  assert.equal(periodLabel(periodContaining('week', '2026-12-30')), '28 Dec 2026 – 3 Jan 2027');
  assert.equal(periodLabel(periodContaining('month', '2026-11-18')), 'Nov 2026');
  assert.equal(periodLabel(periodContaining('year', '2026-11-18')), '2026');
  assert.equal(periodLabel({ kind: 'custom', start: '2026-10-25', end: '2026-11-03' }), '25 Oct – 3 Nov 2026');
  assert.equal(isLatest(periodContaining('month', '2026-11-18'), '2026-11-18'), true);
  assert.equal(isLatest(periodContaining('month', '2026-10-18'), '2026-11-18'), false);
  assert.equal(daysElapsed(periodContaining('month', '2026-11-01'), '2026-11-16'), 16);
  assert.equal(daysElapsed(periodContaining('month', '2026-10-01'), '2026-11-16'), 31);
});

test('periods: trend chart buckets', () => {
  const week = trendBuckets(periodContaining('week', '2026-11-18'));
  assert.deepEqual(
    week.map((b) => b.label),
    ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
  );
  const month = trendBuckets(periodContaining('month', '2026-02-10'));
  assert.deepEqual(
    month.map((b) => b.title),
    ['Sep 2025', 'Oct 2025', 'Nov 2025', 'Dec 2025', 'Jan 2026', 'Feb 2026'],
  );
  assert.equal(month[3].end, '2025-12-31');
  assert.equal(trendBuckets(periodContaining('year', '2026-05-05')).length, 12);
  assert.equal(trendBuckets({ kind: 'custom', start: '2026-11-01', end: '2026-11-10' }).length, 10);
  assert.deepEqual(
    trendBuckets({ kind: 'custom', start: '2026-09-15', end: '2026-11-10' }).map((b) => b.label),
    ['Sep', 'Oct', 'Nov'],
  );
  const year = periodContaining('year', '2026-11-16');
  assert.equal(selectedBucketIndex(year, trendBuckets(year), '2026-11-16'), 10); // Nov, not the empty December
  const lastYear = periodContaining('year', '2025-05-05');
  assert.equal(selectedBucketIndex(lastYear, trendBuckets(lastYear), '2026-11-16'), 11);
});

test('sharing: an expense round-trips between two accounts and balances agree', () => {
  const A = { uid: 'uid-a', name: 'Asha' };
  const B = { uid: 'uid-b', name: 'Bala' };
  // Asha's phone: friend Bala (linked) and Chitra (no account).
  const aPeople = { pb: { id: 'pb', name: 'Bala', userId: 'uid-b' }, pc: { id: 'pc', name: 'Chitra' } };
  const shares = [
    { personId: 'me', amount: 300 },
    { personId: 'pb', amount: 300 },
    { personId: 'pc', amount: 300 },
  ];
  assert.equal(involvesAccounts(shares, 'me', aPeople), true);
  assert.equal(
    involvesAccounts(
      [
        { personId: 'me', amount: 1 },
        { personId: 'pc', amount: 1 },
      ],
      'me',
      aPeople,
    ),
    false,
  );

  const row = toSharedExpense(
    { id: 'e1', amount: 900, date: '2026-11-10', note: 'Dinner', paidBy: 'me', shares, updatedAt: 5, deleted: false },
    'Food & Dining',
    A.uid,
    A,
    aPeople,
  );
  assert.deepEqual(row.member_ids, ['uid-a', 'uid-b']);
  assert.deepEqual(row.paid_by, { uid: 'uid-a', name: 'Asha' });
  assert.deepEqual(row.shares[2], { name: 'Chitra', amount: 300 });

  // Bala's phone knows nobody yet: it must create Asha as a linked friend.
  assert.deepEqual(missingFriends(row, B.uid, []), [{ uid: 'uid-a', name: 'Asha' }]);
  const bPeople = [{ id: 'fa', name: 'Asha', userId: 'uid-a' }];
  const bView = fromSharedExpense(row, B.uid, bPeople);
  assert.deepEqual(bView, {
    paidBy: 'fa',
    shares: [
      { personId: 'fa', amount: 300 },
      { personId: 'me', amount: 300 },
      { personId: 'ext:Chitra', amount: 300 },
    ],
  });
  // Asha's balance with Bala = +300 (he owes her); Bala's with Asha = -300.
  assert.deepEqual(balances([{ paidBy: 'me', shares }], [])['pb'], 300);
  assert.deepEqual(balances([bView], [])['fa'], -300);

  // Bala edits it on his phone (amount 1200); Asha's phone reads it back in her terms.
  const edited = toSharedExpense(
    {
      id: 'e1',
      amount: 1200,
      date: '2026-11-10',
      note: 'Dinner + dessert',
      paidBy: bView.paidBy,
      updatedAt: 9,
      deleted: false,
      shares: bView.shares.map((s) => ({ ...s, amount: 400 })),
    },
    null,
    row.created_by,
    B,
    Object.fromEntries(bPeople.map((p) => [p.id, p])),
  );
  assert.deepEqual(edited.member_ids, ['uid-a', 'uid-b']);
  assert.equal(edited.created_by, 'uid-a');
  const aView = fromSharedExpense(edited, A.uid, Object.values(aPeople));
  assert.equal(aView.paidBy, 'me');
  // Original order kept, and name-only Chitra maps back to Asha's own friend Chitra.
  assert.deepEqual(
    aView.shares.map((s) => s.personId),
    ['me', 'pb', 'pc'],
  );
  assert.deepEqual(balances([aView], [])['pb'], 400);
});

test('sharing: settle-ups flip direction for the other person', () => {
  const row = toSharedSettlement(
    { id: 's1', amount: 300, date: '2026-11-11', note: '', direction: 'received', updatedAt: 1, deleted: false },
    { uid: 'uid-b', name: 'Bala' },
    'uid-a',
    { uid: 'uid-a', name: 'Asha' },
  );
  assert.equal(row.from_uid, 'uid-b'); // Bala paid
  assert.equal(row.to_uid, 'uid-a');
  assert.deepEqual(fromSharedSettlement(row, 'uid-a'), {
    friendUid: 'uid-b',
    friendName: 'Bala',
    direction: 'received',
  });
  assert.deepEqual(fromSharedSettlement(row, 'uid-b'), { friendUid: 'uid-a', friendName: 'Asha', direction: 'paid' });
  assert.equal(fromSharedSettlement(row, 'uid-x'), null);
});

test('categories: subscriptions and investments & insurance', () => {
  assert.equal(classify('Netflix').category, 'cat_subscriptions');
  assert.equal(classify('Apple Media Services').category, 'cat_subscriptions');
  assert.equal(classify('ANTHROPIC* CLAUDE SUB SAN FRANCISCO CA').category, 'cat_subscriptions');
  assert.equal(classify('The New India Assurance C').category, 'cat_investments');
  assert.deepEqual(classify('ZERODHA BROKING'), {
    description: 'Zerodha',
    category: 'cat_investments',
    transfer: true,
  });
  assert.equal(classify('AXIS MUTUAL FUND REDEMPTI').category, 'cat_investments');
  assert.equal(classify('HOME LOAN EMI').category, 'cat_other'); // loans stay transfers, not investments
});

test('organise: only entries in Other / uncategorised are moved, and only to existing categories', () => {
  const cats = ['cat_food', 'cat_transport', 'cat_subscriptions', 'cat_other'];
  const changes = proposeCategories(
    [
      { id: '1', note: 'Netflix', amount: 649, categoryId: 'cat_other' },
      { id: '2', note: 'Uber', amount: 230, categoryId: null },
      { id: '3', note: 'Swiggy', amount: 400, categoryId: 'cat_shopping' }, // chosen by you: kept
      { id: '4', note: 'Asha Sharma', amount: 500, categoryId: 'cat_other' }, // no rule: kept
      { id: '5', note: 'Zerodha', amount: 1000, categoryId: 'cat_other' }, // investments category missing here: kept
      { id: '6', note: '', amount: 10, categoryId: null },
    ],
    cats,
  );
  assert.deepEqual(
    changes.map((c) => [c.id, c.from, c.to]),
    [
      ['1', 'cat_other', 'cat_subscriptions'],
      ['2', null, 'cat_transport'],
    ],
  );
});

test('filters: several accounts at once, one category', () => {
  const rows = [
    { id: 'a', accountId: 'hsbc', categoryId: 'cat_food' },
    { id: 'b', accountId: 'axis', categoryId: 'cat_food' },
    { id: 'c', accountId: 'icici', categoryId: 'cat_travel' },
    { id: 'd', accountId: null, categoryId: null },
  ];
  const ids = (f: Parameters<typeof filterEntries>[1]) => filterEntries(rows, f).map((r) => r.id);
  assert.deepEqual(ids({ accountIds: [], categoryId: null }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(ids({ accountIds: ['hsbc', 'icici'], categoryId: null }), ['a', 'c']);
  assert.deepEqual(ids({ accountIds: ['hsbc', 'axis'], categoryId: 'cat_food' }), ['a', 'b']);
  assert.deepEqual(ids({ accountIds: [], categoryId: '' }), ['d']);
});

test('transfers: which notes are transfers (own accounts + investments, not EMIs or insurance)', () => {
  for (const n of [
    'Card bill payment',
    'Card bill payment (HDFC)',
    'Own account transfer',
    'Zerodha',
    'Investments (clearing corp.)',
    'SIP Groww',
  ])
    assert.equal(isTransferNote(n), true, n);
  for (const n of ['Swiggy', 'Home loan EMI', 'NACH debit', '', 'Netflix']) assert.equal(isTransferNote(n), false, n);
  assert.equal(classify('NACH DR BAJAJ FINANCE EMI').transfer, false);
});

test('transfers: pairs across accounts merge, singles convert, splits untouched', () => {
  const e = (
    id: string,
    type: 'expense' | 'credit' | 'transfer',
    amount: number,
    date: string,
    note: string,
    accountId: string | null,
    extra = {},
  ) => ({
    id,
    type,
    amount,
    date,
    note,
    accountId,
    toAccountId: null as string | null,
    shares: [] as { personId: string; amount: number }[],
    ...extra,
  });
  const out = findTransfers([
    e('bank1', 'expense', 20000, '2026-11-03', 'Card bill payment (Axis)', 'hdfc'),
    e('card1', 'credit', 20000, '2026-11-05', 'Card bill payment', 'axis'), // 2 days later on the card
    e('zer', 'expense', 5000, '2026-11-10', 'Zerodha', 'hdfc'), // no other side: single
    e('refund', 'credit', 999, '2026-11-11', 'Amazon refund', 'axis'),
    e('buy', 'expense', 999, '2026-11-10', 'Amazon', 'hdfc'), // same amount, neither looks like a transfer
    e('far', 'credit', 7000, '2026-11-20', 'Card bill payment', 'icici'),
    e('farbank', 'expense', 7000, '2026-11-01', 'Card bill payment (ICICI)', 'hdfc'), // 19 days apart: not a pair
    e('split', 'expense', 3000, '2026-11-12', 'Own account transfer', 'hdfc', {
      shares: [
        { personId: 'me', amount: 1500 },
        { personId: 'p', amount: 1500 },
      ],
    }),
    e('t1', 'transfer', 1500, '2026-11-15', 'Own account transfer', 'hsbc'), // one-sided halves already imported
    e('t2', 'transfer', 1500, '2026-11-15', 'Own account transfer', null, { toAccountId: 'hdfc' }),
    e('same', 'credit', 5000, '2026-11-10', 'Own account transfer', 'hdfc'), // same account as Zerodha debit: not its pair
  ]);
  const byKeep = Object.fromEntries(out.map((p) => [p.keepId, p]));
  assert.deepEqual(
    [byKeep.bank1.removeId, byKeep.bank1.fromAccountId, byKeep.bank1.toAccountId, byKeep.bank1.date],
    ['card1', 'hdfc', 'axis', '2026-11-03'],
  );
  assert.deepEqual([byKeep.t1.removeId, byKeep.t1.toAccountId, byKeep.t1.bothTransfers], ['t2', 'hdfc', true]);
  assert.deepEqual([byKeep.zer.removeId, byKeep.zer.fromAccountId, byKeep.zer.toAccountId], [null, 'hdfc', null]);
  assert.deepEqual([byKeep.far.removeId, byKeep.far.fromAccountId, byKeep.far.toAccountId], [null, null, 'icici']);
  assert.equal(byKeep.farbank.removeId, null);
  assert.equal(byKeep.same.removeId, null);
  assert.ok(!byKeep.buy && !byKeep.refund && !byKeep.split);
  assert.equal(out.length, 6);
});

test('statement review: a transfer already recorded from the other statement is a duplicate', () => {
  const r = buildReview(
    [
      {
        date: '2026-11-05',
        amount: 20000,
        description: 'Card bill payment',
        direction: 'credit',
        kind: 'transfer',
        category: 'cat_other',
      },
      {
        date: '2026-11-06',
        amount: 3000,
        description: 'Card bill payment',
        direction: 'credit',
        kind: 'transfer',
        category: 'cat_other',
      },
    ],
    [{ date: '2026-11-03', amount: 20000, type: 'transfer', accountId: 'hdfc', toAccountId: 'axis' }],
    'axis',
  );
  assert.deepEqual(
    r.rows.map((x) => [x.amount, x.type, x.duplicate, x.selected]),
    [
      [3000, 'transfer', false, true],
      [20000, 'transfer', true, false],
    ],
  );
});

test('filters: a transfer matches either of its accounts', () => {
  const t = { accountId: 'hdfc', toAccountId: 'axis', categoryId: null };
  assert.equal(filterEntries([t], { accountIds: ['axis'], categoryId: null }).length, 1);
  assert.equal(filterEntries([t], { accountIds: ['icici'], categoryId: null }).length, 0);
});

test('refunds: payee names', () => {
  assert.equal(samePayee('Asha', 'Asha Verma'), true);
  assert.equal(samePayee('Foodo', 'Foodo Mart'), true);
  assert.equal(samePayee('Ravi Kumar', 'Ravi Shah'), false);
  assert.equal(samePayee('The Book Shop', 'The Tile Co'), false);
});

test('refunds: find money that came back (invented data)', () => {
  let n = 0;
  const e = (type: 'expense' | 'credit', amount: number, date: string, note: string, accountId: string) => ({
    id: `${type[0]}${++n}`, type, amount, date, note, accountId, paidBy: 'me', shares: [] as { personId: string; amount: number }[],
  });
  const flight = e('expense', 6344, '2026-07-03', 'TripBooker', 'card');
  const friendBack = e('credit', 6344, '2026-07-03', 'Neha Rao', 'bank'); // friend repays the booking
  const food = e('expense', 650, '2026-04-14', 'Foodo', 'card');
  const partial = e('credit', 120.5, '2026-04-14', 'Foodo', 'card'); // partial refund
  const upi = e('expense', 350, '2026-11-23', 'Kiran Das', 'bank');
  const rev = e('credit', 350, '2026-11-23', 'Reversal', 'bank');
  const loan1 = e('expense', 67500, '2026-08-14', 'Vikram Jain', 'bank');
  const loan2 = e('expense', 67500, '2026-08-14', 'Vikram Jain', 'bank2');
  const loanBack = e('credit', 135000, '2026-08-18', 'Vikram Jain', 'bank');
  const salary = e('credit', 90000, '2026-08-25', 'Salary Credit Acme', 'bank');
  const late = e('expense', 3000, '2026-06-01', 'Rent', 'bank');
  const round = e('credit', 3000, '2026-06-20', 'Someone Else', 'bank'); // round amount, other name: not matched
  const old = e('expense', 999.5, '2026-01-01', 'Shop', 'bank');
  const tooLate = e('credit', 999.5, '2026-04-01', 'Shop', 'bank'); // 90 days later: not matched
  const all = [flight, friendBack, food, partial, upi, rev, loan1, loan2, loanBack, salary, late, round, old, tooLate];
  const ps = findRefunds(all);
  const by = Object.fromEntries(ps.map((p) => [p.creditId, p]));
  assert.deepEqual([by[friendBack.id].parts, by[friendBack.id].confidence], [[{ id: flight.id, amount: 6344 }], 'medium']);
  assert.deepEqual([by[partial.id].parts, by[partial.id].confidence], [[{ id: food.id, amount: 120.5 }], 'medium']);
  assert.deepEqual([by[rev.id].parts, by[rev.id].confidence], [[{ id: upi.id, amount: 350 }], 'high']);
  assert.deepEqual(by[loanBack.id].parts.map((x) => x.amount), [67500, 67500]);
  assert.ok(!by[salary.id] && !by[round.id] && !by[tooLate.id]);
  assert.equal(findRefunds(all, [rev.id]).some((p) => p.creditId === rev.id), false, 'dismissed');

  // Netting: the expense shrinks, the linked part of the credit stops counting.
  const linked = annotateRefunds(
    [food, partial, flight],
    [{ creditId: partial.id, parts: [{ id: food.id, amount: 120.5 }] }, { creditId: 'gone', parts: [{ id: 'deleted', amount: 5 }] }],
    new Set([food.id, flight.id]),
  );
  assert.equal(spentShare(linked[0]), 529.5);
  assert.equal(creditLeft(linked[1]), 0);
  assert.equal(spentShare(linked[2]), 6344);
  // An expense never goes below zero; the unlinked rest of a credit still counts.
  assert.equal(spentShare({ ...food, refunded: 900 }), 0);
  assert.equal(creditLeft({ type: 'credit', amount: 1000, refundAllocated: 400 }), 600);
});
