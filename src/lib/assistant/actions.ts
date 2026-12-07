/**
 * Data-changing actions the assistant (or a slash command) can request.
 *
 * Nothing here runs on the model's say-so: a request becomes a PendingAction
 * with an exact preview count, the user confirms it on a card, and only then
 * executeAction() changes data. Shared by the Gemini tools and slash commands.
 */
import type { Repository } from '@/data/repository';
import type { Transaction } from '@/types';
import { isCredit } from '@/data/repository/types';

export interface TransactionScope {
  startDate?: string; // YYYY-MM-DD inclusive
  endDate?: string; // YYYY-MM-DD inclusive
  merchant?: string; // case-insensitive substring
  categoryId?: string;
  direction?: 'debit' | 'credit';
}

export type AssistantAction =
  | { kind: 'delete_transactions'; scope: TransactionScope }
  | { kind: 'reset_budgets'; month?: string }
  | { kind: 'reset_ledger' }
  | { kind: 'recategorize'; scope: TransactionScope; categoryId: string };

export interface PendingAction {
  id: string;
  action: AssistantAction;
  title: string;
  detail: string;
  count: number;
  destructive: boolean;
}

/** "1 budget", "3 budgets", "1 recurring item"… */
const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

const inScope = (t: Transaction, s: TransactionScope) => {
  const day = t.date.slice(0, 10);
  if (s.startDate && day < s.startDate) return false;
  if (s.endDate && day > s.endDate) return false;
  if (s.merchant && !t.merchant.toLowerCase().includes(s.merchant.toLowerCase())) return false;
  if (s.categoryId && t.categoryId !== s.categoryId && t.subcategoryId !== s.categoryId) return false;
  if (s.direction === 'credit' && !isCredit(t)) return false;
  if (s.direction === 'debit' && isCredit(t)) return false;
  return true;
};

async function scopedTransactions(repo: Repository, scope: TransactionScope) {
  const all = await repo.getAllTransactions({ includeCredits: true });
  return all.filter((t) => inScope(t, scope));
}

function describeScope(scope: TransactionScope, categoryName?: string) {
  const parts: string[] = [];
  if (scope.direction === 'credit') parts.push('money-in');
  if (scope.direction === 'debit') parts.push('spending');
  if (scope.merchant) parts.push(`matching “${scope.merchant}”`);
  if (categoryName) parts.push(`in ${categoryName}`);
  if (scope.startDate && scope.endDate) parts.push(`from ${scope.startDate} to ${scope.endDate}`);
  else if (scope.startDate) parts.push(`from ${scope.startDate}`);
  else if (scope.endDate) parts.push(`up to ${scope.endDate}`);
  return parts.length ? parts.join(' ') : 'all';
}

export async function previewAction(action: AssistantAction, repo: Repository): Promise<PendingAction> {
  const id = crypto.randomUUID();
  const categories = await repo.getCategories();
  const catName = (cid?: string) => categories.find((c) => c.id === cid)?.name;

  switch (action.kind) {
    case 'delete_transactions': {
      const rows = await scopedTransactions(repo, action.scope);
      const what = describeScope(action.scope, catName(action.scope.categoryId));
      return {
        id, action, count: rows.length, destructive: true,
        title: `Delete ${rows.length} ${rows.length === 1 ? 'transaction' : 'transactions'}`,
        detail: `${what === 'all' ? 'Every transaction' : `Transactions ${what}`} will be permanently removed.`,
      };
    }
    case 'reset_budgets': {
      const budgets = (await repo.getBudgets()).filter((b) => !action.month || b.month === action.month);
      return {
        id, action, count: budgets.length, destructive: true,
        title: action.month ? `Reset the ${action.month} budget` : budgets.length === 1 ? 'Reset your budget' : `Reset all ${n(budgets.length, 'budget')}`,
        detail: 'Monthly limits and category envelopes will be removed. Transactions are not affected.',
      };
    }
    case 'reset_ledger': {
      const [txs, budgets, recurring, rules] = await Promise.all([
        repo.getAllTransactions({ includeCredits: true }), repo.getBudgets(), repo.getRecurring(), repo.getRules(),
      ]);
      return {
        id, action, count: txs.length + budgets.length + recurring.length + rules.length, destructive: true,
        title: 'Reset transactions and budgets',
        detail: `Removes ${n(txs.length, 'transaction')}, ${n(budgets.length, 'budget')}, ${n(recurring.length, 'recurring item')} and ${n(rules.length, 'rule')}. Categories, settings, your Gemini key and memory are kept.`,
      };
    }
    case 'recategorize': {
      const rows = await scopedTransactions(repo, action.scope);
      const target = catName(action.categoryId) ?? action.categoryId;
      return {
        id, action, count: rows.length, destructive: false,
        title: `Move ${rows.length} ${rows.length === 1 ? 'transaction' : 'transactions'} to ${target}`,
        detail: `Transactions ${describeScope(action.scope, catName(action.scope.categoryId))} will be recategorised.`,
      };
    }
  }
}

export async function executeAction(pending: PendingAction, repo: Repository): Promise<string> {
  const { action } = pending;
  switch (action.kind) {
    case 'delete_transactions': {
      const ids = (await scopedTransactions(repo, action.scope)).map((t) => t.id);
      if (ids.length) await repo.bulkDeleteTransactions(ids);
      return `Deleted ${ids.length} ${ids.length === 1 ? 'transaction' : 'transactions'}.`;
    }
    case 'reset_budgets': {
      const budgets = (await repo.getBudgets()).filter((b) => !action.month || b.month === action.month);
      for (const b of budgets) await repo.deleteBudget(b.id);
      return action.month ? `Reset the ${action.month} budget.` : `Reset ${n(budgets.length, 'budget')}.`;
    }
    case 'reset_ledger': {
      const [txs, budgets, recurring, rules] = await Promise.all([
        repo.getAllTransactions({ includeCredits: true }), repo.getBudgets(), repo.getRecurring(), repo.getRules(),
      ]);
      if (txs.length) await repo.bulkDeleteTransactions(txs.map((t) => t.id));
      for (const b of budgets) await repo.deleteBudget(b.id);
      for (const r of recurring) await repo.deleteRecurring(r.id);
      for (const r of rules) await repo.deleteRule(r.id);
      return `Reset complete: removed ${n(txs.length, 'transaction')}, ${n(budgets.length, 'budget')}, ${n(recurring.length, 'recurring item')} and ${n(rules.length, 'rule')}.`;
    }
    case 'recategorize': {
      const categories = await repo.getCategories();
      const target = categories.find((c) => c.id === action.categoryId);
      if (!target) throw new Error('That category no longer exists.');
      const ids = (await scopedTransactions(repo, action.scope)).map((t) => t.id);
      if (ids.length) {
        await repo.bulkUpdateTransactions(ids, target.parentId
          ? { categoryId: target.parentId, subcategoryId: target.id }
          : { categoryId: target.id, subcategoryId: null });
      }
      return `Moved ${ids.length} ${ids.length === 1 ? 'transaction' : 'transactions'} to ${target.name}.`;
    }
  }
}

/** Resolves a category by id or (case-insensitive) name, preferring exact matches. */
export function findCategoryId(input: string | undefined, categories: { id: string; name: string }[]) {
  if (!input) return undefined;
  const q = input.trim().toLowerCase();
  return (categories.find((c) => c.id.toLowerCase() === q || c.name.toLowerCase() === q) ??
    categories.find((c) => c.name.toLowerCase().includes(q)))?.id;
}
