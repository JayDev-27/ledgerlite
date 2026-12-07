/**
 * Slash commands for the assistant composer. Parsed locally (no AI involved),
 * so they work instantly and without a Gemini key.
 */
export interface SlashCommand {
  name: string;
  usage: string;
  description: string;
  example?: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'help', usage: '/help', description: 'Show every command' },
  { name: 'add', usage: '/add <amount> <description>', description: 'Log an expense', example: '/add 420 swiggy dinner upi' },
  { name: 'income', usage: '/income <amount> <source>', description: 'Log money in (salary, refund…)', example: '/income 85000 salary' },
  { name: 'budget', usage: '/budget <amount> [YYYY-MM]', description: 'Set the monthly budget', example: '/budget 50000' },
  { name: 'reset', usage: '/reset transactions | budgets | all', description: 'Delete data (asks to confirm)', example: '/reset all' },
  { name: 'summary', usage: '/summary', description: 'Summarise this month' },
  { name: 'import', usage: '/import', description: 'Attach a bank statement or receipt' },
  { name: 'memory', usage: '/memory', description: 'Open saved memory' },
  { name: 'clear', usage: '/clear', description: 'Clear this conversation' },
];

export type ParsedCommand =
  | { name: 'help' | 'summary' | 'import' | 'memory' | 'clear' }
  | { name: 'add'; text: string }
  | { name: 'income'; amount: number; source: string }
  | { name: 'budget'; amount: number; month?: string }
  | { name: 'reset'; target: 'transactions' | 'budgets' | 'all' }
  | { name: 'error'; message: string };

const amountOf = (raw?: string) => {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[₹,]/g, '').replace(/^rs\.?/i, '');
  const k = /^(\d+(?:\.\d+)?)k$/i.exec(cleaned);
  const n = k ? Number(k[1]) * 1000 : Number(cleaned);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : undefined;
};

/** Returns null when the text is not a slash command. */
export function parseSlashCommand(input: string): ParsedCommand | null {
  const text = input.trim();
  if (!text.startsWith('/')) return null;
  const [head = '', ...rest] = text.slice(1).split(/\s+/);
  const name = head.toLowerCase();
  const args = rest.join(' ').trim();

  switch (name) {
    case 'help':
    case 'summary':
    case 'import':
    case 'memory':
    case 'clear':
      return { name };
    case 'add':
    case 'expense':
      return args ? { name: 'add', text: args } : { name: 'error', message: 'Try: /add 420 swiggy dinner upi' };
    case 'income': {
      const amount = amountOf(rest[0]);
      if (!amount) return { name: 'error', message: 'Try: /income 85000 salary' };
      return { name: 'income', amount, source: rest.slice(1).join(' ').trim() || 'Money in' };
    }
    case 'budget': {
      const amount = amountOf(rest[0]);
      const month = rest[1];
      if (!amount) return { name: 'error', message: 'Try: /budget 50000 or /budget 50000 2026-12' };
      if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return { name: 'error', message: 'Use the month as YYYY-MM, e.g. /budget 50000 2026-12' };
      return { name: 'budget', amount, month };
    }
    case 'reset': {
      const target = (rest[0] ?? '').toLowerCase();
      if (target === 'transactions' || target === 'txns') return { name: 'reset', target: 'transactions' };
      if (target === 'budgets' || target === 'budget') return { name: 'reset', target: 'budgets' };
      if (target === 'all' || target === 'everything') return { name: 'reset', target: 'all' };
      return { name: 'error', message: 'Choose what to reset: /reset transactions, /reset budgets or /reset all' };
    }
    default:
      return { name: 'error', message: `Unknown command /${name}. Type /help to see every command.` };
  }
}

/** Commands whose name starts with what the user has typed after "/". */
export function matchCommands(input: string): SlashCommand[] {
  if (!input.startsWith('/') || /\s/.test(input)) return [];
  const q = input.slice(1).toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.name.startsWith(q));
}

export function helpText(): string {
  return ['**Commands**', ...SLASH_COMMANDS.map((c) => `- \`${c.usage}\` — ${c.description}${c.example ? ` (e.g. \`${c.example}\`)` : ''}`)].join('\n');
}
