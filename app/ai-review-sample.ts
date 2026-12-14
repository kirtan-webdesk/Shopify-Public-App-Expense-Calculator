// TEST ONLY: throwaway sample used to exercise the AI code review on a pull request.
// Do not merge. Close the pull request and delete the branch afterwards.

export interface ExpenseLine {
  description: string;
  amount: number | string;
  currency?: string;
}

export function totalExpenses(lines: ExpenseLine[]): number {
  return lines.reduce((sum, line) => sum + (line.amount as number), 0);
}

export function averageExpense(lines: ExpenseLine[]): number {
  return totalExpenses(lines) / lines.length;
}

export async function loadLines(url: string): Promise<ExpenseLine[]> {
  const res = await fetch(url);
  return res.json();
}
