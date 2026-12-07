import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach } from 'vitest';
import { FinanceDatabase } from '@/data/db';
import { DexieRepository } from '@/data/repository/DexieRepository';
import { seedCategoriesOnly } from '@/data/seed';
import { executeAction, previewAction } from '@/lib/assistant/actions';
import { matchCommands, parseSlashCommand } from '@/lib/assistant/commands';
import { executeTool } from '@/lib/gemini/agent/tools';
import type { PendingAction } from '@/lib/assistant/actions';

let repo: DexieRepository;
const tx = (merchant: string, amount: number, date: string, direction?: 'credit') => ({
  amount, date, merchant, direction, currency: 'INR', categoryId: 'cat_misc', paymentMethod: 'upi' as const, tags: [], source: 'manual' as const,
});

beforeEach(async () => {
  repo = new DexieRepository(new FinanceDatabase(`actions_${crypto.randomUUID()}`));
  await seedCategoriesOnly(repo);
  await repo.createTransaction(tx('Swiggy', 420, '2026-11-02'));
  await repo.createTransaction(tx('Swiggy', 380, '2026-12-03'));
  await repo.createTransaction(tx('Rent', 35000, '2026-12-05'));
  await repo.createTransaction(tx('Salary ACME', 85000, '2026-12-01', 'credit'));
  await repo.setBudget({ id: 'budget_2026-12', month: '2026-12', totalLimit: 50000, categoryLimits: {}, rollover: false });
  await repo.setBudget({ id: 'budget_2026-11', month: '2026-11', totalLimit: 45000, categoryLimits: {}, rollover: false });
});

describe('Slash commands', () => {
  it('parses every command and rejects bad input with guidance', () => {
    expect(parseSlashCommand('hello')).toBeNull();
    expect(parseSlashCommand('/help')).toEqual({ name: 'help' });
    expect(parseSlashCommand('/reset all')).toEqual({ name: 'reset', target: 'all' });
    expect(parseSlashCommand('/reset budgets')).toEqual({ name: 'reset', target: 'budgets' });
    expect(parseSlashCommand('/reset')).toMatchObject({ name: 'error' });
    expect(parseSlashCommand('/budget 50k 2026-12')).toEqual({ name: 'budget', amount: 50000, month: '2026-12' });
    expect(parseSlashCommand('/budget ₹45,000')).toEqual({ name: 'budget', amount: 45000, month: undefined });
    expect(parseSlashCommand('/budget 500 dec')).toMatchObject({ name: 'error' });
    expect(parseSlashCommand('/income 85000 salary acme')).toEqual({ name: 'income', amount: 85000, source: 'salary acme' });
    expect(parseSlashCommand('/add 420 swiggy dinner')).toEqual({ name: 'add', text: '420 swiggy dinner' });
    expect(parseSlashCommand('/frobnicate')).toMatchObject({ name: 'error' });
  });

  it('autocompletes by prefix and stops once arguments start', () => {
    expect(matchCommands('/re').map((c) => c.name)).toEqual(['reset']);
    expect(matchCommands('/').length).toBeGreaterThan(5);
    expect(matchCommands('/reset all')).toEqual([]);
    expect(matchCommands('reset')).toEqual([]);
  });
});

describe('Spending never includes money in', () => {
  it('spending readers exclude credits; the ledger list includes them', async () => {
    const spend = await repo.getTransactionsByDateRange('2026-12-01', '2026-12-31');
    expect(spend.map((t) => t.merchant).sort()).toEqual(['Rent', 'Swiggy']);
    expect((await repo.getAllTransactions()).some((t) => t.direction === 'credit')).toBe(false);
    expect((await repo.getAllTransactions({ includeCredits: true })).length).toBe(4);
    const moneyIn = await repo.getTransactions({ direction: 'credit' });
    expect(moneyIn.data.map((t) => t.merchant)).toEqual(['Salary ACME']);
  });
});

describe('Assistant data actions — confirm before change', () => {
  it('the delete tool previews an exact count and changes nothing until confirmed', async () => {
    const result = await executeTool('delete_transactions', { scope: 'filter', merchant: 'swiggy' }, repo);
    expect(result.status).toBe('awaiting_user_confirmation');
    const pending = result.pendingAction as PendingAction;
    expect(pending.count).toBe(2);
    expect((await repo.getAllTransactions({ includeCredits: true })).length).toBe(4); // untouched

    await expect(executeAction(pending, repo)).resolves.toBe('Deleted 2 transactions.');
    const left = await repo.getAllTransactions({ includeCredits: true });
    expect(left.map((t) => t.merchant).sort()).toEqual(['Rent', 'Salary ACME']);
  });

  it('“reset the whole budget and transactions” clears both but keeps categories and settings', async () => {
    await repo.setSetting('geminiApiKey', 'kept');
    const result = await executeTool('reset_ledger', {}, repo);
    const pending = result.pendingAction as PendingAction;
    expect(pending.title).toBe('Reset transactions and budgets');
    expect(pending.count).toBe(6); // 4 transactions + 2 budgets
    await executeAction(pending, repo);
    expect(await repo.getAllTransactions({ includeCredits: true })).toEqual([]);
    expect(await repo.getBudgets()).toEqual([]);
    expect((await repo.getCategories()).length).toBeGreaterThan(10);
    expect(await repo.getSetting('geminiApiKey')).toBe('kept');
  });

  it('resets one month’s budget only', async () => {
    const pending = (await executeTool('reset_budgets', { month: '2026-11' }, repo)).pendingAction as PendingAction;
    expect(pending.count).toBe(1);
    await executeAction(pending, repo);
    expect((await repo.getBudgets()).map((b) => b.month)).toEqual(['2026-12']);
  });

  it('deletes by date range and direction', async () => {
    const pending = await previewAction(
      { kind: 'delete_transactions', scope: { startDate: '2026-12-01', endDate: '2026-12-31', direction: 'debit' } }, repo);
    expect(pending.count).toBe(2);
    await executeAction(pending, repo);
    const left = await repo.getAllTransactions({ includeCredits: true });
    expect(left.map((t) => t.merchant).sort()).toEqual(['Salary ACME', 'Swiggy']);
  });

  it('recategorises by merchant and reports an unknown category instead of guessing', async () => {
    const bad = await executeTool('recategorize_transactions', { toCategory: 'Spaceships', merchant: 'swiggy' }, repo);
    expect(bad.status).toBe('error');
    const ok = await executeTool('recategorize_transactions', { toCategory: 'Food & Dining', merchant: 'swiggy' }, repo);
    const pending = ok.pendingAction as PendingAction;
    expect(pending.count).toBe(2);
    await executeAction(pending, repo);
    const swiggy = (await repo.getAllTransactions()).filter((t) => t.merchant === 'Swiggy');
    expect(swiggy.every((t) => t.categoryId === 'cat_food_dining')).toBe(true);
  });
});
