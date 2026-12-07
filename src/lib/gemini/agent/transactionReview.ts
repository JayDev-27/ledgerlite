import type { Repository } from '@/data/repository';
import { sanitizeSensitiveText } from '@/lib/gemini/privacySanitizer';
import type { Category, PaymentMethod } from '@/types';
import type { ExtractedTransactionKind, ExtractedTransactionProposal, TransactionEvidence } from './types';

const directions: Record<TransactionEvidence, ExtractedTransactionProposal['direction']> = {
  bank_credit: 'credit',
  bank_debit: 'debit',
  card_charge: 'debit',
  card_credit: 'credit',
  paid_receipt: 'debit',
  explicit_expense: 'debit',
  unknown: 'unknown',
};

export const transactionKindLabels: Record<ExtractedTransactionKind, string> = {
  expense: 'Expense', income: 'Income', credit: 'Credit', refund: 'Refund',
  transfer: 'Transfer', card_payment: 'Card payment', cash_withdrawal: 'Cash withdrawal', unknown: 'Needs review',
};

const paymentMethods = new Set<PaymentMethod>(['upi', 'card', 'cash', 'net_banking', 'wallet']);

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isStatementSummary(label: string): boolean {
  return /^(?:(?:(?:opening|closing|beginning|ending|previous|new|available|running|statement|current)\s+balance|balance (?:brought|carried) forward)(?:\s+(?:as of|on)\b.*)?|balance|(?:sub)?totals?(?:\s+(?:debits|credits|deposits|withdrawals|purchases|payments|due|amount))?|(?:minimum\s+)?(?:payment|amount) due|payments and credits|deposits and credits|withdrawals and debits)[:.]?$/i.test(label.trim());
}

export function classifyStatementRow(merchant: string, direction: ExtractedTransactionProposal['direction']): ExtractedTransactionKind {
  if (/\b(?:credit[ -]?card (?:bill|payments?|autopay)|card (?:payments?|autopay)|(?:amex|american express|discover) (?:e[ -]?)?payments?|autopay payment|payment thank you|automatic payment\s*-\s*thank you|online payment\s*-\s*thank you)\b/i.test(merchant)) return 'card_payment';
  if (/\b(?:refund(?:ed)?|cash ?back|reversal|chargeback|return credit|purchase return)\b/i.test(merchant)) return 'refund';
  if (/\b(?:internal transfer|own accounts?|self transfer|balance transfer|transfer (?:to|from) (?:savings|checking|my |own )|wallet (?:top[ -]?up|load))\b/i.test(merchant)) return 'transfer';
  if (/\b(?:atm (?:cash )?(?:withdrawal|w\/d)|cash withdrawal|cash advance)\b/i.test(merchant)) return 'cash_withdrawal';
  if (/\b(?:atm|mobile|check|cheque|cash) deposit\b/i.test(merchant)) return 'credit';
  if (direction === 'credit' && /\breturn\b/i.test(merchant)) return 'refund';
  if (/\b(?:salary (?:credit(?:ed)?|deposit|received)|payroll (?:credit(?:ed)?|deposit)|direct deposit)\b/i.test(merchant)) return 'income';
  if (/^(?:deposit|deposit received|incoming payment|money received)$/i.test(merchant)) return 'credit';
  if (direction === 'credit') {
    return /\b(?:salary|payroll|wages|interest (?:paid|payment|credit|earned))\b/i.test(merchant) ? 'income' : 'credit';
  }
  if (direction === 'debit' && !/\b(?:transfer|remittance|sent money|deposit)\b/i.test(merchant)) return 'expense';
  return 'unknown';
}

export function reviewTransactions(
  items: unknown[],
  categories: Category[],
  privacyMode: boolean,
  document: boolean,
): ExtractedTransactionProposal[] {
  return items.flatMap((raw): ExtractedTransactionProposal[] => {
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Record<string, unknown>;
    const merchant = typeof item.merchant === 'string' ? item.merchant.trim() : '';
    if (!merchant || isStatementSummary(merchant) || typeof item.amount !== 'number' ||
        !Number.isFinite(item.amount) || item.amount <= 0 || item.amount > Number.MAX_SAFE_INTEGER / 100) return [];

    const date = typeof item.date === 'string' && isCalendarDate(item.date) ? item.date : '';
    const currency = typeof item.currency === 'string' && /^[A-Z]{3}$/.test(item.currency) && item.currency !== 'XXX'
      ? item.currency : 'Unknown';
    let evidence = typeof item.evidence === 'string' && Object.prototype.hasOwnProperty.call(directions, item.evidence) &&
      (!document || item.evidence !== 'explicit_expense') ? item.evidence as TransactionEvidence : 'unknown';
    if ((evidence === 'bank_credit' || evidence === 'bank_debit') &&
        typeof item.balanceBefore === 'number' && Number.isFinite(item.balanceBefore) &&
        typeof item.balanceAfter === 'number' && Number.isFinite(item.balanceAfter)) {
      const movement = item.balanceAfter - item.balanceBefore;
      const expected = evidence === 'bank_credit' ? item.amount : -item.amount;
      if (Math.abs(movement - expected) > 0.005) evidence = 'unknown';
    }
    let direction = directions[evidence];
    const claimedKind = typeof item.kind === 'string' && Object.prototype.hasOwnProperty.call(transactionKindLabels, item.kind)
      ? item.kind as ExtractedTransactionKind : 'unknown';
    const inferredKind = classifyStatementRow(merchant, direction);
    if (direction === 'debit' && (inferredKind === 'income' || inferredKind === 'credit')) {
      direction = 'unknown';
      evidence = 'unknown';
    }
    let kind = claimedKind;
    if (['card_payment', 'refund', 'transfer', 'cash_withdrawal', 'income'].includes(inferredKind)) {
      kind = inferredKind;
    } else if (direction === 'credit' && (kind === 'expense' || kind === 'unknown')) {
      kind = 'credit';
    } else if (inferredKind === 'credit' && (direction !== 'credit' || kind === 'income')) {
      kind = 'credit';
    }

    let importBlockedReason: string | undefined;
    if (kind !== 'expense' || direction !== 'debit') importBlockedReason = 'Only confirmed expenses can be added.';
    else if (!date) importBlockedReason = 'The transaction date is unclear.';
    else if (currency !== 'INR') importBlockedReason = currency === 'Unknown'
      ? 'The currency is unclear.' : 'The spending ledger supports INR.';
    else if (Math.round(item.amount * 100) / 100 !== item.amount) importBlockedReason = 'Check the INR amount precision.';

    // Money in is saved separately as a credit, never as spending.
    const creditImportable = ['income', 'credit', 'refund'].includes(kind) && direction === 'credit' &&
      Boolean(date) && currency === 'INR' && Math.round(item.amount * 100) / 100 === item.amount;

    const categoryInput = typeof item.category === 'string' ? item.category.trim().toLowerCase() : '';
    const category = categories.find((c) => c.id.toLowerCase() === categoryInput || c.name.toLowerCase() === categoryInput);
    const paymentMethod = paymentMethods.has(item.paymentMethod as PaymentMethod)
      ? item.paymentMethod as PaymentMethod
      : evidence === 'card_charge' || evidence === 'card_credit' ? 'card' : undefined;

    return [{
      id: crypto.randomUUID(),
      date, amount: item.amount, currency, kind, evidence, direction,
      merchant: privacyMode ? sanitizeSensitiveText(merchant) : merchant,
      category: category?.name,
      categoryId: category?.id,
      paymentMethod,
      notes: typeof item.notes === 'string' && (!privacyMode || !document)
        ? (privacyMode ? sanitizeSensitiveText(item.notes.trim()) : item.notes.trim()) : undefined,
      importBlockedReason,
      creditImportable,
    }];
  });
}

export function canImportExpense(tx: ExtractedTransactionProposal, visuallyConfirmed = false): boolean {
  if (tx.importBlockedReason) return false;
  if (!tx.documentSource) return !tx.sourceFile;
  return tx.documentSource.verification === 'verified' ||
    (visuallyConfirmed && tx.documentSource.verification === 'visual_review');
}

export async function saveReviewedExpense(
  tx: ExtractedTransactionProposal, repo: Repository, visuallyConfirmed = false,
): Promise<void> {
  if (!canImportExpense(tx, visuallyConfirmed) || tx.kind !== 'expense' || tx.direction !== 'debit' || tx.currency !== 'INR' ||
      directions[tx.evidence] !== 'debit' || !isCalendarDate(tx.date) || !Number.isFinite(tx.amount) || tx.amount <= 0 || tx.amount > Number.MAX_SAFE_INTEGER / 100 || Math.round(tx.amount * 100) / 100 !== tx.amount) {
    throw new Error('This row cannot be added to the spending ledger.');
  }
  if (await repo.getTransaction(tx.id)) return;

  const categories = await repo.getCategories();
  const category = categories.find((c) => c.id === tx.categoryId) ??
    categories.find((c) => c.id === 'cat_misc' || c.id === 'cat_other' || c.name.toLowerCase() === 'other');
  if (!category) throw new Error('No category is available for this expense.');

  try {
    await repo.addTransaction({
      id: tx.id,
      date: tx.date,
      amount: tx.amount,
      currency: tx.currency,
      merchant: tx.merchant,
      categoryId: category.parentId || category.id,
      subcategoryId: category.parentId ? category.id : undefined,
      paymentMethod: tx.paymentMethod || 'net_banking',
      notes: tx.notes,
      tags: ['ai-imported'],
      source: 'ai',
    });
  } catch (error) {
    if (!(await repo.getTransaction(tx.id))) throw error;
  }
}

/** Verified money in that can be saved as a credit (kept apart from spending). */
export function canImportCredit(tx: ExtractedTransactionProposal, visuallyConfirmed = false): boolean {
  if (!tx.creditImportable) return false;
  if (!tx.documentSource) return !tx.sourceFile;
  return tx.documentSource.verification === 'verified' ||
    (visuallyConfirmed && tx.documentSource.verification === 'visual_review');
}

/** Either side of the ledger: a verified expense or verified money in. */
export function canImportRow(tx: ExtractedTransactionProposal, visuallyConfirmed = false): boolean {
  return canImportExpense(tx, visuallyConfirmed) || canImportCredit(tx, visuallyConfirmed);
}

export const INCOME_CATEGORY_ID = 'cat_income';

/** Accounts created before money-in support get the Money In categories on first use. */
export async function ensureIncomeCategories(repo: Repository) {
  const categories = await repo.getCategories();
  if (categories.some((c) => c.id === INCOME_CATEGORY_ID)) return categories;
  const color = '#2F855A';
  await repo.createCategory({ id: INCOME_CATEGORY_ID, name: 'Money In', parentId: null, type: 'savings', color, icon: 'ArrowDownLeft', order: 99 });
  for (const [i, [id, name]] of ([['sub_salary', 'Salary'], ['sub_refunds', 'Refunds'], ['sub_interest', 'Interest'], ['sub_other_income', 'Other credits']] as const).entries()) {
    await repo.createCategory({ id, name, parentId: INCOME_CATEGORY_ID, type: 'savings', color, icon: 'ArrowDownLeft', order: i + 1 });
  }
  return repo.getCategories();
}

function incomeSubcategory(tx: ExtractedTransactionProposal): string {
  if (tx.kind === 'refund') return 'sub_refunds';
  if (/\binterest\b/i.test(tx.merchant)) return 'sub_interest';
  if (tx.kind === 'income') return 'sub_salary';
  return 'sub_other_income';
}

export async function saveReviewedCredit(
  tx: ExtractedTransactionProposal, repo: Repository, visuallyConfirmed = false,
): Promise<void> {
  if (!canImportCredit(tx, visuallyConfirmed) || directions[tx.evidence] !== 'credit' || !isCalendarDate(tx.date) ||
      !Number.isFinite(tx.amount) || tx.amount <= 0 || tx.amount > Number.MAX_SAFE_INTEGER / 100) {
    throw new Error('This row cannot be added as money in.');
  }
  if (await repo.getTransaction(tx.id)) return;
  await ensureIncomeCategories(repo);
  try {
    await repo.addTransaction({
      id: tx.id,
      date: tx.date,
      amount: tx.amount,
      direction: 'credit',
      currency: tx.currency,
      merchant: tx.merchant,
      categoryId: INCOME_CATEGORY_ID,
      subcategoryId: incomeSubcategory(tx),
      paymentMethod: tx.paymentMethod || 'net_banking',
      notes: tx.notes,
      tags: ['ai-imported', 'money-in'],
      source: 'ai',
    });
  } catch (error) {
    if (!(await repo.getTransaction(tx.id))) throw error;
  }
}

/** Saves a reviewed row on the correct side of the ledger. */
export async function saveReviewedTransaction(
  tx: ExtractedTransactionProposal, repo: Repository, visuallyConfirmed = false,
): Promise<'debit' | 'credit'> {
  if (canImportCredit(tx, visuallyConfirmed)) {
    await saveReviewedCredit(tx, repo, visuallyConfirmed);
    return 'credit';
  }
  await saveReviewedExpense(tx, repo, visuallyConfirmed);
  return 'debit';
}
