const MAX_ENTRIES = 64;

/**
 * Remember a pure function's most recent answers. The source checks start a process per call, and
 * one compatibility report asks several questions about the same file.
 */
export function memoizeBySource<A extends string[], R>(
  compute: (source: string, ...args: A) => R,
): (source: string, ...args: A) => R {
  const answers = new Map<string, R>();
  return (source, ...args) => {
    const key = JSON.stringify([args, source]);
    if (answers.has(key)) return answers.get(key)!;
    const answer = compute(source, ...args);
    if (answers.size >= MAX_ENTRIES) answers.delete(answers.keys().next().value!);
    answers.set(key, answer);
    return answer;
  };
}
